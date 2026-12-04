package router

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"
	"github.com/yuanchat/server/internal/config"
	"github.com/yuanchat/server/internal/model"
	"github.com/yuanchat/server/internal/pkg/jwt"
	"github.com/yuanchat/server/internal/storage"
	"go.uber.org/zap"
)

// TestAdminMessageMedia 通过真实路由、测试库及隔离对象桶验证媒体授权和响应字节。
func TestAdminMessageMedia(t *testing.T) {
	const endpoint = "localhost:9002"
	httpClient := &http.Client{Timeout: 3 * time.Second}
	probe, err := httpClient.Get("http://" + endpoint + "/minio/health/live")
	if err != nil {
		t.Skipf("dev minio unavailable: %v", err)
	}
	probe.Body.Close()
	if probe.StatusCode != http.StatusOK {
		t.Fatalf("dev minio health status = %d", probe.StatusCode)
	}

	db := authTestDB(t)
	ctx := context.Background()
	user, _ := newResetUser(t, db, "MediaRouterPassword12")
	admin, _ := newResetUser(t, db, "MediaRouterPassword12")
	if err := db.Model(admin).Update("role", model.RoleAdmin).Error; err != nil {
		t.Fatal(err)
	}
	conv := model.Conversation{ID: uuid.New(), Type: model.ConversationTypePrivate}
	if err := db.Create(&conv).Error; err != nil {
		t.Fatal(err)
	}

	minioConfig := config.MinIOConfig{
		Endpoint:  endpoint,
		AccessKey: "yuanchat_minio",
		SecretKey: "yuanchat_minio_dev",
		Bucket:    "yuanchat-admin-" + uuid.NewString(),
	}
	st, err := storage.New(minioConfig)
	if err != nil {
		t.Fatal(err)
	}
	client, err := minio.New(endpoint, &minio.Options{
		Creds: credentials.NewStaticV4(minioConfig.AccessKey, minioConfig.SecretKey, ""),
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := client.RemoveBucket(ctx, minioConfig.Bucket); err != nil {
			t.Errorf("remove test bucket: %v", err)
		}
	})
	const videoKey = "files/fixture.webm"
	const thumbKey = "images/fixture.jpg"
	for _, key := range []string{videoKey, thumbKey} {
		_, err := client.PutObject(ctx, minioConfig.Bucket, key, strings.NewReader(key), int64(len(key)), minio.PutObjectOptions{})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			if err := st.RemoveObject(ctx, key); err != nil {
				t.Errorf("remove fixture %s: %v", key, err)
			}
		})
	}

	video := model.Message{
		ConversationID: conv.ID, SenderID: user.ID, Seq: 1, MessageType: model.MessageTypeVideo,
		Content: fmt.Sprintf(`{"key":%q,"thumb_key":%q,"duration":1,"width":16,"height":16}`, videoKey, thumbKey),
	}
	file := model.Message{
		ConversationID: conv.ID, SenderID: user.ID, Seq: 2, MessageType: model.MessageTypeFile,
		Content: fmt.Sprintf(`{"key":%q,"name":"test.webm"}`, videoKey),
	}
	for _, msg := range []*model.Message{&video, &file} {
		if err := db.Create(msg).Error; err != nil {
			t.Fatal(err)
		}
	}
	cfg := authTestConfig()
	r, _ := Setup(db, nil, st, cfg, zap.NewNop(), &recordingSender{})
	env := smokeEnv{r: r}
	gen := jwt.NewGenerator(cfg.JWT.Secret, cfg.JWT.AccessTokenTTL, cfg.JWT.RefreshTokenTTL)
	token := func(u *model.User) string {
		pair, err := gen.GeneratePair(u.ID, "web", u.TokenVersion)
		if err != nil {
			t.Fatal(err)
		}
		return pair.AccessToken
	}
	adminToken := token(admin)
	endpointOf := func(id uuid.UUID) string { return "/api/v1/admin/messages/" + id.String() + "/media" }

	target := endpointOf(video.ID)
	if w := env.do(http.MethodGet, target, "", "", nil); w.Code != http.StatusUnauthorized {
		t.Fatalf("anonymous status = %d, want 401", w.Code)
	}
	if w := env.do(http.MethodGet, target, "", token(user), nil); w.Code != http.StatusForbidden {
		t.Fatalf("ordinary user status = %d, want 403", w.Code)
	}
	response := env.do(http.MethodGet, target, "", adminToken, nil)
	if response.Code != http.StatusOK || response.Header().Get("Cache-Control") != "private, no-store" {
		t.Fatalf("admin response = %d, cache control %q", response.Code, response.Header().Get("Cache-Control"))
	}
	readObject := func(signed any, expected string, attachment bool) {
		location, ok := signed.(string)
		if !ok || location == "" {
			t.Fatalf("signed URL missing for %s", expected)
		}
		res, err := httpClient.Get(location)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		value, err := io.ReadAll(res.Body)
		if res.StatusCode != http.StatusOK || err != nil || !bytes.Equal(value, []byte(expected)) {
			t.Fatalf("object %s status/size/error = %d/%d/%v", expected, res.StatusCode, len(value), err)
		}
		if attachment && !strings.HasPrefix(res.Header.Get("Content-Disposition"), "attachment;") {
			t.Fatalf("file disposition = %q", res.Header.Get("Content-Disposition"))
		}
	}
	data := decode(t, response).Data
	readObject(data["url"], videoKey, false)
	readObject(data["thumb_url"], thumbKey, false)
	fileResponse := env.do(http.MethodGet, endpointOf(file.ID), "", adminToken, nil)
	readObject(decode(t, fileResponse).Data["url"], videoKey, true)

	// 老数据中即使撤回状态未清空引用，也不得继续签发。
	if err := db.Model(&video).Update("status", model.MessageStatusRevoked).Error; err != nil {
		t.Fatal(err)
	}
	if w := env.do(http.MethodGet, target, "", adminToken, nil); w.Code != http.StatusNotFound {
		t.Fatalf("revoked video status = %d, want 404", w.Code)
	}
	if err := db.Delete(&file).Error; err != nil {
		t.Fatal(err)
	}
	if w := env.do(http.MethodGet, endpointOf(file.ID), "", adminToken, nil); w.Code != http.StatusNotFound {
		t.Fatalf("deleted file status = %d, want 404", w.Code)
	}
}
