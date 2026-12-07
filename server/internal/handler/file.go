package handler

import (
	"context"
	"net/http"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"github.com/yuanchat/server/internal/config"
	"github.com/yuanchat/server/internal/middleware"
	"github.com/yuanchat/server/internal/storage"
	"go.uber.org/zap"
)

const (
	// uploadURLTTL 预签名上传 URL 有效期：15 分钟，够客户端完成一次直传。
	uploadURLTTL = 15 * time.Minute
	// downloadURLTTL 预签名下载 URL 有效期。
	//
	// 从 24h 收到 2h：已签发的 URL 无法追回，撤回/退群只能阻止
	// **后续**签名，因此 TTL 就是撤销的最坏延迟。2h 仍远大于一次浏览会话，
	// 且客户端对同一 key 有进程内缓存（提前 5 分钟过期重取），不会带来额外签名风暴。
	downloadURLTTL = 2 * time.Hour
)

// avatarsPrefix / stickerCoversPrefix 桶级匿名公共读前缀：这些前缀不做对象级授权
// （签与不签都能取，校验只会制造"看起来安全"的假象）。
// sticker-covers 是表情包封面专用通道：封面在商城列表页高频重复渲染，
// 公共读避免逐包签发预签名 URL；贴纸本体仍走 images/（私有 + 预签名下载）。
const (
	avatarsPrefix       = "avatars/"
	stickerCoversPrefix = "sticker-covers/"
)

// isPublicReadPrefix 对象键是否落在桶级匿名公共读前缀内。
func isPublicReadPrefix(key string) bool {
	return strings.HasPrefix(key, avatarsPrefix) || strings.HasPrefix(key, stickerCoversPrefix)
}

// ObjectACL 判定某用户能否读取某对象，由 repository.ObjectACLRepository 实现。
//
// 抽成接口以便 handler 测试注入桩，同时避免 handler 直接依赖 gorm。
type ObjectACL interface {
	CanRead(ctx context.Context, userID uuid.UUID, objectKey string) (bool, error)
}

// objectKeyPattern 约束合法对象键。新图片对象的随机 UUID 后附上传账号 UUID。
// download-url 用它拦截任意 key 探测：仅允许受控前缀 + 年月分区 + 标识 + 小写扩展名。
// 必须与 buildObjectKey 生成的键自洽（上传签发的 key 必然能通过下载校验）。
var objectKeyPattern = regexp.MustCompile(`^(images|avatars|files|sticker-covers)/[0-9]{4}/[0-9]{2}/[0-9a-f-]+\.[a-z0-9]+$`)

// FileHandler 文件直传端点：签发预签名上传/下载 URL，服务端不中转文件字节。
// st 可能为 nil（MinIO 不可达时），相关端点据此降级为 503。
type FileHandler struct {
	st     *storage.Storage
	cfg    config.UploadConfig
	acl    ObjectACL
	logger *zap.Logger
}

// NewFileHandler 构造文件端点处理器。cfg 提供白名单与大小上限，st 为 nil 时端点返回 503。
//
// 构造后须调用 SetObjectACL 注入授权判定：未注入时 download-url 对私有对象**一律拒绝**
// （fail closed）。这里刻意不做"未注入即放行"的兼容——那等于让一次漏接线静默地
// 把整个对象授权关掉，正是本仓审计反复遇到的失败形态。
func NewFileHandler(st *storage.Storage, cfg config.UploadConfig, logger *zap.Logger) *FileHandler {
	return &FileHandler{st: st, cfg: cfg, logger: logger}
}

// SetObjectACL 注入对象级授权判定（见 ObjectACL）。
func (h *FileHandler) SetObjectACL(acl ObjectACL) {
	h.acl = acl
}

// uploadURLRequest 上传签名请求体。
// content_type 不设 binding 必填：留空时由白名单校验统一回 4001，语义更准。
type uploadURLRequest struct {
	Filename    string `json:"filename" binding:"required"`
	ContentType string `json:"content_type"`
	Size        int64  `json:"size"`
}

