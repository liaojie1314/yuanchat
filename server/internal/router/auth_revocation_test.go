package router

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/gorilla/websocket"
	"github.com/yuanchat/server/internal/config"
	"github.com/yuanchat/server/internal/model"
	"github.com/yuanchat/server/internal/pkg/jwt"
	"github.com/yuanchat/server/internal/repository"
	"github.com/yuanchat/server/internal/service"
	"github.com/yuanchat/server/internal/testutil"
	"github.com/yuanchat/server/internal/ws"
	"go.uber.org/zap"
	"gorm.io/gorm"
)

// authRevocationFixture 使用真实 HTTP/WS 监听器和独立 PG，覆盖生产路由装配。
type authRevocationFixture struct {
	db     *gorm.DB
	rest   *httptest.Server
	socket *httptest.Server
	client *http.Client
	sender *recordingSender
}

func newAuthRevocationFixture(t *testing.T) *authRevocationFixture {
	t.Helper()
	db := testutil.NewPooledDB(t)
	rdb, _ := testutil.NewRedis(t)
	cfg := authTestConfig()
	cfg.WebSocket.MaxConnectionsPerUser = 4
	cfg.WebSocket.MaxMessageSize = 65536
	cfg.WebSocket.PingInterval = time.Minute
	cfg.WebSocket.PongTimeout = time.Minute
	cfg.WebSocket.WriteTimeout = 5 * time.Second
	sender := &recordingSender{}
	router, socketHandler := Setup(db, rdb, nil, cfg, zap.NewNop(), sender)
	rest := httptest.NewServer(router)
	socket := httptest.NewServer(http.HandlerFunc(socketHandler.ServeWS))
	t.Cleanup(rest.Close)
	t.Cleanup(socket.Close)
	return &authRevocationFixture{
		db: db, rest: rest, socket: socket, sender: sender,
		// race 插桩下并行包的 bcrypt 校验和重哈希会超出 5 秒；连接吊销仍单独限时断言。
		client: &http.Client{Timeout: 20 * time.Second},
	}
}

// request 不打印响应正文，避免失败信息泄露测试中的 token 或验证码。
func (f *authRevocationFixture) request(t *testing.T, method, path, token string, body any) (int, json.RawMessage) {
	t.Helper()
	var input bytes.Buffer
	if body != nil {
		if err := json.NewEncoder(&input).Encode(body); err != nil {
			t.Fatal(err)
		}
	}
	req, err := http.NewRequest(method, f.rest.URL+path, &input)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	response, err := f.client.Do(req)
	if err != nil {
		t.Fatalf("%s %s request failed: %v", method, path, err)
	}
	defer response.Body.Close()
	if response.StatusCode == http.StatusNoContent {
		return response.StatusCode, nil
	}
	var envelope struct {
		Data json.RawMessage `json:"data"`
	}
	if err := json.NewDecoder(response.Body).Decode(&envelope); err != nil {
		t.Fatalf("%s %s: status=%d, invalid JSON response", method, path, response.StatusCode)
	}
	return response.StatusCode, envelope.Data
}

func (f *authRevocationFixture) login(t *testing.T, email, plain string) jwt.TokenPair {
	t.Helper()
	status, data := f.request(t, http.MethodPost, "/api/v1/auth/login", "", map[string]string{
		"account": email, "password": plain,
	})
	if status != http.StatusOK {
		t.Fatalf("login status=%d", status)
	}
	var pair jwt.TokenPair
	if err := json.Unmarshal(data, &pair); err != nil || pair.AccessToken == "" || pair.RefreshToken == "" {
		t.Fatal("login returned no usable token pair")
	}
	return pair
}

func (f *authRevocationFixture) connect(t *testing.T, token string) *websocket.Conn {
	t.Helper()
	endpoint := "ws" + strings.TrimPrefix(f.socket.URL, "http") + "/ws?token=" + url.QueryEscape(token)
	conn, response, err := websocket.DefaultDialer.Dial(endpoint, nil)
	if err != nil {
		status := 0
		if response != nil {
			status = response.StatusCode
			response.Body.Close()
		}
		t.Fatalf("WebSocket handshake failed, status=%d", status)
	}
	t.Cleanup(func() { _ = conn.Close() })
	// ping/pong 确认服务器完成注册并进入读循环，避免把尚未建好的连接当成已被吊销。
	if err := conn.WriteJSON(ws.Envelope{Type: ws.TypePing, Payload: json.RawMessage(`{}`)}); err != nil {
		t.Fatal("WebSocket ping write failed")
	}
	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	var frame ws.Envelope
	if err := conn.ReadJSON(&frame); err != nil || frame.Type != ws.TypePong {
		t.Fatal("WebSocket was not ready before revocation")
	}
	_ = conn.SetReadDeadline(time.Time{})
	return conn
}

func assertRevokedSocketClosed(t *testing.T, conn *websocket.Conn) {
	t.Helper()
	_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	for {
		_, _, err := conn.ReadMessage()
		if err == nil {
			continue
		}
		var timeout net.Error
		if errors.As(err, &timeout) && timeout.Timeout() {
			t.Fatal("revoked WebSocket stayed open until the read deadline")
		}
		var closed *websocket.CloseError
		if !errors.As(err, &closed) || closed.Code != 4401 {
			t.Fatal("revoked WebSocket did not signal the session revocation close code")
		}
		return
	}
}

