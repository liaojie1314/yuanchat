package repository

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/yuanchat/server/internal/model"
	"gorm.io/gorm"
)

// FlaggedUGCRepository UGC 敏感词命中记录的数据访问：
// 写入路径打标、管理端队列检索与处置落库。
type FlaggedUGCRepository struct {
	db *gorm.DB
}

// NewFlaggedUGCRepository 创建 UGC 命中记录仓库。
func NewFlaggedUGCRepository(db *gorm.DB) *FlaggedUGCRepository {
	return &FlaggedUGCRepository{db: db}
}

// Create 写入一条命中记录（打标失败由调用方记日志降级，不阻塞业务写入）。
func (r *FlaggedUGCRepository) Create(ctx context.Context, rec *model.FlaggedUGC) error {
	return r.db.WithContext(ctx).Create(rec).Error
}

// Search 分页列出命中记录；ugcType 为空查全部类型。
// status 三态过滤："pending"=待处理、"handled"=已处置、""=全部。
func (r *FlaggedUGCRepository) Search(ctx context.Context, ugcType, status string, offset, limit int) ([]model.FlaggedUGC, int64, error) {
	tx := r.db.WithContext(ctx).Model(&model.FlaggedUGC{})
	if ugcType != "" {
		tx = tx.Where("ugc_type = ?", ugcType)
	}
	switch status {
	case "pending":
		tx = tx.Where("handled_at IS NULL")
	case "handled":
		tx = tx.Where("handled_at IS NOT NULL")
	}
	var total int64
	if err := tx.Count(&total).Error; err != nil {
		return nil, 0, err
	}
	var list []model.FlaggedUGC
	err := tx.Order("created_at DESC").Offset(offset).Limit(limit).Find(&list).Error
	return list, total, err
}

// Find 按 ID 查记录，未命中返回 (nil, nil)。
func (r *FlaggedUGCRepository) Find(ctx context.Context, id uuid.UUID) (*model.FlaggedUGC, error) {
	var rec model.FlaggedUGC
	err := r.db.WithContext(ctx).First(&rec, "id = ?", id).Error
	if err != nil {
		if err == gorm.ErrRecordNotFound {
			return nil, nil
		}
		return nil, err
	}
	return &rec, nil
}

// MarkHandled 置 handled_at（幂等：已处置的记录不再改写）。返回是否命中未处置记录。
func (r *FlaggedUGCRepository) MarkHandled(ctx context.Context, id uuid.UUID, at time.Time) (bool, error) {
	res := r.db.WithContext(ctx).Model(&model.FlaggedUGC{}).
		Where("id = ? AND handled_at IS NULL", id).Update("handled_at", at)
	return res.RowsAffected > 0, res.Error
}

// ResolveStatus 原子关闭个人状态命中记录、按需清空仍匹配的文本并写入审计。
func (r *FlaggedUGCRepository) ResolveStatus(ctx context.Context, rec *model.FlaggedUGC, actorID uuid.UUID, clear bool) error {
	return r.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		// 先锁定并关闭待处理记录。竞争请求等到提交后再检查条件，已处置直接返回。
		ok, err := NewFlaggedUGCRepository(tx).MarkHandled(ctx, rec.ID, time.Now())
		if err != nil || !ok {
			return err
		}

		log := model.AdminActionLog{
			ActorID: actorID, Action: model.AdminActionClearUGCFlag,
			TargetType: model.UGCTypeStatus, TargetID: rec.ID.String(),
		}
		detail := map[string]any{"content": rec.Content, "hit_word": rec.HitWord}
		if clear {
			log.Action = model.AdminActionResetStatus
			applied := false
			if rec.UserID != nil {
				log.TargetType, log.TargetID = "user", rec.UserID.String()
				// 在 UPDATE 中比较当前文本，等待并行资料写入后由数据库重新检查条件。
				res := tx.Model(&model.User{}).
					Where("id = ? AND status_text = ?", *rec.UserID, rec.Content).
					UpdateColumn("status_text", "")
				if res.Error != nil {
					return fmt.Errorf("clear status text: %w", res.Error)
				}
				applied = res.RowsAffected > 0
			}
			detail = map[string]any{"record_id": rec.ID, "applied": applied}
		}
		raw, err := json.Marshal(detail)
		if err != nil {
			return err
		}
		log.Detail = string(raw)
		// 审计失败时回滚记录关闭与文本清除，让管理员可以重试。
		return NewAdminRepository(tx).CreateLog(ctx, &log)
	})
}
