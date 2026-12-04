package service

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/yuanchat/server/internal/model"
	"github.com/yuanchat/server/internal/repository"
	"go.uber.org/zap"
	"gorm.io/gorm"
)

// TestUpdateProfileKeepsConcurrentAvatar 迟到的签名保存不能回写旧头像，返回资料也采用数据库当前值。
func TestUpdateProfileKeepsConcurrentAvatar(t *testing.T) {
	db := testDB(t)
	self := newTestUser(t, db, "并行资料本人")
	oldAvatar := "https://example.com/old.png"
	if err := db.Model(self).Update("avatar_url", oldAvatar).Error; err != nil {
		t.Fatal(err)
	}
	svc := NewUserService(repository.NewUserRepository(db), nil, nil, nil, zap.NewNop())
	type snapshotKey struct{}
	read := make(chan struct{})
	resume := make(chan struct{}, 1)
	paused := false
	callback := "test:pause-profile-snapshot"
	if err := db.Callback().Query().After("gorm:query").Register(callback, func(query *gorm.DB) {
		if query.Statement.Context.Value(snapshotKey{}) == true && !paused {
			paused = true
			close(read)
			<-resume
		}
	}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Callback().Query().Remove(callback) })
	defer func() {
		select {
		case resume <- struct{}{}:
		default:
		}
	}()
	type saveResult struct {
		user *model.User
		err  error
	}
	result := make(chan saveResult, 1)
	bio := "新的签名"
	go func() {
		user, err := svc.UpdateProfile(context.WithValue(context.Background(), snapshotKey{}, true), self.ID, ProfilePatch{Bio: &bio})
		result <- saveResult{user: user, err: err}
	}()
	select {
	case <-read:
	case <-time.After(5 * time.Second):
		t.Fatal("资料读取未到达确定的并发窗口")
	}
	newAvatar := "https://example.com/new.png"
	if _, err := svc.UpdateProfile(context.Background(), self.ID, ProfilePatch{AvatarURL: &newAvatar}); err != nil {
		t.Fatal(err)
	}
	resume <- struct{}{}
	var saved saveResult
	select {
	case saved = <-result:
	case <-time.After(5 * time.Second):
		t.Fatal("并行资料保存未完成")
	}
	if saved.err != nil {
		t.Fatal(saved.err)
	}
	stored, err := svc.Profile(context.Background(), self.ID)
	if err != nil {
		t.Fatal(err)
	}
	for _, user := range []*model.User{stored, saved.user} {
		if user.AvatarURL == nil || *user.AvatarURL != newAvatar || user.Bio == nil || *user.Bio != bio {
			t.Fatalf("签名保存回退并行头像：avatar=%v bio=%v", user.AvatarURL, user.Bio)
		}
	}
}

// TestUpdateProfileNotifiesAssociatedUsers 资料落库后通知本人、好友及共同会话成员，清空头像也通知。
func TestUpdateProfileNotifiesAssociatedUsers(t *testing.T) {
	db := testDB(t)
	self := newTestUser(t, db, "资料本人")
	friend := newTestUser(t, db, "资料好友")
	member := newTestUser(t, db, "共同会话成员")
	removed := newTestUser(t, db, "已删好友")
	stranger := newTestUser(t, db, "无关用户")
	for _, u := range []*model.User{friend, removed} {
		row := model.Contact{UserID: self.ID, ContactUserID: u.ID, Status: model.ContactStatusAccepted}
		if err := db.Create(&row).Error; err != nil {
			t.Fatal(err)
		}
		if u.ID == removed.ID {
			if err := db.Delete(&row).Error; err != nil {
				t.Fatal(err)
			}
		}
	}
	newSendConv(t, db, self, friend, member)
	dissolved := newSendConv(t, db, self, stranger)
	if err := db.Delete(&model.Conversation{}, "id = ?", dissolved).Error; err != nil {
		t.Fatal(err)
	}
	svc := NewUserService(repository.NewUserRepository(db), nil, nil, nil, zap.NewNop())
	calls := 0
	svc.SetProfileNotifier(func(ids []uuid.UUID, updated *model.User) {
		calls++
		got := make(map[uuid.UUID]bool)
		for _, id := range ids {
			if got[id] {
				t.Fatalf("重复收件人 %s", id)
			}
			got[id] = true
		}
		if len(got) != 3 || !got[self.ID] || !got[friend.ID] || !got[member.ID] {
			t.Fatalf("资料收件人错误：%v", got)
		}
		stored, err := svc.Profile(context.Background(), self.ID)
		if err != nil || stored.Nickname != updated.Nickname || stored.AvatarURL == nil || *stored.AvatarURL != *updated.AvatarURL {
			t.Fatalf("事件早于落库：%+v %v", stored, err)
		}
	})
	nickname, avatar := "新昵称", "https://example.com/avatar.png"
	if _, err := svc.UpdateProfile(context.Background(), self.ID, ProfilePatch{Nickname: &nickname, AvatarURL: &avatar}); err != nil {
		t.Fatal(err)
	}
	avatar = ""
	if _, err := svc.UpdateProfile(context.Background(), self.ID, ProfilePatch{AvatarURL: &avatar}); err != nil {
		t.Fatal(err)
	}
	if calls != 2 {
		t.Fatalf("通知次数 = %d，期望更新与清空各一次", calls)
	}
	if _, err := svc.UpdateProfile(context.Background(), uuid.New(), ProfilePatch{AvatarURL: &avatar}); err == nil {
		t.Fatal("不存在用户不得更新")
	}
	if calls != 2 {
		t.Fatal("失败的资料更新不得发事件")
	}
}

