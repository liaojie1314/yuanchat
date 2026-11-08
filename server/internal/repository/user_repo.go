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

// Update 只更新已有账号的资料，不能用旧快照覆盖密码、令牌版本、身份或权限。
func (r *UserRepository) Update(ctx context.Context, user *model.User) error {
	res := r.db.WithContext(ctx).Model(&model.User{}).Where("id = ?", user.ID).
		Select("nickname", "avatar_url", "bio", "gender", "status_emoji", "status_text", "status_expires_at").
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
