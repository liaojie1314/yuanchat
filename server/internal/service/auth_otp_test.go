package service

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/yuanchat/server/internal/testutil"
)

// otpSenderFunc 在真实 Redis/数据库之外控制发送完成顺序，不改变验证码状态。
type otpSenderFunc func(context.Context, string, string) error

func (f otpSenderFunc) Send(ctx context.Context, target, code string) error {
	return f(ctx, target, code)
}

// TestOTPConcurrentReservation 每个邮箱在冷却期内只能获得一次发送权。
func TestOTPConcurrentReservation(t *testing.T) {
	for _, reset := range []bool{false, true} {
		t.Run(map[bool]string{false: "register", true: "reset"}[reset], func(t *testing.T) {
			f := newAuthFixtureDB(t, testutil.NewPooledDB(t))
			_, email := f.seedResetUser(t, "otp-concurrent")
			send := f.svc.SendRegisterCode
			if reset {
				send = f.svc.SendResetCode
			}
			start := make(chan struct{})
			results := make(chan error, 16)
			for i := 0; i < cap(results); i++ {
				go func() { <-start; results <- send(context.Background(), email) }()
			}
			close(start)
			successes := 0
			for i := 0; i < cap(results); i++ {
				err := <-results
				if err == nil {
					successes++
				} else if !errors.Is(err, ErrCodeCooldown) {
					t.Errorf("unexpected error: %v", err)
				}
			}
			if successes != 1 || f.sender.count() != 1 {
				t.Fatalf("reservations=%d sends=%d", successes, f.sender.count())
			}
		})
	}
}

// TestResetCodeUnknownAccountHasSameCooldown 避免连续请求的状态码泄露账号存在性。
func TestResetCodeUnknownAccountHasSameCooldown(t *testing.T) {
	f := newAuthFixture(t)
	ctx := context.Background()
	email := "unknown-otp@example.com"
	if err := f.svc.SendResetCode(ctx, email); err != nil {
		t.Fatal(err)
	}
	if err := f.svc.SendResetCode(ctx, email); !errors.Is(err, ErrCodeCooldown) {
		t.Fatalf("重复匿名请求应冷却: %v", err)
	}
	if f.sender.count() != 0 {
		t.Fatal("未知账号不应发送邮件")
	}
	if f.exists(t, otpKey(email)) {
		t.Fatal("未知账号不应保留有效验证码")
	}
}

// TestOTPDelayedFailureCannotDeleteNewReservation 旧发送跨冷却后失败不能删除新一轮凭据。
func TestOTPDelayedFailureCannotDeleteNewReservation(t *testing.T) {
	for _, reset := range []bool{false, true} {
		t.Run(map[bool]string{false: "register", true: "reset"}[reset], func(t *testing.T) {
			f := newAuthFixture(t)
			_, email := f.seedResetUser(t, "otp-delayed")
			started, release := make(chan struct{}), make(chan struct{})
			var once sync.Once
			defer once.Do(func() { close(release) })
			var calls atomic.Int32
			f.svc.sender = otpSenderFunc(func(context.Context, string, string) error {
				if calls.Add(1) == 1 {
					close(started)
					<-release
					return errors.New("old request failed")
				}
				return nil
			})
			send, key, cooldown, fails := f.svc.SendRegisterCode, regOtpKey(email), regCooldownKey(email), regFailKey(email)
			if reset {
				send, key, cooldown, fails = f.svc.SendResetCode, otpKey(email), otpCooldownKey(email), otpFailKey(email)
			}
			done := make(chan error, 1)
			go func() { done <- send(context.Background(), email) }()
			select {
			case <-started:
			case <-time.After(3 * time.Second):
				t.Fatal("发送未开始")
			}
			f.mr.FastForward(61 * time.Second)
			if err := send(context.Background(), email); err != nil {
				t.Fatal(err)
			}
			fresh, err := f.rdb.Get(context.Background(), key).Result()
			if err != nil {
				t.Fatal(err)
			}
			if err := f.rdb.Set(context.Background(), fails, 2, otpFailTTL).Err(); err != nil {
				t.Fatal(err)
			}
			once.Do(func() { close(release) })
			err = <-done
			if (err == nil) != reset {
				t.Errorf("找回统一接受、注册反馈发送失败，err=%v", err)
			}
			got, err := f.rdb.Get(context.Background(), key).Result()
			if err != nil || got != fresh || !f.exists(t, cooldown) {
				t.Fatal("旧发送失败删除了新凭据或冷却")
			}
			if n, _ := f.rdb.Get(context.Background(), fails).Int(); n != 2 {
				t.Fatal("旧失败改动了新轮次的失败计数")
			}
		})
	}
}

