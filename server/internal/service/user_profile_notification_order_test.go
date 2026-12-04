package service_test

import (
	"context"
	"encoding/json"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/yuanchat/server/internal/model"
	"github.com/yuanchat/server/internal/repository"
	"github.com/yuanchat/server/internal/service"
	"github.com/yuanchat/server/internal/testutil"
	"github.com/yuanchat/server/internal/ws"
	"go.uber.org/zap"
)

// TestProfileNotificationsKeepCommitOrder 旧请求投递前被延迟时，最后通知不能回退数据库已提交的新头像。
func TestProfileNotificationsKeepCommitOrder(t *testing.T) {
	// 使用真实连接池让两请求各自提交，不用单连接回滚事务代替并发。
	db := testutil.NewPooledDB(t)
	self := model.User{ID: uuid.New(), ShortID: 990012345, Nickname: "资料通知顺序", PasswordHash: "test-hash"}
	if err := db.Create(&self).Error; err != nil {
		t.Fatal(err)
	}
	svc := service.NewUserService(repository.NewUserRepository(db), nil, nil, nil, zap.NewNop())
	hub := ws.NewHub(0, zap.NewNop())
	frames := make(chan ws.UserProfileUpdatedPayload, 2)
	hub.SetRemotePublisher(func(_ []uuid.UUID, frame []byte) {
		var envelope struct {
			Type    string                       `json:"type"`
			Payload ws.UserProfileUpdatedPayload `json:"payload"`
		}
		if err := json.Unmarshal(frame, &envelope); err != nil || envelope.Type != ws.TypeUserProfileUpdated {
			t.Errorf("实际 Hub 收到的资料帧错误：%v", err)
			return
		}
		frames <- envelope.Payload
	})
	older, newer := "https://example.test/older.png", "https://example.test/newer.png"
	paused := make(chan struct{})
	resume := make(chan struct{})
	var released sync.Once
	release := func() { released.Do(func() { close(resume) }) }
	defer release()
	svc.SetProfileNotifier(func(ids []uuid.UUID, user *model.User) {
		if user.AvatarURL != nil && *user.AvatarURL == older {
			close(paused)
			<-resume
		}
		// 和路由装配相同：实际 Encode 后经实际 Hub 分发，不用期望值伪造通知。
		frame, err := ws.Encode(ws.TypeUserProfileUpdated, ws.UserProfileUpdatedPayload{
			ID: user.ID, Nickname: user.Nickname, AvatarURL: user.AvatarURL,
		})
		if err != nil {
			t.Errorf("编码资料帧失败：%v", err)
			return
		}
		hub.SendToUsers(ids, frame)
	})
	first := make(chan error, 1)
	go func() {
		_, err := svc.UpdateProfile(context.Background(), self.ID, service.ProfilePatch{AvatarURL: &older})
		first <- err
	}()
	select {
	case <-paused:
	case <-time.After(5 * time.Second):
		t.Fatal("旧请求未到达投递前的受控窗口")
	}
	second := make(chan error, 1)
	go func() {
		_, err := svc.UpdateProfile(context.Background(), self.ID, service.ProfilePatch{AvatarURL: &newer})
		second <- err
	}()
	// 允许正确串行实现等待旧通知；当前实现则会在旧通知暂停期间完成新保存和通知。
	select {
	case err := <-second:
		if err != nil {
			t.Fatal(err)
		}
		release()
	case <-time.After(time.Second):
		release()
		select {
		case err := <-second:
			if err != nil {
				t.Fatal(err)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("新资料保存未完成")
		}
	}
	select {
	case err := <-first:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("旧资料请求未结束")
	}
	stored, err := svc.Profile(context.Background(), self.ID)
	if err != nil || stored.AvatarURL == nil || *stored.AvatarURL != newer {
		t.Fatalf("数据库最新头像错误：%v", err)
	}
	if len(frames) != 2 {
		t.Fatalf("资料通知数=%d，期望两次真实通知", len(frames))
	}
	before, after := <-frames, <-frames
	if before.AvatarURL == nil || after.AvatarURL == nil {
		t.Fatal("资料通知丢失头像")
	}
	if *after.AvatarURL != *stored.AvatarURL {
		t.Fatalf("通知回退已提交头像：DB=%s，通知顺序=%s -> %s", *stored.AvatarURL, *before.AvatarURL, *after.AvatarURL)
	}
}
