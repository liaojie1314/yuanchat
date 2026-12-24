package repository

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/yuanchat/server/internal/model"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
)

var (
	// ErrDraftAccess 表示当前用户没有可用的会话成员身份。
	ErrDraftAccess = errors.New("draft not found")
	// ErrDraftConflict 表示草稿版本或成员代次已更新。
	ErrDraftConflict = errors.New("draft revision conflict")
	// ErrDraftLocalOnly 表示该会话只允许本地草稿。
	ErrDraftLocalOnly = errors.New("draft is local only")
)

// ConversationDraft 是只向本人返回的草稿快照。
type ConversationDraft struct {
	MemberID     uuid.UUID  `json:"member_id"`
	Revision     int64      `json:"revision"`
	Text         string     `json:"text"`
	CloudAllowed bool       `json:"cloud_allowed"`
	MutationID   *uuid.UUID `json:"mutation_id,omitempty"`
}

// DraftInvalidation 标记加密身份生效后失效的各用户草稿版本。
type DraftInvalidation struct {
	UserID         uuid.UUID
	ConversationID uuid.UUID
	MemberID       uuid.UUID
	Revision       int64
}

// 私密正文不能随 GORM 调试 SQL 或数据库错误进入日志。
func privateDraftDB(db *gorm.DB, ctx context.Context) *gorm.DB {
	return db.WithContext(ctx).Session(&gorm.Session{Logger: logger.Default.LogMode(logger.Silent)})
}

func readDraft(db *gorm.DB, convID, userID uuid.UUID) (ConversationDraft, error) {
	var row ConversationDraft
	err := db.Raw(`
		SELECT m.id AS member_id, m.draft_revision AS revision,
			CASE WHEN gate.allowed THEN m.draft_text ELSE '' END AS text,
			CASE WHEN gate.allowed THEN m.draft_mutation_id ELSE NULL END AS mutation_id,
			gate.allowed AS cloud_allowed
		FROM conversation_members m
		JOIN conversations c ON c.id = m.conversation_id
		CROSS JOIN LATERAL (
			SELECT c.type = ? OR (
				c.type = ? AND
				(SELECT COUNT(*) FROM conversation_members WHERE conversation_id = c.id) = 2 AND
				NOT EXISTS (
					SELECT 1 FROM conversation_members peer
					JOIN e2ee_identities e ON e.user_id = peer.user_id
					WHERE peer.conversation_id = c.id
				)
			) AS allowed
		) gate
		WHERE m.user_id = ? AND c.id = ? AND c.deleted_at IS NULL
	`, model.ConversationTypeGroup, model.ConversationTypePrivate, userID, convID).Scan(&row).Error
	if err == nil && row.MemberID == uuid.Nil {
		err = ErrDraftAccess
	}
	return row, err
}

// ReadDraft 只返回认证用户当前成员代次的草稿。
func (r *ConversationRepository) ReadDraft(ctx context.Context, convID, userID uuid.UUID) (ConversationDraft, error) {
	return readDraft(privateDraftDB(r.db, ctx), convID, userID)
}

// SaveDraft 比较成员代次和版本后写入草稿，清空时也推进版本。
func (r *ConversationRepository) SaveDraft(ctx context.Context, convID, userID, memberID uuid.UUID, expected int64, text string, mutationID *uuid.UUID) (ConversationDraft, error) {
	var saved ConversationDraft
	err := privateDraftDB(r.db, ctx).Transaction(func(tx *gorm.DB) error {
		// 单聊写入与身份注册用同一用户行锁，后取得锁的一方必须重读资格。
		var lockedUsers []uuid.UUID
		if err := tx.Raw(`
			SELECT u.id FROM users u
			JOIN conversation_members peer ON peer.user_id = u.id
			JOIN conversations c ON c.id = peer.conversation_id
			WHERE c.id = ? AND c.type = ? AND c.deleted_at IS NULL
				AND EXISTS (
					SELECT 1 FROM conversation_members author
					WHERE author.conversation_id = c.id AND author.user_id = ?
				)
			ORDER BY u.id FOR UPDATE OF u
		`, convID, model.ConversationTypePrivate, userID).Scan(&lockedUsers).Error; err != nil {
			return err
		}
		current, err := readDraft(tx, convID, userID)
		if err != nil {
			return err
		}
		if !current.CloudAllowed {
			return ErrDraftLocalOnly
		}
		if current.MemberID != memberID || current.Revision != expected {
			return ErrDraftConflict
		}
		result := tx.Raw(`
			UPDATE conversation_members m
			SET draft_text = ?, draft_revision = draft_revision + 1, draft_mutation_id = ?
			WHERE m.id = ? AND m.draft_revision = ?
				AND EXISTS (SELECT 1 FROM conversations c WHERE c.id = m.conversation_id AND c.deleted_at IS NULL)
			RETURNING m.id AS member_id, draft_revision AS revision, draft_text AS text,
				true AS cloud_allowed, draft_mutation_id AS mutation_id
		`, text, mutationID, memberID, expected).Scan(&saved)
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected == 0 {
			return ErrDraftConflict
		}
		return nil
	})
	return saved, err
}

func revokeDirectDrafts(tx *gorm.DB, userID uuid.UUID) ([]DraftInvalidation, error) {
	var revoked []DraftInvalidation
	// 两个独立身份注册可能涉及同一单聊，固定成员行加锁顺序。
	err := tx.Raw(`
		WITH affected AS (
			SELECT m.id FROM conversation_members m
			JOIN conversations c ON c.id = m.conversation_id
			WHERE c.type = ? AND EXISTS (
				SELECT 1 FROM conversation_members owner
				WHERE owner.conversation_id = c.id AND owner.user_id = ?
			)
			ORDER BY m.id FOR UPDATE OF m
		)
		UPDATE conversation_members m
		SET draft_text = '', draft_revision = m.draft_revision + 1, draft_mutation_id = NULL
		FROM affected WHERE m.id = affected.id
		RETURNING m.user_id, m.conversation_id, m.id AS member_id, m.draft_revision AS revision
	`, model.ConversationTypePrivate, userID).Scan(&revoked).Error
	return revoked, err
}
