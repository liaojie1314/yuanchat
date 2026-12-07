// Package service 的 auth 部分负责忘记密码链路、账号级登录防护与扫码登录。
package service

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"math/big"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/redis/go-redis/v9"
	"github.com/yuanchat/server/internal/model"
	"github.com/yuanchat/server/internal/pkg/codesender"
	"github.com/yuanchat/server/internal/pkg/jwt"
	"github.com/yuanchat/server/internal/pkg/password"
	"github.com/yuanchat/server/internal/repository"
	"go.uber.org/zap"
)

// 忘记密码链路的时限与阈值。数值取自设计文档，改动会直接影响安全边界。
const (
	otpTTL         = 5 * time.Minute
	otpCooldownTTL = time.Minute
	otpFailTTL     = 15 * time.Minute
	otpMaxFails    = 5
	resetTicketTTL = 5 * time.Minute
)

// AuthService 可能返回的错误。
var (
	ErrCodeCooldown = errors.New("verification code cooldown")
	ErrCodeInvalid  = errors.New("invalid verification code")
	// ErrTargetNotEmail 表示发码目标不是邮箱。验证码通道是 SMTP，只能发邮件。
	ErrTargetNotEmail = errors.New("verification target must be an email")
	ErrTooManyTries   = errors.New("too many verification attempts")
	ErrTicketInvalid  = errors.New("invalid reset ticket")
)

// AuthService 编排忘记密码的三段式流程、账号级登录防护与扫码登录状态机。
//
// 与 UserService 分开是因为本服务依赖 Redis 与验证码下发通道，
// 而注册 / 登录 / 资料那条链路不需要它们。
type AuthService struct {
	repo   *repository.UserRepository
	codes  *repository.VerificationCodeRepository
	rdb    *redis.Client
	sender codesender.Sender
	jwtGen *jwt.Generator
	logger *zap.Logger
	// revokeSessions 在密码提交后按实际新版本关闭旧连接，必需接线。
	revokeSessions func(uuid.UUID, int) int
}

// NewAuthService 构造忘记密码、登录防护与扫码登录服务。
//
// jwtGen 是扫码确认时签发令牌用的签发器，与登录链路共用同一个实例，
// 否则扫码换出的令牌会用另一把密钥签名，其他端一律验不过。
func NewAuthService(
	repo *repository.UserRepository,
	codes *repository.VerificationCodeRepository,
	rdb *redis.Client,
	sender codesender.Sender,
	jwtGen *jwt.Generator,
	logger *zap.Logger,
	revokeSessions func(uuid.UUID, int) int,
) *AuthService {
	if revokeSessions == nil {
		panic("NewAuthService requires session revocation")
	}
	return &AuthService{repo: repo, codes: codes, rdb: rdb, sender: sender, jwtGen: jwtGen, logger: logger, revokeSessions: revokeSessions}
}

// Redis 键一律带 auth: 命名空间，避免与裸键混在一起。
//
// target 是邮箱：键里带的就是用户输入的原值，不同账号天然不会互相覆盖。
func otpKey(target string) string         { return "auth:pwd:otp:" + target }
func otpCooldownKey(target string) string { return "auth:pwd:otp:cd:" + target }
func otpFailKey(target string) string     { return "auth:pwd:otp:fail:" + target }
func resetTicketKey(ticket string) string { return "auth:pwd:ticket:" + ticket }
func regOtpKey(email string) string       { return "auth:reg:otp:" + email }
func regCooldownKey(email string) string  { return "auth:reg:otp:cd:" + email }
func regFailKey(email string) string      { return "auth:reg:otp:fail:" + email }

// findByAccount 按邮箱查账号。
//
// 忘记密码只认邮箱 —— 验证码要发到一个能收的地方，元聊号不是联系方式，
// 手机号已于迁移 021 彻底移除。非邮箱输入在入口就被 ErrTargetNotEmail 拒掉，
// 这里仍留一层形态判断，避免把元聊号当邮箱查出个 NULL 匹配。
//
// repo 方法对未命中返回 (nil, nil)，调用方据此判断账号不存在。
func (s *AuthService) findByAccount(ctx context.Context, target string) (*model.User, error) {
	if !strings.Contains(target, "@") {
		return nil, nil
	}
	return s.repo.FindByEmail(ctx, target)
}

