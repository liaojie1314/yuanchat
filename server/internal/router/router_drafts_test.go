package router

import (
	"fmt"
	"net/http"
	"testing"

	"github.com/google/uuid"
	"github.com/yuanchat/server/internal/model"
	"github.com/yuanchat/server/internal/pkg/jwt"
	"github.com/yuanchat/server/internal/testutil"
	"go.uber.org/zap"
	"gorm.io/gorm"
)

type draftFixture struct {
	*smokeEnv
	db     *gorm.DB
	room   uuid.UUID
	users  [3]uuid.UUID
	tokens [3]string
}

func newDraftFixture(t *testing.T, db *gorm.DB, roomType int16) draftFixture {
	t.Helper()
	cfg := authTestConfig()
	rdb, _ := testutil.NewRedis(t)
	gen := jwt.NewGenerator(cfg.JWT.Secret, cfg.JWT.AccessTokenTTL, cfg.JWT.RefreshTokenTTL)
	f := draftFixture{db: db}
	for i := range f.users {
		user, _ := newResetUser(t, db, "DraftFixturePass12")
		f.users[i] = user.ID
		pair, err := gen.GeneratePair(user.ID, "web", user.TokenVersion)
		if err != nil {
			t.Fatal(err)
		}
		f.tokens[i] = pair.AccessToken
	}
	room := model.Conversation{Type: roomType}
	if err := db.Create(&room).Error; err != nil {
		t.Fatal(err)
	}
	f.room = room.ID
	for _, id := range f.users[:2] {
		if err := db.Create(&model.ConversationMember{ConversationID: room.ID, UserID: id}).Error; err != nil {
			t.Fatal(err)
		}
	}
	engine, _ := Setup(db, rdb, nil, cfg, zap.NewNop(), &recordingSender{})
	f.smokeEnv = &smokeEnv{r: engine}
	return f
}

func (f draftFixture) expectDraft(t *testing.T, account int, method, body string, status int) map[string]any {
	t.Helper()
	w := f.do(method, "/api/v1/conversations/"+f.room.String()+"/draft", body, f.tokens[account], nil)
	if w.Code != status {
		t.Fatalf("%s draft = %d, want %d Body %s", method, w.Code, status, w.Body)
	}
	return decode(t, w).Data
}

func draftJSON(member any, version int, text string) string {
	return fmt.Sprintf("{\"member_id\":%q,\"expected_revision\":%d,\"text\":%q}", member, version, text)
}

func TestDraftCASAndMemberIsolation(t *testing.T) {
	f := newDraftFixture(t, authTestDB(t), model.ConversationTypeGroup)
	first := f.expectDraft(t, 0, http.MethodGet, "", http.StatusOK)
	if first["text"] != "" || first["revision"] != float64(0) || first["cloud_allowed"] != true {
		t.Fatalf("initial draft = %v", first)
	}
	member := first["member_id"]
	saved := f.expectDraft(t, 0, http.MethodPut, draftJSON(member, 0, "私人草稿"), http.StatusOK)
	if saved["text"] != "私人草稿" || saved["revision"] != float64(1) {
		t.Fatalf("saved draft = %v", saved)
	}
	other := f.expectDraft(t, 1, http.MethodGet, "", http.StatusOK)
	if other["text"] != "" || other["member_id"] == member {
		t.Fatalf("other member received draft: %v", other)
	}
	f.expectDraft(t, 2, http.MethodGet, "", http.StatusNotFound)
	f.expectDraft(t, 0, http.MethodPut, draftJSON(member, 0, ""), http.StatusConflict)
	cleared := f.expectDraft(t, 0, http.MethodPut, draftJSON(member, 1, ""), http.StatusOK)
	if cleared["text"] != "" || cleared["revision"] != float64(2) {
		t.Fatalf("cleared draft = %v", cleared)
	}
	if err := f.db.Where("conversation_id = ? AND user_id = ?", f.room, f.users[0]).
		Delete(&model.ConversationMember{}).Error; err != nil {
		t.Fatal(err)
	}
	f.expectDraft(t, 0, http.MethodGet, "", http.StatusNotFound)
	if err := f.db.Create(&model.ConversationMember{ConversationID: f.room, UserID: f.users[0]}).Error; err != nil {
		t.Fatal(err)
	}
	f.expectDraft(t, 0, http.MethodPut, draftJSON(member, 0, "旧成员草稿"), http.StatusConflict)
}

