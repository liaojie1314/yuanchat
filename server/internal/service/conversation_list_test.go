package service

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/yuanchat/server/internal/model"
	"gorm.io/gorm"
	gormlogger "gorm.io/gorm/logger"
)

type conversationListQueryCounter struct {
	gormlogger.Interface
	count int
}

// Trace 统计实际执行的 SQL，无需渲染语句。
func (c *conversationListQueryCounter) Trace(_ context.Context, _ time.Time, _ func() (string, int64), _ error) {
	c.count++
}

// TestConversationListBatchReads 测量真实 PostgreSQL 的 SQL 语句数并校验预览与成员数据。
func TestConversationListBatchReads(t *testing.T) {
	db := testDB(t)
	ctx := context.Background()
	viewer := newTestUser(t, db, "当前用户")
	peer := newTestUser(t, db, "单聊对端")
	deletedPeer := newTestUser(t, db, "已注销用户")
	counter := &conversationListQueryCounter{Interface: gormlogger.Default}
	svc := newConvSvc(db.Session(&gorm.Session{Logger: counter}))

	list := func(userID uuid.UUID, wantConversations, maxQueries int) []ConversationDTO {
		t.Helper()
		counter.count = 0
		start := time.Now()
		dtos := mustList(t, svc, userID)
		t.Logf("会话数 %d，SQL 数 %d，耗时 %v", len(dtos), counter.count, time.Since(start))
		if dtos == nil || len(dtos) != wantConversations {
			t.Fatalf("会话列表长度 = %d，期望 %d", len(dtos), wantConversations)
		}
		if counter.count > maxQueries {
			t.Errorf("SQL 数 = %d，期望至多 %d", counter.count, maxQueries)
		}
		return dtos
	}
	mustWrite := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatalf("写入测试数据: %v", err)
		}
	}
	appendMessage := func(convID, senderID uuid.UUID, status int16, content string) *model.Message {
		t.Helper()
		msg := &model.Message{
			ConversationID: convID, SenderID: senderID, MessageType: model.MessageTypeText, Status: status, Content: content,
		}
		mustWrite(svc.msgRepo.CreateWithSeq(ctx, msg))
		return msg
	}

	list(viewer.ID, 0, 1)
	privateID := newSendConv(t, db, viewer, peer)
	group, members := newAvatarGroup(t, db, "预览群", 3, viewer)
	setAvatar(t, db, peer, strPtr("https://cdn.test/peer.png"))
	appendMessage(privateID, peer.ID, model.MessageStatusNormal, `{"text":"清空前"}`)
	privateLast := appendMessage(privateID, viewer.ID, model.MessageStatusNormal, `{"text":"水位上的消息"}`)
	mustWrite(db.Model(&model.ConversationMember{}).Where("conversation_id = ? AND user_id = ?", privateID, viewer.ID).
		Updates(map[string]any{"cleared_before_seq": 2, "last_read_seq": 2}).Error)
	appendMessage(group.ID, members[1].ID, model.MessageStatusNormal, `{"text":"清空前"}`)
	groupLast := appendMessage(group.ID, members[1].ID, model.MessageStatusRevoked, `{}`)
	deletedMessage := appendMessage(group.ID, viewer.ID, model.MessageStatusNormal, `{"text":"已软删"}`)
	mustWrite(db.Delete(deletedMessage).Error)
	mustWrite(db.Model(&model.ConversationMember{}).Where("conversation_id = ? AND user_id = ?", group.ID, members[1].ID).
		Updates(map[string]any{"alias": "群内署名", "last_read_seq": 2}).Error)
	mustWrite(db.Model(&model.ConversationMember{}).Where("conversation_id = ? AND user_id = ?", group.ID, members[2].ID).
		Update("last_read_seq", 1).Error)
	mustWrite(db.Model(&model.ConversationMember{}).Where("conversation_id = ? AND user_id = ?", group.ID, viewer.ID).
		Updates(map[string]any{"cleared_before_seq": 1, "last_read_seq": 1, "is_muted": true, "mention_unread": true}).Error)

	dtos := list(viewer.ID, 2, 4)
	private := dtoByID(t, dtos, privateID)
	if private.Peer == nil || private.Peer.ID != peer.ID || private.Name != peer.Nickname ||
		private.AvatarURL == nil || *private.AvatarURL != "https://cdn.test/peer.png" || private.LastMessage != nil || private.UnreadCount != 0 {
		t.Errorf("单聊对端或本人清空水位错误: %+v", private)
	}
	gotGroup := dtoByID(t, dtos, group.ID)
	if gotGroup.Peer != nil || len(gotGroup.MemberNames) != 3 || gotGroup.UnreadCount != 1 || !gotGroup.IsMuted ||
		!gotGroup.MentionUnread || gotGroup.LastSeq != 3 || gotGroup.MyLastReadSeq != 1 || gotGroup.OthersMinReadSeq != 1 {
		t.Errorf("群成员或未读数据错误: %+v", gotGroup)
	}
	if last := gotGroup.LastMessage; last == nil || last.Preview != "" || last.PreviewKind != previewKindText ||
		last.SenderNickname != "群内署名" || !last.CreatedAt.Equal(groupLast.CreatedAt.Truncate(time.Microsecond)) {
		t.Errorf("应显示未在本人水位以内的最后一条预览，并使用群昵称: %+v", last)
	}
	if last := dtoByID(t, list(peer.ID, 1, 4), privateID).LastMessage; last == nil || last.Preview != "水位上的消息" ||
		!last.CreatedAt.Equal(privateLast.CreatedAt.Truncate(time.Microsecond)) {
		t.Errorf("对端仍应看到预览: %+v", last)
	}

	withoutPeer := newSendConv(t, db, viewer, deletedPeer)
	appendMessage(withoutPeer, deletedPeer.ID, model.MessageStatusNormal, `{"text":"注销前的消息"}`)
	mustWrite(db.Delete(deletedPeer).Error)
	for i := 0; i < 18; i++ {
		convID := newSendConv(t, db, viewer, peer)
		appendMessage(convID, peer.ID, model.MessageStatusNormal, `{"text":"会话预览"}`)
	}
	for i := 0; i < 3; i++ {
		newAvatarGroup(t, db, fmt.Sprintf("其他群-%d", i), 2, viewer)
	}
	deletedConvID := newSendConv(t, db, viewer, peer)
	mustWrite(db.Delete(&model.Conversation{}, "id = ?", deletedConvID).Error)

	dtos = list(viewer.ID, 24, 4)
	if dtoByID(t, dtos, privateID).LastMessage != nil {
		t.Error("批量读取后清空前的消息不应重现")
	}
	if dto := dtoByID(t, dtos, withoutPeer); dto.Peer != nil || dto.LastMessage == nil || dto.LastMessage.SenderNickname != deletedPeer.Nickname {
		t.Errorf("已注销用户不应显示为对端，其历史消息仍可预览: %+v", dto)
	}
	for _, dto := range dtos {
		if dto.ID == deletedConvID {
			t.Error("软删会话不应出现在列表")
		}
	}
}