// UploadURL 校验文件类型/大小后签发预签名上传 URL，客户端凭此 PUT 直传对象存储。
//
//	@Summary		签发预签名上传 URL
//	@Tags			files
//	@Security		BearerAuth
//	@Param			category	query	string	false	"目标类别，显式指定 avatars 走公共读；默认按 content_type 推断"
//	@Success		200	{object}	Response
//	@Failure		400	{object}	Response	"4001 文件类型不支持 / 4002 文件过大"
//	@Failure		503	{object}	Response	"对象存储不可用"
//	@Router			/api/v1/files/upload-url [post]
func (h *FileHandler) UploadURL(c *gin.Context) {
	var req uploadURLRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		BadRequest(c, err.Error())
		return
	}

	// 1. 类型白名单：非白名单（含空串）→ 4001。
	if !slices.Contains(h.cfg.AllowedTypes, req.ContentType) {
		Error(c, http.StatusBadRequest, 4001, "unsupported file type")
		return
	}
	// 2. 大小上限：超过 max_file_size → 4002。
	if req.Size > h.cfg.MaxFileSize {
		Error(c, http.StatusBadRequest, 4002, "file too large")
		return
	}

	category := resolveCategory(req.ContentType, c.Query("category"))
	userID, ok := middleware.GetUserID(c)
	if !ok {
		Unauthorized(c, "unauthorized")
		return
	}
	objectKey := buildObjectKey(category, req.Filename, userID)
	// 3. 键自洽校验：文件名扩展名脏（含空格/缺失/非小写字母数字）会生成 download-url 拒收的键，
	//    导致对象上传后永久取不回。此处提前拦成 4001，与类型白名单同族，保证上传签发的键必可下载。
	//    属客户端输入错误，故置于存储可用性检查之前，与 4002 一同归为请求校验。
	if !objectKeyPattern.MatchString(objectKey) {
		Error(c, http.StatusBadRequest, 4001, "invalid file extension")
		return
	}
	// 4. 存储不可达 → 降级 503。
	if h.st == nil {
		Error(c, http.StatusServiceUnavailable, 503, "object storage unavailable")
		return
	}

	uploadURL, err := h.st.PresignPut(c.Request.Context(), objectKey, req.ContentType, uploadURLTTL)
	if err != nil {
		h.logger.Error("presign put failed", zap.String("object_key", objectKey), zap.Error(err))
		InternalError(c, "failed to sign upload url")
		return
	}

	data := gin.H{
		"upload_url": uploadURL,
		"object_key": objectKey,
		"expires_in": int(uploadURLTTL.Seconds()),
	}
	// 公共读类别（头像/封面）直接返回 PublicURL，前端无需再签下载。
	if category == "avatars" || category == "sticker-covers" {
		data["public_url"] = h.st.PublicURL(objectKey)
	}
	Success(c, data)
}