// TestAuthRevocationThroughRouter 验证改密、找回和两种封禁入口撤销真实 REST/WS 能力。
func TestAuthRevocationThroughRouter(t *testing.T) {
	const originalPassword = "OriginalPass123"
	const updatedPassword = "UpdatedPass456"
	for _, action := range []string{"password", "reset", "ban", "reported-ban"} {
		t.Run(action, func(t *testing.T) {
			f := newAuthRevocationFixture(t)
			user, email := newResetUser(t, f.db, originalPassword)
			pair := f.login(t, email, originalPassword)
			first := f.connect(t, pair.AccessToken)
			second := f.connect(t, pair.AccessToken)
			nextPassword := originalPassword
			refreshStatus := http.StatusUnauthorized
			var adminToken string

			switch action {
			case "password":
				status, _ := f.request(t, http.MethodPost, "/api/v1/auth/password/change", pair.AccessToken, map[string]string{
					"old_password": originalPassword, "new_password": updatedPassword,
				})
				if status != http.StatusNoContent {
					t.Fatalf("password change status=%d", status)
				}
				nextPassword = updatedPassword
			case "reset":
				status, _ := f.request(t, http.MethodPost, "/api/v1/auth/password/otp", "", map[string]string{"account": email})
				if status != http.StatusNoContent {
					t.Fatalf("reset OTP status=%d", status)
				}
				_, _, code := f.sender.last()
				status, data := f.request(t, http.MethodPost, "/api/v1/auth/password/verify", "", map[string]string{"account": email, "code": code})
				var ticket struct {
					Value string `json:"reset_ticket"`
				}
				if err := json.Unmarshal(data, &ticket); status != http.StatusOK || err != nil || ticket.Value == "" {
					t.Fatalf("reset verify status=%d", status)
				}
				status, _ = f.request(t, http.MethodPost, "/api/v1/auth/password/reset", "", map[string]string{
					"reset_ticket": ticket.Value, "new_password": updatedPassword,
				})
				if status != http.StatusNoContent {
					t.Fatalf("password reset status=%d", status)
				}
				nextPassword = updatedPassword
			default:
				admin, adminEmail := newResetUser(t, f.db, originalPassword)
				if err := f.db.Model(admin).Update("role", model.RoleAdmin).Error; err != nil {
					t.Fatal(err)
				}
				adminToken = f.login(t, adminEmail, originalPassword).AccessToken
				path := "/api/v1/admin/users/" + user.ID.String() + "/ban"
				var body any
				if action == "reported-ban" {
					report := &model.Report{
						ID: uuid.New(), ReporterID: admin.ID, TargetType: model.ReportTargetUser,
						TargetID: user.ID, Reason: "认证吊销回归",
					}
					if err := f.db.Create(report).Error; err != nil {
						t.Fatal(err)
					}
					t.Cleanup(func() { f.db.Delete(report) })
					path = "/api/v1/admin/reports/" + report.ID.String() + "/handle"
					body = map[string]string{"action": "delete"}
				}
				status, _ := f.request(t, http.MethodPost, path, adminToken, body)
				if status != http.StatusOK {
					t.Fatalf("ban status=%d", status)
				}
				refreshStatus = http.StatusForbidden
			}

			status, _ := f.request(t, http.MethodGet, "/api/v1/users/me", pair.AccessToken, nil)
			if status != http.StatusUnauthorized {
				t.Errorf("revoked REST token status=%d, want 401", status)
			}
			status, _ = f.request(t, http.MethodPost, "/api/v1/auth/refresh", "", map[string]string{"refresh_token": pair.RefreshToken})
			if status != refreshStatus {
				t.Errorf("revoked refresh status=%d, want %d", status, refreshStatus)
			}
			assertRevokedSocketClosed(t, first)
			assertRevokedSocketClosed(t, second)

			if adminToken != "" {
				status, _ = f.request(t, http.MethodDelete, "/api/v1/admin/users/"+user.ID.String()+"/ban", adminToken, nil)
				if status != http.StatusOK {
					t.Fatalf("unban status=%d", status)
				}
				status, _ = f.request(t, http.MethodGet, "/api/v1/users/me", pair.AccessToken, nil)
				if status != http.StatusUnauthorized {
					t.Errorf("unban revived stale REST token: status=%d", status)
				}
			}
			current := f.login(t, email, nextPassword)
			status, _ = f.request(t, http.MethodGet, "/api/v1/users/me", current.AccessToken, nil)
			if status != http.StatusOK {
				t.Fatalf("fresh REST token status=%d", status)
			}
			f.connect(t, current.AccessToken)
		})
	}
}

