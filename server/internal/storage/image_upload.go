package storage

import (
	"path"
	"strings"

	"github.com/google/uuid"
)

// NewImageUploadID 生成只可由服务端签发、携带上传账号的图片对象名。
func NewImageUploadID(ownerID uuid.UUID) string {
	return uuid.NewString() + "-" + ownerID.String()
}

// OwnsImageUpload 判断图片键是否由指定账号取得上传授权。历史对象键没有归属后缀。
func OwnsImageUpload(ownerID uuid.UUID, key string) bool {
	if ownerID == uuid.Nil || !strings.HasPrefix(key, "images/") {
		return false
	}
	name := path.Base(key)
	randomID, ok := strings.CutSuffix(strings.TrimSuffix(name, path.Ext(name)), "-"+ownerID.String())
	if !ok || len(randomID) != 36 {
		return false
	}
	_, err := uuid.Parse(randomID)
	return err == nil
}