// TestResetCodeSenderFailureIsAnonymous 下发错误不通过同步响应或冷却差异暴露注册状态。
func TestResetCodeSenderFailureIsAnonymous(t *testing.T) {
	f := newAuthFixture(t)
	_, email := f.seedResetUser(t, "otp-send-failed")
	f.sender.err = errors.New("mail unavailable")
	if err := f.svc.SendResetCode(context.Background(), email); err != nil {
		t.Fatalf("找回发送失败应统一接受: %v", err)
	}
	if f.exists(t, otpKey(email)) {
		t.Fatal("发送失败的验证码未清理")
	}
	if err := f.svc.SendResetCode(context.Background(), email); !errors.Is(err, ErrCodeCooldown) {
		t.Fatalf("失败后仍应冷却: %v", err)
	}
}

// TestOTPConcurrentResetVerification 同一验证码并发验证只产生一张有效重置票据。
func TestOTPConcurrentResetVerification(t *testing.T) {
	f := newAuthFixtureDB(t, testutil.NewPooledDB(t))
	_, email := f.seedResetUser(t, "otp-verify-concurrent")
	ctx := context.Background()
	if err := f.svc.SendResetCode(ctx, email); err != nil {
		t.Fatal(err)
	}
	code := f.currentOTP(t, email)
	start := make(chan struct{})
	type result struct {
		ticket string
		err    error
	}
	results := make(chan result, 16)
	for i := 0; i < cap(results); i++ {
		go func() {
			<-start
			ticket, _, err := f.svc.VerifyResetCode(ctx, email, code)
			results <- result{ticket, err}
		}()
	}
	close(start)
	successes := 0
	for i := 0; i < cap(results); i++ {
		r := <-results
		if r.err == nil {
			successes++
			if r.ticket == "" || !f.exists(t, resetTicketKey(r.ticket)) {
				t.Error("成功响应必须有有效票据")
			}
		} else if !errors.Is(r.err, ErrCodeInvalid) {
			t.Errorf("unexpected verification error: %v", r.err)
		}
	}
	tickets, err := f.rdb.Keys(ctx, "auth:pwd:ticket:*").Result()
	if err != nil {
		t.Fatal(err)
	}
	if successes != 1 || len(tickets) != 1 {
		t.Fatalf("successes=%d tickets=%d", successes, len(tickets))
	}
}

// wrongOTP 返回固定六位但必定不匹配的输入，避免随机生成全零码时测试偶发失效。
func wrongOTP(code string) string {
	if code[0] == '0' {
		return "1" + code[1:]
	}
	return "0" + code[1:]
}

// TestRegisterCodeOldSuccessCannotClearNewCode 慢建号回调只能清理自己验证的那一轮。
func TestRegisterCodeOldSuccessCannotClearNewCode(t *testing.T) {
	f := newAuthFixture(t)
	ctx := context.Background()
	email := "register-owner@example.com"
	if err := f.svc.SendRegisterCode(ctx, email); err != nil {
		t.Fatal(err)
	}
	owner, err := f.svc.ConsumeRegisterCode(ctx, email, f.sender.code)
	if err != nil || owner == "" {
		t.Fatal("验证应返回非空归属")
	}
	f.mr.FastForward(61 * time.Second)
	if err := f.svc.SendRegisterCode(ctx, email); err != nil {
		t.Fatal(err)
	}
	fresh := f.sender.code
	f.svc.ClearRegisterCode(ctx, email, owner)
	freshOwner, err := f.svc.ConsumeRegisterCode(ctx, email, fresh)
	if err != nil || freshOwner == owner {
		t.Fatal("旧建号回调影响了新验证码")
	}
	f.svc.ClearRegisterCode(ctx, email, freshOwner)
	if _, err := f.svc.ConsumeRegisterCode(ctx, email, fresh); !errors.Is(err, ErrCodeInvalid) {
		t.Fatal("当前成功建号后验证码应失效")
	}
}

