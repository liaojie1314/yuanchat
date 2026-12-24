package handler

import (
	"net/http"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/yuanchat/server/internal/config"
	"go.uber.org/zap"
)

// TestUploadURL_ConfiguredRecordingContainers 使用实际随镜像分发的配置校验录音容器。
// 对象存储未注入时，合法类型到达503签名边界；非法或未规范参数仍应在此前返回4001。
func TestUploadURL_ConfiguredRecordingContainers(t *testing.T) {
	t.Setenv("YUANCHAT_UPLOAD_ALLOWED_TYPES", "")
	cfg, err := config.Load("../../config/config.yaml")
	if err != nil {
		t.Fatalf("load shipped upload config: %v", err)
	}
	h := NewFileHandler(nil, cfg.Upload, zap.NewNop())
	r := gin.New()
	r.Use(func(c *gin.Context) { c.Set("user_id", testUserID) })
	r.POST("/files/upload-url", h.UploadURL)
	for _, tc := range []struct {
		filename, contentType string
		status, code          int
	}{
		{"voice.webm", "audio/webm", http.StatusServiceUnavailable, http.StatusServiceUnavailable},
		{"voice.m4a", "audio/mp4", http.StatusServiceUnavailable, http.StatusServiceUnavailable},
		{"voice.ogg", "audio/ogg", http.StatusServiceUnavailable, http.StatusServiceUnavailable},
		{"voice.flac", "audio/flac", http.StatusBadRequest, 4001},
		{"voice.webm", "audio/webm;codecs=opus", http.StatusBadRequest, 4001},
		{"voice.webm", "", http.StatusBadRequest, 4001},
	} {
		t.Run(tc.contentType, func(t *testing.T) {
			w, resp := doJSON(t, r, http.MethodPost, "/files/upload-url", gin.H{
				"filename": tc.filename, "content_type": tc.contentType, "size": 8,
			})
			if w.Code != tc.status || resp.Code != tc.code {
				t.Fatalf("status=%d code=%d, want status=%d code=%d", w.Code, resp.Code, tc.status, tc.code)
			}
		})
	}
}