const testDraftIdentity = `{"identity_dh_public_key":"a","identity_sign_public_key":"b","signed_prekey_id":1,"signed_prekey_public":"c","signed_prekey_signature":"d"}`

func TestDraftRevokedByFirstE2EEIdentity(t *testing.T) {
	f := newDraftFixture(t, testutil.NewPooledDB(t), model.ConversationTypePrivate)
	first := f.expectDraft(t, 0, http.MethodGet, "", http.StatusOK)
	member := first["member_id"]
	f.expectDraft(t, 0, http.MethodPut, draftJSON(member, 0, "单聊草稿"), http.StatusOK)

	w := f.do(http.MethodPost, "/api/v1/e2ee/keys", testDraftIdentity, f.tokens[1], nil)
	if w.Code != http.StatusOK {
		t.Fatalf("identity registration = %d Body %s", w.Code, w.Body)
	}
	after := f.expectDraft(t, 0, http.MethodGet, "", http.StatusOK)
	if after["cloud_allowed"] != false || after["text"] != "" || after["revision"] != float64(2) {
		t.Fatalf("revoked draft = %v", after)
	}
	f.expectDraft(t, 0, http.MethodPut, draftJSON(member, 2, "旧设备续写"), http.StatusForbidden)
	var stored string
	if err := f.db.Raw("SELECT draft_text FROM conversation_members WHERE id = ?", member).Scan(&stored).Error; err != nil || stored != "" {
		t.Fatalf("old plaintext remains, len %d err %v", len(stored), err)
	}
}

func TestDraftConcurrentCAS(t *testing.T) {
	f := newDraftFixture(t, testutil.NewPooledDB(t), model.ConversationTypeGroup)
	member := f.expectDraft(t, 0, http.MethodGet, "", http.StatusOK)["member_id"]
	results := make(chan int, 2)
	start := make(chan struct{})
	for _, value := range []string{"甲的草稿", "乙的草稿"} {
		go func() {
			<-start
			w := f.do(http.MethodPut, "/api/v1/conversations/"+f.room.String()+"/draft", draftJSON(member, 0, value), f.tokens[0], nil)
			results <- w.Code
		}()
	}
	close(start)
	a, b := <-results, <-results
	if a+b != http.StatusOK+http.StatusConflict || a == b {
		t.Fatalf("concurrent statuses = %d, %d", a, b)
	}
}

func TestDraftConcurrentIdentityCannotLeavePlaintext(t *testing.T) {
	f := newDraftFixture(t, testutil.NewPooledDB(t), model.ConversationTypePrivate)
	member := f.expectDraft(t, 0, http.MethodGet, "", http.StatusOK)["member_id"]
	start := make(chan struct{})
	written, registered := make(chan int, 1), make(chan int, 1)
	go func() {
		<-start
		w := f.do(http.MethodPut, "/api/v1/conversations/"+f.room.String()+"/draft", draftJSON(member, 0, "并发草稿"), f.tokens[0], nil)
		written <- w.Code
	}()
	go func() {
		<-start
		w := f.do(http.MethodPost, "/api/v1/e2ee/keys", testDraftIdentity, f.tokens[1], nil)
		registered <- w.Code
	}()
	close(start)
	if put, post := <-written, <-registered; post != http.StatusOK || (put != http.StatusOK && put != http.StatusForbidden) {
		t.Fatalf("write and registration = %d, %d", put, post)
	}
	got := f.expectDraft(t, 0, http.MethodGet, "", http.StatusOK)
	var stored string
	err := f.db.Raw("SELECT draft_text FROM conversation_members WHERE id = ?", member).Scan(&stored).Error
	if got["cloud_allowed"] != false || stored != "" || err != nil {
		t.Fatalf("revocation must cover either race order, allowed %v stored len %d err %v", got["cloud_allowed"], len(stored), err)
	}
}