// SendResetCode 先取得与账号存在性无关的冷却，再向已注册邮箱发送验证码。
// Sender 失败统一接受并保留冷却，防止同步响应泄露账号存在性；基础设施错误仍返回。
func (s *AuthService) SendResetCode(ctx context.Context, target string) error {
	if !validOTPEmail(target) {
		return ErrTargetNotEmail
	}
	keys := resetOTPKeys(target)
	state, err := s.reserveOTP(ctx, keys)
	if err != nil {
		return err
	}
	user, err := s.findByAccount(ctx, target)
	if err != nil {
		if cleanupErr := s.clearOTP(ctx, keys, state.owner, true); cleanupErr != nil {
			s.logger.Error("查询账号失败后清理验证码失败", zap.Error(cleanupErr))
		}
		return fmt.Errorf("find user: %w", err)
	}
	if user == nil {
		return s.clearOTP(ctx, keys, state.owner, false)
	}
	// 审计只写不读，失败不取消已取得的发送权。
	if err := s.codes.Create(ctx, &model.VerificationCode{
		ID: uuid.New(), Target: target, Code: state.code,
		Type: model.VerificationTypePasswordReset, ExpiresAt: time.Now().Add(otpTTL),
	}); err != nil {
		s.logger.Warn("写入验证码审计行失败", zap.Error(err))
	}
	if err := s.sender.Send(ctx, target, state.code); err != nil {
		s.logger.Error("找回密码验证码下发失败", zap.Error(err))
		if cleanupErr := s.clearOTP(ctx, keys, state.owner, false); cleanupErr != nil {
			return fmt.Errorf("clear failed code: %w", cleanupErr)
		}
	}
	return nil
}

// VerifyResetCode 校验固定六位验证码，并按当前归属与失败锁原子换发一张票据。
// 输入错误只递增当前轮次失败计数；正确码在票据写入的同一操作中消费。
func (s *AuthService) VerifyResetCode(ctx context.Context, target, code string) (string, int, error) {
	if !validOTPEmail(target) {
		return "", 0, ErrCodeInvalid
	}
	keys := resetOTPKeys(target)
	state, err := s.readOTP(ctx, keys)
	if err != nil {
		return "", 0, err
	}
	if !matchesOTP(state, code) {
		return "", 0, s.finishOTP(ctx, keys, state, false, "", "")
	}
	user, err := s.findByAccount(ctx, target)
	if err != nil {
		return "", 0, fmt.Errorf("find user: %w", err)
	}
	if user == nil {
		return "", 0, ErrCodeInvalid
	}
	ticket, err := randomToken(32)
	if err != nil {
		return "", 0, fmt.Errorf("generate ticket: %w", err)
	}
	if err := s.finishOTP(ctx, keys, state, true, resetTicketKey(ticket), user.ID.String()); err != nil {
		return "", 0, err
	}
	if err := s.codes.MarkUsed(ctx, target, state.code); err != nil {
		s.logger.Warn("标记验证码审计行已使用失败", zap.Error(err))
	}
	return ticket, int(resetTicketTTL.Seconds()), nil
}

// ResetPassword 消费一次性票据并写入新密码，同时递增 token_version 吊销全部旧令牌。
//
// 复杂度校验刻意排在消费票据之前：密码不合规时票据仍然可用，
// 用户可以直接重填，不必从发码重来。
func (s *AuthService) ResetPassword(ctx context.Context, ticket, newPassword string) error {
	if err := ValidatePasswordStrength(newPassword); err != nil {
		return err
	}

	// GETDEL 取出即失效，保证同一张票只能改一次密码
	userID, err := s.rdb.GetDel(ctx, resetTicketKey(ticket)).Result()
	if errors.Is(err, redis.Nil) {
		return ErrTicketInvalid
	}
	if err != nil {
		return fmt.Errorf("consume ticket: %w", err)
	}
	uid, err := uuid.Parse(userID)
	if err != nil {
		return ErrTicketInvalid
	}

	hash, err := password.Hash(newPassword)
	if err != nil {
		return fmt.Errorf("hash password: %w", err)
	}
	version, err := s.repo.UpdatePasswordAndBumpTokenVersion(ctx, userID, hash)
	if err != nil {
		return fmt.Errorf("update password: %w", err)
	}
	s.revokeSessions(uid, version)

	s.logger.Info("密码已重置，该用户旧令牌全部失效", zap.String("user_id", userID))
	return nil
}

// randomDigits 返回 n 位十进制验证码，取自密码学安全随机源。
//
// 刻意不用 math/rand：验证码是安全凭据，可预测即可被枚举。
func randomDigits(n int) (string, error) {
	b := make([]byte, n)
	for i := range b {
		v, err := rand.Int(rand.Reader, big.NewInt(10))
		if err != nil {
			return "", err
		}
		b[i] = byte('0' + v.Int64())
	}
	return string(b), nil
}

