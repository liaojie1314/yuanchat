package repository

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/yuanchat/server/internal/model"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// UserRepository 负责 users 表的数据库读写。
type UserRepository struct {
	db *gorm.DB
}

func NewUserRepository(db *gorm.DB) *UserRepository {
	return &UserRepository{db: db}
}

// Create 插入一条用户记录。
func (r *UserRepository) Create(ctx context.Context, user *model.User) error {
	return r.db.WithContext(ctx).Create(user).Error
}

// FindByID 按 UUID 查用户。
func (r *UserRepository) FindByID(ctx context.Context, id uuid.UUID) (*model.User, error) {
	var user model.User
	err := r.db.WithContext(ctx).First(&user, "id = ?", id).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	return &user, err
}

// FindByIDs 批量查用户资料（黑名单页/群成员列表用）。
// 结果顺序与传入 ids 无关；调用方需按需重排。
func (r *UserRepository) FindByIDs(ctx context.Context, ids []uuid.UUID) ([]model.User, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	var users []model.User
	err := r.db.WithContext(ctx).Where("id IN ?", ids).Find(&users).Error
	return users, err
}

// ProfileAudience 查询资料变更收件人：本人、有效好友与未解散会话的现有成员，按用户去重。
func (r *UserRepository) ProfileAudience(ctx context.Context, userID uuid.UUID) ([]uuid.UUID, error) {
	var ids []uuid.UUID
	err := r.db.WithContext(ctx).Raw(`
		SELECT id FROM users WHERE id = ? AND deleted_at IS NULL
		UNION
		SELECT contact_user_id FROM contacts
		WHERE user_id = ? AND status = ? AND deleted_at IS NULL
		UNION
		SELECT peer.user_id FROM conversation_members mine
		JOIN conversations c ON c.id = mine.conversation_id AND c.deleted_at IS NULL
		JOIN conversation_members peer ON peer.conversation_id = mine.conversation_id
		WHERE mine.user_id = ?`, userID, userID, model.ContactStatusAccepted, userID).
		Scan(&ids).Error
	return ids, err
}

// FindByEmail 按邮箱查用户。
func (r *UserRepository) FindByEmail(ctx context.Context, email string) (*model.User, error) {
	var user model.User
	err := r.db.WithContext(ctx).First(&user, "email = ?", email).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	return &user, err
}

// FindByShortID looks up a user by their short id (元聊号).
func (r *UserRepository) FindByShortID(ctx context.Context, shortID int64) (*model.User, error) {
	var user model.User
	err := r.db.WithContext(ctx).First(&user, "short_id = ?", shortID).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	return &user, err
}

// ExistsByEmail 判断邮箱是否已被注册。
//
// 签名从 ExistsByPhoneOrEmail(phone, email) 收窄而来：手机号已彻底移除，
// 留一个恒传空串的参数位就是留个坑 —— 下一个人会以为它还有用。
func (r *UserRepository) ExistsByEmail(ctx context.Context, email string) (bool, error) {
	var count int64
	err := r.db.WithContext(ctx).Model(&model.User{}).
		Where("email = ?", email).
		Count(&count).Error
	return count > 0, err
}

// Update 只写本次提供的公开资料列，返回当前资料，不回写旧快照中的其他资料或认证字段。
func (r *UserRepository) Update(ctx context.Context, user *model.User, fields []string) error {
	if len(fields) == 0 {
		return errors.New("profile update has no fields")
	}
	for _, field := range fields {
		switch field {
		case "nickname", "avatar_url", "bio", "gender", "status_emoji", "status_text", "status_expires_at":
		default:
			return errors.New("profile update field is not allowed")
		}
	}
	// RETURNING 与更新是同一条 SQL，旧签名请求的响应也保留另一端已提交的新头像。
	res := r.db.WithContext(ctx).Model(user).Where("id = ?", user.ID).
		Clauses(clause.Returning{}).Select(fields).
		Updates(user)
	if res.Error != nil {
		return res.Error
	}
	// 不用 Save 的零行插入兜底：迟到资料请求不得复活已软删除的账号。
	if res.RowsAffected == 0 {
		return gorm.ErrRecordNotFound
	}
	return nil
}

// TokenVersion 只取该用户的 token_version 字段。
//
// REST 与 WS 只需这个整数；未知、软删除或封禁账号均返回 ErrRecordNotFound。
func (r *UserRepository) TokenVersion(ctx context.Context, id uuid.UUID) (int, error) {
	var versions []int
	err := r.db.WithContext(ctx).Model(&model.User{}).
		Where("id = ? AND status = ?", id, model.UserStatusNormal).
		Pluck("token_version", &versions).Error
	if err != nil {
		return 0, err
	}
	if len(versions) == 0 {
		return 0, gorm.ErrRecordNotFound
	}
	return versions[0], nil
}

// UpdatePasswordAndBumpTokenVersion 原子更新密码哈希并令 token_version 自增，
// 使该用户全部既有令牌立即失效。
//
// token_version 交给数据库自增而非「读出来 +1 再写回」：后者在并发改密下会丢掉一次递增，
// 让本该被吊销的令牌继续可用。返回本次实际写入的版本，零行更新按不存在处理。
func (r *UserRepository) UpdatePasswordAndBumpTokenVersion(ctx context.Context, id string, passwordHash string) (int, error) {
	var user model.User
	res := r.db.WithContext(ctx).Model(&user).
		Clauses(clause.Returning{Columns: []clause.Column{{Name: "token_version"}}}).
		Where("id = ?", id).
		Updates(map[string]any{
			"password_hash": passwordHash,
			"token_version": gorm.Expr("token_version + 1"),
			"updated_at":    time.Now(),
		})
	if res.Error != nil {
		return 0, res.Error
	}
	if res.RowsAffected == 0 {
		return 0, gorm.ErrRecordNotFound
	}
	return user.TokenVersion, nil
}

// TouchLastLogin 把用户的 last_login_at 更新为当前时间。
func (r *UserRepository) TouchLastLogin(ctx context.Context, id uuid.UUID) error {
	return r.db.WithContext(ctx).Model(&model.User{}).
		Where("id = ?", id).
		Update("last_login_at", time.Now()).Error
}
