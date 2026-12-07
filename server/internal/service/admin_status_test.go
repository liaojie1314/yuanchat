package service

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/yuanchat/server/internal/model"
	"github.com/yuanchat/server/internal/testutil"
)

// TestAdminStatusConcurrentDisposition 在独立连接上竞争清除与放行，只有成功处置方落审计。
func TestAdminStatusConcurrentDisposition(t *testing.T) {
	db := testutil.NewPooledDB(t)
	svc := newAdminService(db)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	owner := newTestUser(t, db, "状态作者")
	admin := newAdminTestUser(t, db, "状态管理员", model.RoleAdmin)
	text := testBadWord + "状态"
	if err := db.Model(owner).Update("status_text", text).Error; err != nil {
		t.Fatal(err)
	}
	record := model.FlaggedUGC{UGCType: "status", Content: text, HitWord: testBadWord, UserID: &owner.ID}
	if err := db.Create(&record).Error; err != nil {
		t.Fatal(err)
	}

	start := make(chan struct{})
	results := make(chan error, 2)
	for _, disposition := range []func(context.Context, uuid.UUID, uuid.UUID) error{
		svc.ResetFlaggedUGC, svc.DismissFlaggedUGC,
	} {
		go func() {
			<-start
			results <- disposition(ctx, admin.ID, record.ID)
		}()
	}
	close(start)
	for range 2 {
		if err := <-results; err != nil {
			t.Errorf("concurrent disposition: %v", err)
		}
	}
	if t.Failed() {
		return
	}
	var logs []model.AdminActionLog
	if err := db.Where("actor_id = ?", admin.ID).Find(&logs).Error; err != nil || len(logs) != 1 {
		t.Fatalf("expected one disposition audit, got %+v (%v)", logs, err)
	}
	var got model.User
	if err := db.First(&got, "id = ?", owner.ID).Error; err != nil {
		t.Fatal(err)
	}
	switch logs[0].Action {
	case "reset_status":
		if got.StatusText != "" {
			t.Fatalf("winning reset did not clear text: %q", got.StatusText)
		}
	case "clear_ugc_flag":
		if got.StatusText != text {
			t.Fatalf("losing reset cleared a dismissed status: %q", got.StatusText)
		}
	default:
		t.Fatalf("unexpected action: %s", logs[0].Action)
	}
	var handled model.FlaggedUGC
	if err := db.First(&handled, "id = ?", record.ID).Error; err != nil || handled.HandledAt == nil {
		t.Fatalf("record was not handled: %+v (%v)", handled, err)
	}
}

// TestAdminStatusRollsBackFailedAudit 状态处置只有在审计一起落库时才能关闭记录。
func TestAdminStatusRollsBackFailedAudit(t *testing.T) {
	db := testDB(t)
	svc := newAdminService(db)
	ctx := context.Background()
	owner := newTestUser(t, db, "状态作者")
	text := testBadWord + "状态"
	if err := db.Model(owner).Update("status_text", text).Error; err != nil {
		t.Fatal(err)
	}
	for name, disposition := range map[string]func(context.Context, uuid.UUID, uuid.UUID) error{
		"reset": svc.ResetFlaggedUGC, "dismiss": svc.DismissFlaggedUGC,
	} {
		t.Run(name, func(t *testing.T) {
			record := model.FlaggedUGC{UGCType: "status", Content: text, HitWord: testBadWord, UserID: &owner.ID}
			if err := db.Create(&record).Error; err != nil {
				t.Fatal(err)
			}
			// 不存在的审计执行人触发 PostgreSQL 外键约束，模拟审计写入失败。
			if err := disposition(ctx, uuid.New(), record.ID); err == nil {
				t.Fatal("disposition succeeded despite failed audit")
			}
			var pending model.FlaggedUGC
			if err := db.First(&pending, "id = ?", record.ID).Error; err != nil || pending.HandledAt != nil {
				t.Fatalf("failed audit consumed the flag: %+v (%v)", pending, err)
			}
			var got model.User
			if err := db.First(&got, "id = ?", owner.ID).Error; err != nil || got.StatusText != text {
				t.Fatalf("failed audit changed profile: %q (%v)", got.StatusText, err)
			}
		})
	}
}