// TestOTPConcurrentFailuresRespectLock 并发错误尝试最多记五次，正确码也不能绕过已生效的锁。
func TestOTPConcurrentFailuresRespectLock(t *testing.T) {
	f := newAuthFixture(t)
	ctx := context.Background()
	_, email := f.seedResetUser(t, "otp-concurrent-lock")
	if err := f.svc.SendResetCode(ctx, email); err != nil {
		t.Fatal(err)
	}
	code := f.currentOTP(t, email)
	start, done := make(chan struct{}), make(chan error, 16)
	for i := 0; i < cap(done); i++ {
		go func() { <-start; _, _, err := f.svc.VerifyResetCode(ctx, email, wrongOTP(code)); done <- err }()
	}
	close(start)
	for i := 0; i < cap(done); i++ {
		if err := <-done; !errors.Is(err, ErrCodeInvalid) && !errors.Is(err, ErrTooManyTries) {
			t.Errorf("unexpected error: %v", err)
		}
	}
	if n, _ := f.rdb.Get(ctx, otpFailKey(email)).Int(); n != 5 {
		t.Fatalf("失败计数=%d, want 5", n)
	}
	if ttl := f.mr.TTL(otpFailKey(email)); ttl <= 0 {
		t.Fatal("首次失败计数必须同时设置到期时间")
	}
	if _, _, err := f.svc.VerifyResetCode(ctx, email, code); !errors.Is(err, ErrTooManyTries) {
		t.Fatalf("正确码不能绕过锁: %v", err)
	}
}

// TestOTPInfrastructureAndAuditFailures Redis 失败应拒绝发送，审计失败不得取消已取得的发送权。
func TestOTPInfrastructureAndAuditFailures(t *testing.T) {
	t.Run("redis unavailable", func(t *testing.T) {
		f := newAuthFixture(t)
		if err := f.rdb.Close(); err != nil {
			t.Fatal(err)
		}
		if err := f.svc.SendRegisterCode(context.Background(), "redis-down@example.com"); err == nil {
			t.Fatal("Redis 失败不能报告已发送")
		}
		if f.sender.count() != 0 {
			t.Fatal("未取得发送权不能发信")
		}
	})
	t.Run("audit unavailable", func(t *testing.T) {
		f := newAuthFixture(t)
		if err := f.db.Exec("DROP TABLE verification_codes").Error; err != nil {
			t.Fatal(err)
		}
		if err := f.svc.SendRegisterCode(context.Background(), "audit-down@example.com"); err != nil {
			t.Fatal(err)
		}
		if f.sender.count() != 1 || !f.exists(t, regCooldownKey("audit-down@example.com")) {
			t.Fatal("审计故障不能绕过或取消发送预留")
		}
	})
}

// TestOTPStaleAttemptCannotChangeNewGeneration 模拟读完旧码后挂起，再恢复校验的请求。
func TestOTPStaleAttemptCannotChangeNewGeneration(t *testing.T) {
	f := newAuthFixture(t)
	ctx := context.Background()
	_, email := f.seedResetUser(t, "otp-stale-verify")
	keys := resetOTPKeys(email)
	if err := f.svc.SendResetCode(ctx, email); err != nil {
		t.Fatal(err)
	}
	old, err := f.svc.readOTP(ctx, keys)
	if err != nil {
		t.Fatal(err)
	}
	f.mr.FastForward(61 * time.Second)
	if err := f.svc.SendResetCode(ctx, email); err != nil {
		t.Fatal(err)
	}
	// 六位随机码可能重复，刻意重用旧值，证明真正隔离轮次的是归属而非码值。
	if err := f.rdb.Set(ctx, keys.code, old.code, otpTTL).Err(); err != nil {
		t.Fatal(err)
	}
	fresh := f.currentOTP(t, email)
	if err := f.rdb.Set(ctx, keys.failures, 2, otpFailTTL).Err(); err != nil {
		t.Fatal(err)
	}
	for _, matched := range []bool{false, true} {
		if err := f.svc.finishOTP(ctx, keys, old, matched, resetTicketKey("stale-attempt"), "unused"); !errors.Is(err, ErrCodeInvalid) {
			t.Fatalf("旧轮次应拒绝: %v", err)
		}
	}
	if f.exists(t, resetTicketKey("stale-attempt")) {
		t.Fatal("旧轮次产生了票据")
	}
	if got := f.currentOTP(t, email); got != fresh {
		t.Fatal("旧轮次改变了新验证码")
	}
	if n, _ := f.rdb.Get(ctx, keys.failures).Int(); n != 2 {
		t.Fatal("旧轮次改变了新失败计数")
	}
	if _, _, err := f.svc.VerifyResetCode(ctx, email, fresh); err != nil {
		t.Fatalf("新码应仍可使用: %v", err)
	}
}

