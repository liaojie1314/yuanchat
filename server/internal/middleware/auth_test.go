package middleware

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"github.com/yuanchat/server/internal/config"
	"github.com/yuanchat/server/internal/pkg/jwt"
)

// authVersionReader 记录中间件是否查询了当前账号的权威版本。
type authVersionReader struct {
	version int
	err     error
	calls   int
	userID  uuid.UUID
}

func (v *authVersionReader) TokenVersion(_ context.Context, userID uuid.UUID) (int, error) {
	v.calls++
	v.userID = userID
	return v.version, v.err
}

// TestAuthRequiredVersionBoundary 保证旧版本与不可读取账号不会进入业务处理器。
func TestAuthRequiredVersionBoundary(t *testing.T) {
	for _, tc := range []struct {
		name       string
		version    int
		err        error
		refresh    bool
		wantStatus int
		wantReads  int
	}{
		{"current", 1, nil, false, http.StatusNoContent, 1},
		{"revoked", 2, nil, false, http.StatusUnauthorized, 1},
		{"unknown user", 0, errors.New("not found"), false, http.StatusUnauthorized, 1},
		{"disabled user", 0, errors.New("disabled"), false, http.StatusUnauthorized, 1},
		{"storage failure", 0, errors.New("database unavailable"), false, http.StatusUnauthorized, 1},
		{"refresh token", 1, nil, true, http.StatusUnauthorized, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := config.JWTConfig{Secret: "auth-version-test-secret"}
			uid := uuid.New()
			pair, err := jwt.NewGenerator(cfg.Secret, time.Hour, time.Hour).GeneratePair(uid, "test-device", 1)
			if err != nil {
				t.Fatal(err)
			}
			token := pair.AccessToken
			if tc.refresh {
				token = pair.RefreshToken
			}
			versions := &authVersionReader{version: tc.version, err: tc.err}
			ran := false
			r := gin.New()
			r.GET("/private", AuthRequired(cfg, versions), func(c *gin.Context) {
				ran = true
				got, ok := GetUserID(c)
				if !ok || got != uid || c.GetString("device_id") != "test-device" {
					t.Error("认证通过后账号或设备上下文错误")
				}
				c.Status(http.StatusNoContent)
			})
			req := httptest.NewRequest(http.MethodGet, "/private", nil)
			req.Header.Set("Authorization", "Bearer "+token)
			w := httptest.NewRecorder()
			r.ServeHTTP(w, req)
			if w.Code != tc.wantStatus || ran != (tc.wantStatus == http.StatusNoContent) {
				t.Fatalf("status=%d business handler ran=%v", w.Code, ran)
			}
			if versions.calls != tc.wantReads || (versions.calls > 0 && versions.userID != uid) {
				t.Fatalf("version reads=%d; queried requested user=%v", versions.calls, versions.userID == uid)
			}
		})
	}
}

// TestAuthRequiredMissingReaderFailsFast 防止漏接安全依赖退化为只验证签名。
func TestAuthRequiredMissingReaderFailsFast(t *testing.T) {
	defer func() {
		if recover() == nil {
			t.Error("缺少版本读取依赖应在装配时失败")
		}
	}()
	AuthRequired(config.JWTConfig{}, nil)
}
