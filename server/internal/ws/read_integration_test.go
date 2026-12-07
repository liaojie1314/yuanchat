package ws

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/gorilla/websocket"
	"github.com/yuanchat/server/internal/config"
	"github.com/yuanchat/server/internal/model"
	"github.com/yuanchat/server/internal/pkg/jwt"
	"github.com/yuanchat/server/internal/repository"
	"github.com/yuanchat/server/internal/service"
	"github.com/yuanchat/server/internal/testutil"
	"go.uber.org/zap"
)

func mustReadWS(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func equalReadWS[T comparable](t *testing.T, want, got T) {
	t.Helper()
	if got != want {
		t.Fatalf("got %v, want %v", got, want)
	}
}

func readWSPayload[P any](t *testing.T, conn *websocket.Conn, frameType string) P {
	t.Helper()
	mustReadWS(t, conn.SetReadDeadline(time.Now().Add(3*time.Second)))
	var envelope Envelope
	mustReadWS(t, conn.ReadJSON(&envelope))
	equalReadWS(t, frameType, envelope.Type)
	var payload P
	mustReadWS(t, json.Unmarshal(envelope.Payload, &payload))
	return payload
}

func writeWSPayload(t *testing.T, conn *websocket.Conn, frameType string, payload any) {
	t.Helper()
	frame, err := Encode(frameType, payload)
	mustReadWS(t, err)
	mustReadWS(t, conn.WriteMessage(websocket.TextMessage, frame))
}

func TestGroupReadReceiptWebSocket(t *testing.T) {
	db := testutil.NewPooledDB(t)
	convRepo := repository.NewConversationRepository(db)
	msgRepo := repository.NewMessageRepository(db)
	userRepo := repository.NewUserRepository(db)
	logger := zap.NewNop()
	msgSvc := service.NewMessageService(msgRepo, convRepo, userRepo, nil, repository.NewBlocklistRepository(db), logger)
	convSvc := service.NewConversationService(convRepo, msgRepo, nil, userRepo, logger)
	ctx := context.Background()
	users := []model.User{
		{ID: uuid.New(), ShortID: 911001, Nickname: "甲", PasswordHash: "fixture"},
		{ID: uuid.New(), ShortID: 911002, Nickname: "乙", PasswordHash: "fixture"},
		{ID: uuid.New(), ShortID: 911003, Nickname: "丙", PasswordHash: "fixture"},
	}
	mustReadWS(t, db.Create(&users).Error)
	a, b, c := users[0].ID, users[1].ID, users[2].ID
	group := model.Conversation{ID: uuid.New(), Type: model.ConversationTypeGroup}
	private := model.Conversation{ID: uuid.New(), Type: model.ConversationTypePrivate}
	mustReadWS(t, db.Create(&group).Error)
	mustReadWS(t, db.Create(&private).Error)
	mustReadWS(t, db.Create(&[]model.ConversationMember{
		{ConversationID: group.ID, UserID: a, Role: model.MemberRoleOwner},
		{ConversationID: group.ID, UserID: b},
		{ConversationID: group.ID, UserID: c},
		{ConversationID: private.ID, UserID: a},
		{ConversationID: private.ID, UserID: b},
	}).Error)
	jwtGen := jwt.NewGenerator("read-fixture", time.Minute, time.Hour)
	hub := NewHub(4, logger)
	wsh := NewHandler(hub, msgSvc, jwtGen, config.WebSocketConfig{
		PingInterval: time.Second, PongTimeout: 10 * time.Second,
		WriteTimeout: time.Second, MaxMessageSize: 4096,
	}, false, logger, userRepo)
	srv := httptest.NewServer(http.HandlerFunc(wsh.ServeWS))
	t.Cleanup(srv.Close)
	dial := func(userID uuid.UUID, device string) *websocket.Conn {
		pair, err := jwtGen.GeneratePair(userID, device, 0)
		mustReadWS(t, err)
		conn, _, err := websocket.DefaultDialer.Dial(
			"ws"+strings.TrimPrefix(srv.URL, "http")+"?token="+pair.AccessToken, nil)
		mustReadWS(t, err)
		t.Cleanup(func() { _ = conn.Close() })
		return conn
	}
	aConn, bConn, cConn, bOther := dial(a, "web"), dial(b, "web"), dial(c, "web"), dial(b, "desktop")
	if !waitUntil(t, time.Second, func() bool {
		hub.mu.RLock()
		defer hub.mu.RUnlock()
		return len(hub.conns) == 4
	}) {
		t.Fatal("all 4 connections must register")
	}

	sendMessage := func(convID uuid.UUID, recipients ...*websocket.Conn) int64 {
		writeWSPayload(t, aConn, TypeMessageSend, SendPayload{
			ConversationID: convID, ClientMsgID: uuid.NewString(),
			Content: ContentPayload{Type: "text", Text: "group receipt fixture"},
		})
		ack := readWSPayload[AckPayload](t, aConn, TypeMessageAck)
		for _, conn := range recipients {
			equalReadWS(t, ack.Seq, readWSPayload[ReceivePayload](t, conn, TypeMessageReceive).Seq)
		}
		return ack.Seq
	}
	read := func(conn *websocket.Conn, convID uuid.UUID, seq int64) {
		writeWSPayload(t, conn, TypeMessageRead, ReadPayload{ConversationID: convID, Seq: seq})
	}
	check := func(conn *websocket.Conn, viewer, reader uuid.UUID, seq, want int64) {
		got := readWSPayload[ReadReceiptPayload](t, conn, TypeMessageRead)
		equalReadWS(t, group.ID, got.ConversationID)
		equalReadWS(t, reader, got.UserID)
		equalReadWS(t, seq, got.Seq)
		if got.OthersMinReadSeq == nil {
			t.Fatal("group receipt must include the recipient watermark")
		}
		equalReadWS(t, want, *got.OthersMinReadSeq)
		list, err := convSvc.List(ctx, viewer)
		mustReadWS(t, err)
		for _, conv := range list {
			if conv.ID == group.ID {
				equalReadWS(t, want, conv.OthersMinReadSeq)
				return
			}
		}
		t.Fatalf("group missing in viewer's refreshed list: %s", viewer)
	}

	seq := sendMessage(group.ID, aConn, bConn, cConn, bOther)
	read(bConn, group.ID, seq)
	check(aConn, a, b, seq, 0)
	check(bConn, b, b, seq, 0)
	check(bOther, b, b, seq, 0)
	check(cConn, c, b, seq, 0)

	read(cConn, group.ID, seq)
	check(aConn, a, c, seq, seq)
	check(bConn, b, c, seq, 0)
	check(bOther, b, c, seq, 0)
	check(cConn, c, c, seq, 0)

	// 上报落后、重复与越界值，确认各设备只收到已保存的水位。
	for _, invalid := range []int64{-1, seq + 1} {
		read(bOther, group.ID, invalid)
		equalReadWS(t, 400, readWSPayload[ErrorPayload](t, bOther, TypeError).Code)
	}
	for _, repeated := range []int64{seq - 1, seq} {
		read(bOther, group.ID, repeated)
		check(aConn, a, b, seq, seq)
		check(bConn, b, b, seq, 0)
		check(bOther, b, b, seq, 0)
		check(cConn, c, b, seq, 0)
	}

	// 两个连接同时读完时，至少有一帧包含两者都已提交的结果。
	next := sendMessage(group.ID, aConn, bConn, cConn, bOther)
	read(bConn, group.ID, next)
	read(cConn, group.ID, next)
	for _, conn := range []*websocket.Conn{aConn, bConn, bOther, cConn} {
		first := readWSPayload[ReadReceiptPayload](t, conn, TypeMessageRead)
		second := readWSPayload[ReadReceiptPayload](t, conn, TypeMessageRead)
		if conn == aConn {
			if first.OthersMinReadSeq == nil || second.OthersMinReadSeq == nil {
				t.Fatal("both receipts must include the recipient watermark")
			}
			equalReadWS(t, next, max(*first.OthersMinReadSeq, *second.OthersMinReadSeq))
		}
	}

	// 离群后当前成员的读取集合改变；读者的设备和 REST 继续使用同一口径。
	_, err := convSvc.LeaveGroup(ctx, c, group.ID)
	mustReadWS(t, err)
	read(aConn, group.ID, next)
	check(aConn, a, a, next, next)
	check(bConn, b, a, next, next)
	check(bOther, b, a, next, next)
	writeWSPayload(t, cConn, TypePing, struct{}{})
	readWSPayload[struct{}](t, cConn, TypePong)
	_, err = convSvc.LeaveGroup(ctx, b, group.ID)
	mustReadWS(t, err)
	read(aConn, group.ID, next)
	check(aConn, a, a, next, 0)

	privateSeq := sendMessage(private.ID, aConn, bConn, bOther)
	read(bConn, private.ID, privateSeq)
	for _, conn := range []*websocket.Conn{aConn, bConn, bOther} {
		raw := readWSPayload[json.RawMessage](t, conn, TypeMessageRead)
		var p ReadReceiptPayload
		mustReadWS(t, json.Unmarshal(raw, &p))
		equalReadWS(t, private.ID, p.ConversationID)
		equalReadWS(t, privateSeq, p.Seq)
		if strings.Contains(string(raw), "others_min_read_seq") {
			t.Fatal("private receipt should retain its legacy shape")
		}
	}
}