// TestProfile_NotFoundForUnknownUser 不存在的用户必须返回 ErrUserNotFound，
// 而非 (nil, nil)——后者会让 GetPublicProfile 对 nil user 解引用 panic。
func TestProfile_NotFoundForUnknownUser(t *testing.T) {
	db := testDB(t)
	svc := NewUserService(repository.NewUserRepository(db), nil, nil, nil, zap.NewNop())

	user, err := svc.Profile(context.Background(), uuid.New())
	if !errors.Is(err, ErrUserNotFound) {
		t.Fatalf("expected ErrUserNotFound, got user=%+v err=%v", user, err)
	}
}

// TestProfile_ReturnsPublicFields 存在的用户返回完整资料字段。
func TestProfile_ReturnsPublicFields(t *testing.T) {
	db := testDB(t)
	u := newTestUser(t, db, "资料查询")
	svc := NewUserService(repository.NewUserRepository(db), nil, nil, nil, zap.NewNop())

	got, err := svc.Profile(context.Background(), u.ID)
	if err != nil {
		t.Fatalf("Profile: %v", err)
	}
	if got.ID != u.ID || got.Nickname != "资料查询" || got.ShortID != u.ShortID {
		t.Fatalf("profile fields mismatch: %+v", got)
	}
}

func TestUpdateProfile_PersistsFields(t *testing.T) {
	db := testDB(t)
	user := newTestUser(t, db, "改名前")
	svc := NewUserService(repository.NewUserRepository(db), nil, nil, nil, zap.NewNop())

	nick := "改名后"
	bio := "新签名"
	gender := int16(1)
	updated, err := svc.UpdateProfile(context.Background(), user.ID, ProfilePatch{Nickname: &nick, Bio: &bio, Gender: &gender})
	if err != nil {
		t.Fatalf("UpdateProfile: %v", err)
	}
	if updated.Nickname != "改名后" || updated.Bio == nil || *updated.Bio != "新签名" || updated.Gender != 1 {
		t.Fatalf("returned user not updated: %+v", updated)
	}

	// 重新查库验证持久化
	reloaded, err := svc.Profile(context.Background(), user.ID)
	if err != nil || reloaded.Nickname != "改名后" {
		t.Fatalf("not persisted: %+v err=%v", reloaded, err)
	}
}

// TestUpdateProfile_Status 设置状态与到期清除。
func TestUpdateProfile_Status(t *testing.T) {
	db := testDB(t)
	svc := NewUserService(repository.NewUserRepository(db), nil, nil, nil, zap.NewNop())
	ctx := context.Background()
	u := newTestUser(t, db, "状态用户")

	emoji, text := "🌞", "在学习"
	dur := int64(3600)
	got, err := svc.UpdateProfile(ctx, u.ID, ProfilePatch{StatusEmoji: &emoji, StatusText: &text, StatusDuration: &dur})
	if err != nil {
		t.Fatalf("update: %v", err)
	}
	if got.StatusExpiresAt == nil {
		t.Fatal("传了时长应写入过期时刻")
	}
	if e, tx := got.EffectiveStatus(time.Now()); e != emoji || tx != text {
		t.Fatalf("有效状态 = (%q,%q)", e, tx)
	}
	// 过期后视为无状态
	if e, tx := got.EffectiveStatus(got.StatusExpiresAt.Add(time.Second)); e != "" || tx != "" {
		t.Fatalf("过期后应为空，got (%q,%q)", e, tx)
	}

	// 不传时长 = 不自动清除
	zero := int64(0)
	got, err = svc.UpdateProfile(ctx, u.ID, ProfilePatch{StatusEmoji: &emoji, StatusText: &text, StatusDuration: &zero})
	if err != nil {
		t.Fatalf("update: %v", err)
	}
	if got.StatusExpiresAt != nil {
		t.Fatal("时长为 0 应表示不自动清除")
	}

	// 持久化回查：状态必须真的落库，不能只改内存里的 user
	reloaded, err := svc.Profile(ctx, u.ID)
	if err != nil {
		t.Fatalf("reload: %v", err)
	}
	if reloaded.StatusEmoji != emoji || reloaded.StatusText != text {
		t.Fatalf("状态未持久化: (%q,%q)", reloaded.StatusEmoji, reloaded.StatusText)
	}
}