// DownloadURL 校验对象键与**读取权限**后签发预签名下载 URL，用于私有对象（图片消息等）的受控读取。
//
// 授权模型：`avatars/` 与 `sticker-covers/` 前缀是桶级公共读，直接放行；其余前缀须经
// ObjectACL 判定——key 必须出现在请求者可见的某条未撤回消息里，或属于请求者的收藏贴纸
// / 某个表情包。此前本端点只校验 key 格式，任何登录用户都能为任意合法格式的 key
// 换到预签名 GET（机密性全靠 key 不可猜，且撤回对已泄漏的 key 无约束力）。
//
//	@Summary		签发预签名下载 URL
//	@Tags			files
//	@Security		BearerAuth
//	@Param			key		query	string	true	"对象键，须匹配 {category}/{yyyy}/{mm}/{uuid}.{ext}"
//	@Param			name	query	string	false	"原始文件名；给出则强制按附件下载并用它命名"
//	@Success		200	{object}	Response
//	@Failure		400	{object}	Response	"对象键格式非法"
//	@Failure		403	{object}	Response	"无权读取该对象"
//	@Failure		503	{object}	Response	"对象存储不可用"
//	@Router			/api/v1/files/download-url [get]
func (h *FileHandler) DownloadURL(c *gin.Context) {
	key := c.Query("key")
	// 先做正则校验，拦截任意 key 探测（越权拉取未授权对象）。
	if !objectKeyPattern.MatchString(key) {
		BadRequest(c, "invalid object key")
		return
	}
	if h.st == nil {
		Error(c, http.StatusServiceUnavailable, 503, "object storage unavailable")
		return
	}

	// 公共读前缀签名与否都能取，故跳过授权判定；其余对象逐个校验归属。
	if !isPublicReadPrefix(key) {
		userID, ok := middleware.GetUserID(c)
		if !ok {
			Unauthorized(c, "unauthorized")
			return
		}
		if h.acl == nil {
			// 漏接线：宁可整条链路可见地失败，也不静默放行（fail closed）
			h.logger.Error("object ACL not configured; refusing to presign private object",
				zap.String("object_key", key))
			InternalError(c, "object authorization unavailable")
			return
		}
		allowed, err := h.acl.CanRead(c.Request.Context(), userID, key)
		if err != nil {
			h.logger.Error("object acl check failed", zap.String("object_key", key), zap.Error(err))
			InternalError(c, "failed to check object access")
			return
		}
		if !allowed {
			// 与"对象不存在"共用同一响应：不泄漏某个 key 是否存在
			Error(c, http.StatusForbidden, http.StatusForbidden, "object not accessible")
			return
		}
	}

	// name 必须保持可选：图片/视频/语音都用同一个端点取 URL 去**内联**播放或渲染，
	// 一律加附件头会让 <img src> 变成下载。只有「点下载按钮」那条路径传 name。
	downloadURL, err := h.presignDownload(c, key, truncateRunes(c.Query("name"), maxAttachmentNameRunes))
	if err != nil {
		h.logger.Error("presign get failed", zap.String("object_key", key), zap.Error(err))
		InternalError(c, "failed to sign download url")
		return
	}

	Success(c, gin.H{
		"url":        downloadURL,
		"expires_in": int(downloadURLTTL.Seconds()),
	})
}

// maxAttachmentNameRunes 附件名长度上限。
// 文件名进的是 HTTP 响应头，不设上限等于让客户端决定头部大小（MinIO 侧也有限制）。
const maxAttachmentNameRunes = 200

// presignDownload 按 name 是否为空选择内联或附件下载。
func (h *FileHandler) presignDownload(c *gin.Context, key, name string) (string, error) {
	if name == "" {
		return h.st.PresignGet(c.Request.Context(), key, downloadURLTTL)
	}
	return h.st.PresignGetAttachment(c.Request.Context(), key, name, downloadURLTTL)
}

// truncateRunes 按 rune 截断，避免把多字节字符切成半个。
func truncateRunes(s string, limit int) string {
	if r := []rune(s); len(r) > limit {
		return string(r[:limit])
	}
	return s
}

// resolveCategory 决定对象存储的一级前缀（类别）。
// 显式 query 优先：命中白名单直接采用，非法值回落 files；
// 无 query 时按 content_type 推断（image/* → images，其余 → files）。
// avatars 与 sticker-covers 不参与推断，须由前端显式指定——前者走匿名公共读，
// 后者是封面专用公共读通道；若靠 content-type 推断，普通图片消息会被误判进公共读。
func resolveCategory(contentType, query string) string {
	if query != "" {
		switch query {
		case "images", "avatars", "files", "sticker-covers":
			return query
		default:
			return "files"
		}
	}
	if strings.HasPrefix(contentType, "image/") {
		return "images"
	}
	// video/* 显式归 files：视频不进 images/ 前缀——那个前缀装的是可直接当图片渲染的对象
	// （含视频自己的 JPEG 封面 thumb_key），把主视频混进去会让"取封面"与"取原片"
	// 无法按前缀区分。下载侧同样走私有 + 预签名（与 file/voice 同口径）。
	// 默认分支本就回落 files，此处显式声明是为了防未来重构顺手把 video 并进 images。
	if strings.HasPrefix(contentType, "video/") {
		return "files"
	}
	return "files"
}

// buildObjectKey 按年月分区，使用随机 UUID 隐藏原始文件名。图片额外绑定上传账号。
func buildObjectKey(category, filename string, userID uuid.UUID) string {
	ext := strings.ToLower(filepath.Ext(filename))
	name := uuid.NewString()
	if category == "images" {
		name = storage.NewImageUploadID(userID)
	}
	return category + "/" + time.Now().Format("2006/01") + "/" + name + ext
}
