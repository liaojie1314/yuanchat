package repository

import (
	"context"
	"encoding/json"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/yuanchat/server/internal/model"
	"github.com/yuanchat/server/internal/testutil"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// jsonText 解出 jsonb 内容里的 text 字段。
// 不能直接比字符串字面量：content/old_content 是 jsonb 列，Postgres 会规范化空白，
// 写入的 `{"text":"x"}` 读回来是 `{"text": "x"}`。
func jsonText(t *testing.T, raw string) string {
	t.Helper()
	var c model.MessageContentText
	if err := json.Unmarshal([]byte(raw), &c); err != nil {
		t.Fatalf("unmarshal content %q: %v", raw, err)
	}
	return c.Text
}

// seedConvAndUser 建一名用户 + 一个群会话并把该用户加为成员，
// 返回 (会话 ID, 用户 ID)。播种方式与 message_repo_test.go 的 mediaFixture 一致。
func seedConvAndUser(t *testing.T, db *gorm.DB) (uuid.UUID, uuid.UUID) {
	t.Helper()
	sender := newTestUser(t, db, "edit-sender")
	conv := &model.Conversation{Type: model.ConversationTypeGroup, LastSeq: 0}
	if err := db.Create(conv).Error; err != nil {
		t.Fatalf("create conv: %v", err)
	}
	t.Cleanup(func() {
		db.Exec(`DELETE FROM message_edits WHERE message_id IN (SELECT id FROM messages WHERE conversation_id = ?)`, conv.ID)
		db.Exec(`DELETE FROM messages WHERE conversation_id = ?`, conv.ID)
		db.Exec(`DELETE FROM conversation_members WHERE conversation_id = ?`, conv.ID)
		db.Unscoped().Delete(conv)
	})
	if err := db.Create(&model.ConversationMember{ConversationID: conv.ID, UserID: sender.ID}).Error; err != nil {
		t.Fatalf("create member: %v", err)
	}
	return conv.ID, sender.ID
}

// seedEditableMessage 建一条可编辑的文本消息，返回其 id。
// 会话与用户走 testutil 的既有播种路径（见 message_repo_test.go 同名 helper 用法）。
func seedEditableMessage(t *testing.T, repo *MessageRepository, convID, senderID uuid.UUID) uuid.UUID {
	t.Helper()
	msg := &model.Message{
		ConversationID: convID,
		SenderID:       senderID,
		MessageType:    model.MessageTypeText,
		Content:        `{"text":"原始文本"}`,
		Status:         model.MessageStatusNormal,
	}
	if err := repo.CreateWithSeq(context.Background(), msg); err != nil {
		t.Fatalf("seed message: %v", err)
	}
	return msg.ID
}

func TestEditWithHistoryWritesVersionAndBumpsCount(t *testing.T) {
	db := testutil.NewDB(t)
	repo := NewMessageRepository(db)
	convID, senderID := seedConvAndUser(t, db)
	msgID := seedEditableMessage(t, repo, convID, senderID)

	editedAt := time.Now().UTC().Truncate(time.Second)
	ok, err := repo.EditWithHistory(context.Background(), msgID,
		`{"text":"原始文本"}`, `{"text":"改后文本"}`, 0, false, editedAt)
	if err != nil {
		t.Fatalf("EditWithHistory: %v", err)
	}
	if !ok {
		t.Fatal("EditWithHistory ok = false, want true")
	}

	got, err := repo.FindByID(context.Background(), msgID)
	if err != nil || got == nil {
		t.Fatalf("FindByID: %v", err)
	}
	if got := jsonText(t, got.Content); got != "改后文本" {
		t.Errorf("content = %q, want 改后文本", got)
	}
	if got.EditCount != 1 {
		t.Errorf("EditCount = %d, want 1", got.EditCount)
	}
	if got.EditedAt == nil {
		t.Error("EditedAt = nil, want non-nil")
	}

	edits, err := repo.ListEdits(context.Background(), msgID)
	if err != nil {
		t.Fatalf("ListEdits: %v", err)
	}
	if len(edits) != 1 {
		t.Fatalf("len(edits) = %d, want 1", len(edits))
	}
	if edits[0].Version != 1 {
		t.Errorf("version = %d, want 1", edits[0].Version)
	}
	if got := jsonText(t, edits[0].OldContent); got != "原始文本" {
		t.Errorf("old_content = %q, want 原始文本", got)
	}
}

// TestEditWithHistoryCASRejectsStaleCount 证明 CAS 条件生效：
// 传入过期的 expectCount 时不写库、不留脏历史行。
func TestEditWithHistoryCASRejectsStaleCount(t *testing.T) {
	db := testutil.NewDB(t)
	repo := NewMessageRepository(db)
	convID, senderID := seedConvAndUser(t, db)
	msgID := seedEditableMessage(t, repo, convID, senderID)
	ctx := context.Background()

	// 第一次编辑成功，edit_count 变 1
	if _, err := repo.EditWithHistory(ctx, msgID,
		`{"text":"原始文本"}`, `{"text":"第二版"}`, 0, false, time.Now()); err != nil {
		t.Fatalf("first edit: %v", err)
	}

	// 再用 expectCount=0 提交（模拟并发下的过期读）→ 必须失败
	ok, err := repo.EditWithHistory(ctx, msgID,
		`{"text":"第二版"}`, `{"text":"第三版"}`, 0, false, time.Now())
	if err != nil {
		t.Fatalf("stale edit returned error: %v", err)
	}
	if ok {
		t.Fatal("stale expectCount ok = true, want false")
	}

	// 关键：整事务回滚，历史表不能留下 version=1 之外的行
	edits, err := repo.ListEdits(ctx, msgID)
	if err != nil {
		t.Fatalf("ListEdits: %v", err)
	}
	if len(edits) != 1 {
		t.Errorf("len(edits) = %d, want 1 (stale edit must not leave a row)", len(edits))
	}
}

// TestEditWithHistoryCASConcurrent 验证两个连接竞争同一版本时只有一个编辑落库。
func TestEditWithHistoryCASConcurrent(t *testing.T) {
	db := testutil.NewPooledDB(t)
	repo := NewMessageRepository(db)
	convID, senderID := seedConvAndUser(t, db)
	msgID := seedEditableMessage(t, repo, convID, senderID)
	otherID := seedEditableMessage(t, repo, convID, senderID)

	var workers sync.WaitGroup
	defer workers.Wait()
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()

	// 用第三个连接持有行锁，直到两个编辑都在 PostgreSQL 等待同一行。
	lock := db.WithContext(ctx).Begin()
	defer lock.Rollback()
	if err := lock.Clauses(clause.Locking{Strength: "UPDATE"}).Select("id").
		Take(&model.Message{}, "id = ?", msgID).Error; err != nil {
		t.Fatalf("lock message: %v", err)
	}

	const original = `{"text":"原始文本"}`
	contents := []string{`{"text":"并发甲"}`, `{"text":"并发乙"}`}
	type outcome struct {
		ok  bool
		err error
	}
	results := make([]outcome, len(contents))
	editedAt := time.Now()
	for i, content := range contents {
		workers.Go(func() {
			ok, err := repo.EditWithHistory(ctx, msgID, original, content, 0, false, editedAt)
			results[i] = outcome{ok: ok, err: err}
		})
	}

	ticker := time.NewTicker(10 * time.Millisecond)
	defer ticker.Stop()
	for {
		var waiting int
		err := db.WithContext(ctx).Raw(`SELECT count(*) FROM pg_stat_activity
			WHERE datname = current_database() AND wait_event_type = 'Lock'
			AND query LIKE 'UPDATE "messages" %'`).Scan(&waiting).Error
		if err != nil {
			t.Fatalf("inspect waiting updates: %v", err)
		}
		if waiting == len(contents) {
			break
		}
		select {
		case <-ctx.Done():
			t.Fatalf("observed %d of %d concurrent updates: %v", waiting, len(contents), ctx.Err())
		case <-ticker.C:
		}
	}
	// 同会话另一条消息在争用期间仍可独立提交。
	if ok, err := repo.EditWithHistory(ctx, otherID, original, contents[0], 0, false, editedAt); err != nil || !ok {
		t.Fatalf("edit independent message: ok=%v, err=%v", ok, err)
	}
	if err := lock.Rollback().Error; err != nil {
		t.Fatalf("release message lock: %v", err)
	}
	workers.Wait()

	var winner string
	for i, result := range results {
		if result.err != nil {
			t.Fatalf("edit %d: %v", i, result.err)
		}
		if result.ok {
			if winner != "" {
				t.Fatal("both concurrent edits succeeded")
			}
			winner = jsonText(t, contents[i])
		}
	}
	if winner == "" {
		t.Fatal("neither concurrent edit succeeded")
	}
	got, err := repo.FindByID(ctx, msgID)
	if err != nil || got == nil {
		t.Fatalf("FindByID: %v", err)
	}
	if text := jsonText(t, got.Content); got.EditCount != 1 || text != winner {
		t.Errorf("message text=%q, count=%d, want text=%q, count=1", text, got.EditCount, winner)
	}
	edits, err := repo.ListEdits(ctx, msgID)
	if err != nil {
		t.Fatalf("ListEdits: %v", err)
	}
	if len(edits) != 1 || edits[0].Version != 1 || jsonText(t, edits[0].OldContent) != jsonText(t, original) {
		t.Errorf("history = %+v, want one version of the original text", edits)
	}
}

func TestListEditsOrdersByVersionAsc(t *testing.T) {
	db := testutil.NewDB(t)
	repo := NewMessageRepository(db)
	convID, senderID := seedConvAndUser(t, db)
	msgID := seedEditableMessage(t, repo, convID, senderID)
	ctx := context.Background()

	texts := []string{`{"text":"v2"}`, `{"text":"v3"}`, `{"text":"v4"}`}
	prev := `{"text":"原始文本"}`
	for i, next := range texts {
		if _, err := repo.EditWithHistory(ctx, msgID, prev, next, int16(i), false, time.Now()); err != nil {
			t.Fatalf("edit %d: %v", i, err)
		}
		prev = next
	}

	edits, err := repo.ListEdits(ctx, msgID)
	if err != nil {
		t.Fatalf("ListEdits: %v", err)
	}
	if len(edits) != 3 {
		t.Fatalf("len(edits) = %d, want 3", len(edits))
	}
	for i, e := range edits {
		if e.Version != int16(i+1) {
			t.Errorf("edits[%d].Version = %d, want %d", i, e.Version, i+1)
		}
	}
}