// TestOTPLegacyCodeRemainsUsable 保留部署前已发、尚未过期且没有归属键的验证码。
func TestOTPLegacyCodeRemainsUsable(t *testing.T) {
	f := newAuthFixture(t)
	ctx := context.Background()
	_, email := f.seedResetUser(t, "otp-legacy")
	if err := f.rdb.Set(ctx, otpKey(email), "123456", otpTTL).Err(); err != nil {
		t.Fatal(err)
	}
	if _, _, err := f.svc.VerifyResetCode(ctx, email, "123456"); err != nil {
		t.Fatalf("既有有效码应仍可消费: %v", err)
	}
	if _, _, err := f.svc.VerifyResetCode(ctx, email, "123456"); !errors.Is(err, ErrCodeInvalid) {
		t.Fatal("既有码也不能重复消费")
	}
}

// TestOTPNamespaceLikeTargetsAreRejected 非邮箱的命名空间片段不能改动其他账号的失败锁。
func TestOTPNamespaceLikeTargetsAreRejected(t *testing.T) {
	f := newAuthFixture(t)
	ctx := context.Background()
	_, email := f.seedResetUser(t, "otp-target-boundary")
	if err := f.rdb.Set(ctx, otpKey(email), "123456", otpTTL).Err(); err != nil {
		t.Fatal(err)
	}
	if err := f.rdb.Set(ctx, otpFailKey(email), 5, otpFailTTL).Err(); err != nil {
		t.Fatal(err)
	}
	for _, target := range []string{"fail:" + email, "cd:" + email, "Name <" + email + ">", "Team: " + email + ";"} {
		if err := f.svc.SendResetCode(ctx, target); !errors.Is(err, ErrTargetNotEmail) {
			t.Errorf("非邮箱目标未被拒绝: %v", err)
		}
		if _, _, err := f.svc.VerifyResetCode(ctx, target, "123456"); !errors.Is(err, ErrCodeInvalid) {
			t.Error("异常目标不能进入找回验证")
		}
		if err := f.svc.SendRegisterCode(ctx, target); !errors.Is(err, ErrTargetNotEmail) {
			t.Error("异常目标不能进入注册发码")
		}
		if _, err := f.svc.ConsumeRegisterCode(ctx, target, "123456"); !errors.Is(err, ErrCodeInvalid) {
			t.Error("异常目标不能进入注册验证")
		}
		f.svc.ClearRegisterCode(ctx, target, "")
	}
	if n, _ := f.rdb.Get(ctx, otpFailKey(email)).Int(); n != 5 {
		t.Fatal("异常目标改动了其他账号的失败锁")
	}
	if code, _ := f.rdb.Get(ctx, otpKey(email)).Result(); code != "123456" {
		t.Fatal("异常目标改动了其他账号的验证码")
	}
	if f.sender.count() != 0 {
		t.Fatal("异常目标不能发信")
	}
}

// TestOTPEmailAliasesPreserveInput 支持常用别名与子域，不擅自改变邮箱大小写或内容。
func TestOTPEmailAliasesPreserveInput(t *testing.T) {
	f := newAuthFixture(t)
	for _, email := range []string{"User+work@sub.example.com", "first.last@company.example"} {
		if err := f.svc.SendRegisterCode(context.Background(), email); err != nil {
			t.Fatalf("合法邮箱被拒绝: %v", err)
		}
		if f.sender.target != email {
			t.Fatal("发送目标被擅自改写")
		}
	}
}

// TestOTPCanceledSendStillCleansOwnedCode 请求取消后仍须清理自己的失败凭据，不能用失效上下文跳过。
func TestOTPCanceledSendStillCleansOwnedCode(t *testing.T) {
	for _, reset := range []bool{false, true} {
		t.Run(map[bool]string{false: "register", true: "reset"}[reset], func(t *testing.T) {
			f := newAuthFixture(t)
			_, email := f.seedResetUser(t, "otp-canceled-send")
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			f.svc.sender = otpSenderFunc(func(context.Context, string, string) error { cancel(); return context.Canceled })
			send, keys := f.svc.SendRegisterCode, registerOTPKeys(email)
			if reset {
				send, keys = f.svc.SendResetCode, resetOTPKeys(email)
			}
			err := send(ctx, email)
			if (err == nil) != reset {
				t.Errorf("失败响应语义错误: %v", err)
			}
			if f.exists(t, keys.code) || f.exists(t, keys.owner) {
				t.Fatal("取消的发送留下了有效凭据")
			}
			if f.exists(t, keys.cooldown) != reset {
				t.Fatal("取消后的冷却不符合注册/找回策略")
			}
		})
	}
}