// TestDelayedBanRevocationPreservesFreshSession 验证迟到的封禁回调只关闭旧版本，不误踢解封后的新登录。
// REST 复用真实 Setup；单独装配的 AdminService/Hub 用于精确控制提交与关闭连接之间的竞争。
func TestDelayedBanRevocationPreservesFreshSession(t *testing.T) {
	f := newAuthRevocationFixture(t)
	const plain = "DelayedBanPassword123"
	user, email := newResetUser(t, f.db, plain)
	admin, adminEmail := newResetUser(t, f.db, plain)
	if err := f.db.Model(admin).Update("role", model.RoleAdmin).Error; err != nil {
		t.Fatal(err)
	}
	adminToken := f.login(t, adminEmail, plain).AccessToken
	oldTokens := f.login(t, email, plain)

	logger := zap.NewNop()
	userRepo := repository.NewUserRepository(f.db)
	hub := ws.NewHub(4, logger)
	cfg := authTestConfig()
	socketHandler := ws.NewHandler(hub, nil,
		jwt.NewGenerator(cfg.JWT.Secret, cfg.JWT.AccessTokenTTL, cfg.JWT.RefreshTokenTTL),
		config.WebSocketConfig{
			MaxMessageSize: 65536, PingInterval: time.Minute,
			PongTimeout: time.Minute, WriteTimeout: 3 * time.Second,
		}, false, logger, userRepo)
	socket := httptest.NewServer(http.HandlerFunc(socketHandler.ServeWS))
	t.Cleanup(socket.Close)
	connections := *f
	connections.socket = socket
	oldConn := connections.connect(t, oldTokens.AccessToken)

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	entered, release, finished := make(chan struct{}), make(chan struct{}), make(chan struct{})
	var releaseOnce sync.Once
	unblock := func() { releaseOnce.Do(func() { close(release) }) }
	type banResult struct {
		closed int
		err    error
	}
	result := make(chan banResult, 1)
	svc := service.NewAdminService(repository.NewAdminRepository(f.db),
		repository.NewConversationRepository(f.db), userRepo,
		repository.NewFlaggedUGCRepository(f.db), logger,
		func(userID uuid.UUID, version int) int {
			close(entered)
			select {
			case <-release:
				return hub.DisconnectUserBeforeVersion(userID, version)
			case <-ctx.Done():
				return 0
			}
		})
	// 即使主测试提前失败也释放回调并取消 DB 操作，等待 worker 退出后才清理服务器与测试库。
	t.Cleanup(func() {
		unblock()
		cancel()
		select {
		case <-finished:
		case <-time.After(5 * time.Second):
			t.Error("delayed ban worker did not exit during cleanup")
		}
	})
	go func() {
		defer close(finished)
		closed, err := svc.BanUser(ctx, admin.ID, user.ID)
		result <- banResult{closed, err}
	}()
	select {
	case <-entered:
	case ban := <-result:
		t.Fatalf("ban returned before entering the revocation callback: %v", ban.err)
	case <-ctx.Done():
		t.Fatal("ban did not reach the revocation callback")
	}
	status, _ := f.request(t, http.MethodGet, "/api/v1/users/me", oldTokens.AccessToken, nil)
	if status != http.StatusUnauthorized {
		t.Fatalf("banned REST token status=%d, want 401", status)
	}
	status, _ = f.request(t, http.MethodDelete, "/api/v1/admin/users/"+user.ID.String()+"/ban", adminToken, nil)
	if status != http.StatusOK {
		t.Fatalf("unban status=%d", status)
	}
	freshTokens := f.login(t, email, plain)
	freshConn := connections.connect(t, freshTokens.AccessToken)
	if hub.OnlineCount(user.ID) != 2 {
		t.Fatal("old and fresh connections must coexist before releasing the delayed revocation")
	}

	unblock()
	var ban banResult
	select {
	case ban = <-result:
		if ban.err != nil {
			t.Fatalf("delayed ban failed: %v", ban.err)
		}
	case <-ctx.Done():
		t.Fatal("delayed ban did not complete")
	}
	assertRevokedSocketClosed(t, oldConn)
	_ = freshConn.SetWriteDeadline(time.Now().Add(3 * time.Second))
	_ = freshConn.SetReadDeadline(time.Now().Add(3 * time.Second))
	if err := freshConn.WriteJSON(ws.Envelope{Type: ws.TypePing, Payload: json.RawMessage(`{}`)}); err != nil {
		t.Fatalf("fresh WebSocket ping failed after delayed revocation: %v", err)
	}
	var frame ws.Envelope
	if err := freshConn.ReadJSON(&frame); err != nil || frame.Type != ws.TypePong {
		t.Fatalf("fresh WebSocket did not remain usable after delayed revocation: %v", err)
	}
	if ban.closed != 1 {
		t.Fatalf("closed connections=%d, want only the old connection", ban.closed)
	}
	status, _ = f.request(t, http.MethodGet, "/api/v1/users/me", oldTokens.AccessToken, nil)
	if status != http.StatusUnauthorized {
		t.Errorf("unban revived old REST token: status=%d", status)
	}
	status, _ = f.request(t, http.MethodGet, "/api/v1/users/me", freshTokens.AccessToken, nil)
	if status != http.StatusOK {
		t.Errorf("fresh REST token status=%d, want 200", status)
	}
}
