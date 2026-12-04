package service

import (
	"context"
	"crypto/subtle"
	"fmt"
	"net/mail"
	"strconv"
	"time"

	"github.com/redis/go-redis/v9"
)

// otpKeys 将验证码归属保留到验证码过期，不能借用较短的冷却键判断归属。
type otpKeys struct{ cooldown, code, owner, failures string }
type otpState struct{ code, owner string }

// validOTPEmail 仅接受邮箱本身，拒绝显示名、组地址和会与 Redis 命名空间混淆的前缀。
func validOTPEmail(target string) bool {
	address, err := mail.ParseAddress(target)
	return err == nil && address.Address == target
}

func resetOTPKeys(target string) otpKeys {
	return otpKeys{otpCooldownKey(target), otpKey(target), "auth:pwd:owner:" + target, otpFailKey(target)}
}

func registerOTPKeys(email string) otpKeys {
	return otpKeys{regCooldownKey(email), regOtpKey(email), "auth:reg:owner:" + email, regFailKey(email)}
}

// reserveOTPScript 抢占、写码、设置归属和重置失败计数必须是一次原子操作。
var reserveOTPScript = redis.NewScript(`
if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[3])
redis.call('SET', KEYS[2], ARGV[2], 'PX', ARGV[4])
redis.call('SET', KEYS[3], ARGV[1], 'PX', ARGV[4])
redis.call('DEL', KEYS[4])
return 1
`)

func (s *AuthService) reserveOTP(ctx context.Context, keys otpKeys) (otpState, error) {
	code, err := randomDigits(6)
	if err != nil {
		return otpState{}, fmt.Errorf("generate code: %w", err)
	}
	owner, err := randomToken(32)
	if err != nil {
		return otpState{}, fmt.Errorf("generate code owner: %w", err)
	}
	n, err := reserveOTPScript.Run(ctx, s.rdb, []string{keys.cooldown, keys.code, keys.owner, keys.failures}, owner, code, otpCooldownTTL.Milliseconds(), otpTTL.Milliseconds()).Int()
	if err != nil {
		return otpState{}, fmt.Errorf("reserve code: %w", err)
	}
	if n == 0 {
		return otpState{}, ErrCodeCooldown
	}
	return otpState{code, owner}, nil
}

// clearOTPScript 只清自己的验证码；是否释放冷却由注册/找回的外部语义决定。
var clearOTPScript = redis.NewScript(`
if (redis.call('GET', KEYS[3]) or '') ~= ARGV[1] then return 0 end
redis.call('DEL', KEYS[2], KEYS[3], KEYS[4])
if ARGV[2] == '1' and redis.call('GET', KEYS[1]) == ARGV[1] then
  redis.call('DEL', KEYS[1])
end
return 1
`)

func (s *AuthService) clearOTP(ctx context.Context, keys otpKeys, owner string, releaseCooldown bool) error {
	// 发送超时或客户端断开后仍要清理本轮凭据，独立的短时限避免无限等待 Redis。
	cleanupCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
	defer cancel()
	return clearOTPScript.Run(cleanupCtx, s.rdb, []string{keys.cooldown, keys.code, keys.owner, keys.failures}, owner, releaseCooldown).Err()
}

// readOTP 用同一个 Redis 快照读取码、归属和锁，最终写操作仍会重新校验它们。
func (s *AuthService) readOTP(ctx context.Context, keys otpKeys) (otpState, error) {
	values, err := s.rdb.MGet(ctx, keys.code, keys.owner, keys.failures).Result()
	if err != nil {
		return otpState{}, fmt.Errorf("read code state: %w", err)
	}
	if raw, ok := values[2].(string); ok {
		fails, err := strconv.Atoi(raw)
		if err != nil {
			return otpState{}, fmt.Errorf("read fail counter: %w", err)
		}
		if fails >= otpMaxFails {
			return otpState{}, ErrTooManyTries
		}
	}
	code, ok := values[0].(string)
	if !ok || len(code) != 6 {
		return otpState{}, ErrCodeInvalid
	}
	// 升级前已发出的码没有归属键，空标识仅兼容到它原有 TTL；新发码一律有随机归属。
	owner, _ := values[1].(string)
	return otpState{code, owner}, nil
}

// matchesOTP 只比较固定六位输入，验证码内容不交给 Lua 做逐字节的用户输入比较。
func matchesOTP(state otpState, code string) bool {
	return len(code) == 6 && subtle.ConstantTimeCompare([]byte(state.code), []byte(code)) == 1
}

// finishOTPScript 以当前失败锁与归属为准，正确找回码只能原子换出一张票据。
var finishOTPScript = redis.NewScript(`
if tonumber(redis.call('GET', KEYS[3]) or '0') >= tonumber(ARGV[4]) then return 2 end
if (redis.call('GET', KEYS[2]) or '') ~= ARGV[1] or redis.call('GET', KEYS[1]) ~= ARGV[2] then return 0 end
if ARGV[3] ~= '1' then
  local n=redis.call('INCR',KEYS[3])
  if n==1 then redis.call('PEXPIRE',KEYS[3],ARGV[5]) end
  return 0
end
if #KEYS == 4 then
  redis.call('SET',KEYS[4],ARGV[6],'PX',ARGV[7])
  redis.call('DEL',KEYS[1],KEYS[2],KEYS[3])
end
return 1
`)

func (s *AuthService) finishOTP(ctx context.Context, keys otpKeys, state otpState, matched bool, ticketKey, userID string) error {
	redisKeys := []string{keys.code, keys.owner, keys.failures}
	if ticketKey != "" {
		redisKeys = append(redisKeys, ticketKey)
	}
	n, err := finishOTPScript.Run(ctx, s.rdb, redisKeys, state.owner, state.code, matched, otpMaxFails, otpFailTTL.Milliseconds(), userID, resetTicketTTL.Milliseconds()).Int()
	if err != nil {
		return fmt.Errorf("verify code state: %w", err)
	}
	if n == 2 {
		return ErrTooManyTries
	}
	if n != 1 {
		return ErrCodeInvalid
	}
	return nil
}

// incrWithTTL 将首次递增与到期设置合为一次操作，登录失败计数不会留下永久键。
func incrWithTTL(ctx context.Context, rdb *redis.Client, key string, ttl time.Duration) (int64, error) {
	return rdb.Eval(ctx, `local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('PEXPIRE',KEYS[1],ARGV[1]) end; return n`, []string{key}, ttl.Milliseconds()).Int64()
}
