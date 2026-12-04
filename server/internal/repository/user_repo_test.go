package repository

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/yuanchat/server/internal/model"
	"gorm.io/gorm"
)

// TestUserRepo_ExistsByEmail 钉住注册查重的唯一入口。
//
// 签名从 ExistsByPhoneOrEmail(phone, email) 收窄而来：手机号已彻底移除，
// 留一个恒传空串的参数位就是留个坑 —— 下一个人会以为它还有用。
func TestUserRepo_ExistsByEmail(t *testing.T) {
	db := testDB(t)
	repo := NewUserRepository(db)
	ctx := context.Background()

	email := fmt.Sprintf("exists-%d@test.local", time.Now().UnixNano())
	user := &model.User{
		ID:           uuid.New(),
		Email:        &email,
		PasswordHash: "x",
		ShortID:      time.Now().UnixNano() % 1_000_000_000,
		Nickname:     "exists",
		Status:       model.UserStatusNormal,
	}
	if err := db.Create(user).Error; err != nil {
		t.Fatalf("create test user: %v", err)
	}
	t.Cleanup(func() { db.Unscoped().Delete(user) })

	got, err := repo.ExistsByEmail(ctx, email)
	if err != nil {
		t.Fatalf("ExistsByEmail: %v", err)
	}
	if !got {
		t.Fatal("已注册邮箱应判为已存在")
	}

	got, err = repo.ExistsByEmail(ctx, "nobody-"+email)
	if err != nil {
		t.Fatalf("ExistsByEmail: %v", err)
	}
	if got {
		t.Fatal("未注册邮箱不应判为已存在")
	}
}

// TestTokenVersionRejectsDisabledUser 阻止封禁账号用未过期的令牌恢复 REST/WS 能力。
func TestTokenVersionRejectsDisabledUser(t *testing.T) {
	db := testDB(t)
	user := newTestUser(t, db, "version-disabled")
	if err := db.Model(user).Update("status", model.UserStatusDisabled).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := NewUserRepository(db).TokenVersion(context.Background(), user.ID); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("封禁用户的版本查询应拒绝，err=%v", err)
	}
}

// TestPasswordVersionUpdateReturnsStoredVersion 零行更新不能伪报改密成功。
func TestPasswordVersionUpdateReturnsStoredVersion(t *testing.T) {
	db := testDB(t)
	repo := NewUserRepository(db)
	user := newTestUser(t, db, "version-update")
	if err := db.Model(user).Update("token_version", 7).Error; err != nil {
		t.Fatal(err)
	}
	version, err := repo.UpdatePasswordAndBumpTokenVersion(context.Background(), user.ID.String(), "new-hash")
	if err != nil || version != 8 {
		t.Fatalf("version=%d err=%v", version, err)
	}
	var stored model.User
	if err := db.First(&stored, "id = ?", user.ID).Error; err != nil {
		t.Fatal(err)
	}
	if stored.TokenVersion != 8 || stored.PasswordHash != "new-hash" {
		t.Fatal("密码与版本未同时写入")
	}
	if _, err := repo.UpdatePasswordAndBumpTokenVersion(context.Background(), uuid.NewString(), "unused"); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("不存在用户应拒绝改密，err=%v", err)
	}
}

// TestProfileUpdatePreservesAuthenticationState 防止迟到资料写入撤销已经生效的改密或封禁。
func TestProfileUpdatePreservesAuthenticationState(t *testing.T) {
	db := testDB(t)
	repo := NewUserRepository(db)
	user := newTestUser(t, db, "stale-profile")
	if err := db.Model(&model.User{}).Where("id = ?", user.ID).Updates(map[string]any{
		"token_version": 8, "password_hash": "changed-hash", "status": model.UserStatusDisabled, "role": model.RoleAdmin,
	}).Error; err != nil {
		t.Fatal(err)
	}
	user.Nickname = "updated nickname"
	if err := repo.Update(context.Background(), user, []string{"nickname"}); err != nil {
		t.Fatal(err)
	}
	var stored model.User
	if err := db.First(&stored, "id = ?", user.ID).Error; err != nil {
		t.Fatal(err)
	}
	if stored.TokenVersion != 8 || stored.PasswordHash != "changed-hash" || stored.Status != model.UserStatusDisabled || stored.Role != model.RoleAdmin {
		t.Fatal("资料保存覆盖了已提交的认证状态")
	}
	if stored.Nickname != user.Nickname {
		t.Fatal("资料字段没有保存")
	}
	if err := db.Delete(&stored).Error; err != nil {
		t.Fatal(err)
	}
	if err := repo.Update(context.Background(), user, []string{"nickname"}); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("已删除账号不能被资料写入复活: %v", err)
	}
}

// TestProfileUpdateRejectsPrivateFields 无数据库也验证资料写入白名单，不能选择凭据或空列集。
func TestProfileUpdateRejectsPrivateFields(t *testing.T) {
	repo := NewUserRepository(nil)
	for _, fields := range [][]string{nil, {"password_hash"}, {"nickname", "token_version"}, {"role"}} {
		if err := repo.Update(context.Background(), &model.User{}, fields); err == nil {
			t.Fatalf("资料列应被拒绝：%v", fields)
		}
	}
}
