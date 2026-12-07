package service

import (
	"encoding/base64"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/yuanchat/server/internal/repository"
)

const (
	visibleStickerCursor = "visible"
	marketStickerCursor  = "market"
	mineStickerCursor    = "mine"
)

// parseStickerCursor 保留旧时间游标，并限制新游标只能用于产生它的列表。
func parseStickerCursor(scope, token string) (*repository.StickerCursor, error) {
	if token == "" {
		return nil, nil
	}
	if len(token) > 256 {
		return nil, ErrInvalidCursor
	}
	if createdAt, err := time.Parse(time.RFC3339Nano, token); err == nil {
		return &repository.StickerCursor{CreatedAt: createdAt}, nil
	}
	raw, err := base64.RawURLEncoding.DecodeString(token)
	if err != nil {
		return nil, ErrInvalidCursor
	}
	parts := strings.Split(string(raw), "|")
	if len(parts) != 5 || parts[0] != "1" || parts[1] != scope {
		return nil, ErrInvalidCursor
	}
	createdAt, err := time.Parse(time.RFC3339Nano, parts[2])
	if err != nil || createdAt.Nanosecond()%1000 != 0 {
		return nil, ErrInvalidCursor
	}
	id, err := uuid.Parse(parts[3])
	if err != nil || id == uuid.Nil || id.String() != parts[3] {
		return nil, ErrInvalidCursor
	}
	sort, err := strconv.ParseInt(parts[4], 10, 32)
	if err != nil || (scope != visibleStickerCursor && sort != 0) {
		return nil, ErrInvalidCursor
	}
	return &repository.StickerCursor{CreatedAt: createdAt, ID: id, Sort: int(sort)}, nil
}

// nextStickerCursor 沿用当前分页链的格式，避免旧游标翻页时切换排序。
func nextStickerCursor(scope string, previous *repository.StickerCursor, last repository.StickerCursor) string {
	if previous.IsLegacy() {
		return last.CreatedAt.Format(time.RFC3339Nano)
	}
	raw := strings.Join([]string{
		"1", scope, last.CreatedAt.UTC().Format(time.RFC3339Nano), last.ID.String(), strconv.Itoa(last.Sort),
	}, "|")
	return base64.RawURLEncoding.EncodeToString([]byte(raw))
}