// randomToken 返回 n 字节密码学随机数的 URL-safe base64 编码。
func randomToken(n int) (string, error) {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

// ErrOldPasswordWrong 表示改密时提供的当前密码不正确。
var ErrOldPasswordWrong = errors.New("old password is incorrect")

// ChangePassword 校验当前密码后改密（登录态直接改，不走邮箱验证码）。
//
// 与三段式重置的区别只在凭据来源：那条链路用邮箱验证码证明邮箱归属，
// 这条用当前密码证明本人在场。收尾完全一致 —— 同样递增 token_version，
// 因此改密后该用户所有设备（含当前设备）的既有令牌立即失效，调用方需要重新登录。
//
// 当前密码错误返回 ErrOldPasswordWrong；新密码不合复杂度返回 *WeakPasswordError；
// 账号被封禁返回 ErrUserBanned。三者都不会写库。
func (s *AuthService) ChangePassword(ctx context.Context, userID, oldPassword, newPassword string) error {
	uid, err := uuid.Parse(userID)
	if err != nil {
		return ErrUserNotFound
	}
	user, err := s.repo.FindByID(ctx, uid)
	if err != nil {
		return fmt.Errorf("find user: %w", err)
	}
	if user == nil {
		return ErrUserNotFound
	}
	if user.Status == model.UserStatusDisabled {
		return ErrUserBanned
	}
	// 先验旧密码再验新密码强度：否则「旧密码填错 + 新密码太弱」时会先暴露强度规则，
	// 等于给不知道旧密码的人提供了一个可用的探针
	if !password.Verify(user.PasswordHash, oldPassword) {
		return ErrOldPasswordWrong
	}
	if err := ValidatePasswordStrength(newPassword); err != nil {
		return err
	}

	hash, err := password.Hash(newPassword)
	if err != nil {
		return fmt.Errorf("hash password: %w", err)
	}
	version, err := s.repo.UpdatePasswordAndBumpTokenVersion(ctx, userID, hash)
	if err != nil {
		return fmt.Errorf("update password: %w", err)
	}
	s.revokeSessions(uid, version)

	s.logger.Info("密码已修改，该用户旧令牌全部失效", zap.String("user_id", userID))
	return nil
}

// SendRegisterCode 向邮箱发送注册码，原子抢占冷却；失败只释放本次仍拥有的状态。
// 已注册邮箱也照常发送，账号查重仍由最终注册处理。
func (s *AuthService) SendRegisterCode(ctx context.Context, email string) error {
	if !validOTPEmail(email) {
		return ErrTargetNotEmail
	}
	keys := registerOTPKeys(email)
	state, err := s.reserveOTP(ctx, keys)
	if err != nil {
		return err
	}
	if err := s.codes.Create(ctx, &model.VerificationCode{
		ID: uuid.New(), Target: email, Code: state.code,
		Type: model.VerificationTypeRegister, ExpiresAt: time.Now().Add(otpTTL),
	}); err != nil {
		s.logger.Warn("写入验证码审计行失败", zap.Error(err))
	}
	if err := s.sender.Send(ctx, email, state.code); err != nil {
		if cleanupErr := s.clearOTP(ctx, keys, state.owner, true); cleanupErr != nil {
			s.logger.Error("下发失败后清理验证码失败", zap.Error(cleanupErr))
		}
		return fmt.Errorf("send code: %w", err)
	}
	return nil
}

// ConsumeRegisterCode 校验注册码并返回归属；注册失败时仍可重试，不提前消费验证码。
func (s *AuthService) ConsumeRegisterCode(ctx context.Context, email, code string) (string, error) {
	if !validOTPEmail(email) {
		return "", ErrCodeInvalid
	}
	keys := registerOTPKeys(email)
	state, err := s.readOTP(ctx, keys)
	if err != nil {
		return "", err
	}
	if err := s.finishOTP(ctx, keys, state, matchesOTP(state, code), "", ""); err != nil {
		return "", err
	}
	return state.owner, nil
}

// ClearRegisterCode 只在建号成功后清理已验证归属，迟到回调不得删除新发的验证码。
func (s *AuthService) ClearRegisterCode(ctx context.Context, email, owner string) {
	if !validOTPEmail(email) {
		return
	}
	if err := s.clearOTP(ctx, registerOTPKeys(email), owner, false); err != nil {
		s.logger.Warn("清除注册验证码失败", zap.Error(err))
	}
}
