package handler

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"github.com/yuanchat/server/internal/model"
	"github.com/yuanchat/server/internal/repository"
	"github.com/yuanchat/server/internal/service"
	"github.com/yuanchat/server/internal/testutil"
	"go.uber.org/zap"
)

// TestUpdateProfileAvatarJSONBinding 不依赖数据库验证清除语义，避免数据库不可用时跳过绑定回归。
func TestUpdateProfileAvatarJSONBinding(test *testing.T) {
	empty, avatar := "", "https://example.com/avatar.jpg"
	for _, testCase := range []struct {
		name, body string
		avatar     *string
		valid      bool
	}{
		{"未提供", `{}`, nil, true},
		{"空值不修改", `{"avatar_url":null}`, nil, true},
		{"空串清除", `{"avatar_url":""}`, &empty, true},
		{"合法网址", `{"avatar_url":"https://example.com/avatar.jpg"}`, &avatar, true},
		{"非法网址", `{"avatar_url":"not a url"}`, nil, false},
		{"空白不是清除", `{"avatar_url":" "}`, nil, false},
		{"错误类型", `{"avatar_url":123}`, nil, false},
		{"清除不绕过昵称校验", `{"avatar_url":"","nickname":""}`, nil, false},
	} {
		test.Run(testCase.name, func(test *testing.T) {
			context, _ := gin.CreateTestContext(httptest.NewRecorder())
			context.Request = httptest.NewRequest(http.MethodPut, "/api/v1/users/me", strings.NewReader(testCase.body))
			context.Request.Header.Set("Content-Type", "application/json")
			var request UpdateProfileRequest
			err := context.ShouldBindJSON(&request)
			if (err == nil) != testCase.valid {
				test.Fatalf("绑定错误=%v，期望有效=%t", err, testCase.valid)
			}
			if err != nil {
				return
			}
			if (request.AvatarURL == nil) != (testCase.avatar == nil) {
				test.Fatalf("头像是否提供不一致：得到%v，期望%v", request.AvatarURL, testCase.avatar)
			}
			if request.AvatarURL != nil && *request.AvatarURL != *testCase.avatar {
				test.Fatalf("头像=%q，期望%q", *request.AvatarURL, *testCase.avatar)
			}
		})
	}
}

// TestUpdateProfileAvatarBinding 验证真实 HTTP 绑定、头像持久化与公开资料通知边界。
func TestUpdateProfileAvatarBinding(t *testing.T) {
	db := testutil.NewDB(t)
	oldAvatar := "https://example.com/old.jpg"
	user := model.User{ID: uuid.New(), ShortID: 9123456, Nickname: "头像验收", PasswordHash: "test", AvatarURL: &oldAvatar}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	svc := service.NewUserService(repository.NewUserRepository(db), nil, nil, nil, zap.NewNop())
	notifications := 0
	notifiedAvatar := ""
	svc.SetProfileNotifier(func(_ []uuid.UUID, updated *model.User) {
		notifications++
		if updated.AvatarURL == nil {
			t.Fatal("显式头像更新不得丢失空字符串")
		}
		notifiedAvatar = *updated.AvatarURL
	})
	h := NewUserHandler(svc, nil, zap.NewNop())
	r := gin.New()
	r.Use(func(c *gin.Context) { c.Set("user_id", user.ID) })
	r.PUT("/api/v1/users/me", h.UpdateProfile)
	for _, tc := range []struct {
		name, body, avatar string
		status, notices    int
	}{
		{"未提供", `{}`, oldAvatar, http.StatusOK, 0},
		{"空值不修改", `{"avatar_url":null}`, oldAvatar, http.StatusOK, 0},
		{"空串清除", `{"avatar_url":""}`, "", http.StatusOK, 1},
		{"合法网址", `{"avatar_url":"https://example.com/new.jpg"}`, "https://example.com/new.jpg", http.StatusOK, 1},
		{"非法网址", `{"avatar_url":"not a url"}`, oldAvatar, http.StatusBadRequest, 0},
		{"空白不是清除", `{"avatar_url":" "}`, oldAvatar, http.StatusBadRequest, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if err := db.Model(&user).Update("avatar_url", oldAvatar).Error; err != nil {
				t.Fatal(err)
			}
			notifications = 0
			req := httptest.NewRequest(http.MethodPut, "/api/v1/users/me", strings.NewReader(tc.body))
			req.Header.Set("Content-Type", "application/json")
			w := httptest.NewRecorder()
			r.ServeHTTP(w, req)
			if w.Code != tc.status {
				t.Fatalf("状态码=%d，期望%d，响应=%s", w.Code, tc.status, w.Body.String())
			}
			if tc.status == http.StatusOK {
				var response struct {
					Data struct {
						AvatarURL *string `json:"avatar_url"`
					} `json:"data"`
				}
				if err := json.Unmarshal(w.Body.Bytes(), &response); err != nil {
					t.Fatal(err)
				}
				if response.Data.AvatarURL == nil || *response.Data.AvatarURL != tc.avatar {
					t.Fatalf("响应头像=%v，期望%q", response.Data.AvatarURL, tc.avatar)
				}
			}
			var stored model.User
			if err := db.First(&stored, "id = ?", user.ID).Error; err != nil {
				t.Fatal(err)
			}
			if stored.AvatarURL == nil || *stored.AvatarURL != tc.avatar || notifications != tc.notices {
				t.Fatalf("头像=%v，期望%q；通知=%d，期望%d", stored.AvatarURL, tc.avatar, notifications, tc.notices)
			}
			if notifications > 0 && notifiedAvatar != tc.avatar {
				t.Fatalf("通知头像=%q，期望%q", notifiedAvatar, tc.avatar)
			}
		})
	}
}
