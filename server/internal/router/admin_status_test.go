package router

import (
	"encoding/json"
	"fmt"
	"net/http"
	"testing"

	"github.com/google/uuid"
	"github.com/yuanchat/server/internal/model"
	"github.com/yuanchat/server/internal/pkg/jwt"
	"go.uber.org/zap"
)

// TestAdminModeratesPersonalStatus 从资料提交到管理员处置及资料回读，验证真实路由和数据库。
func TestAdminModeratesPersonalStatus(t *testing.T) {
	db := authTestDB(t)
	owner, _ := newResetUser(t, db, "StatusRouterPassword12")
	peer, _ := newResetUser(t, db, "StatusRouterPassword12")
	admin, _ := newResetUser(t, db, "StatusRouterPassword12")
	if err := db.Model(admin).Update("role", model.RoleAdmin).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&[]model.Contact{
		{UserID: owner.ID, ContactUserID: peer.ID, Status: model.ContactStatusAccepted},
		{UserID: peer.ID, ContactUserID: owner.ID, Status: model.ContactStatusAccepted},
	}).Error; err != nil {
		t.Fatal(err)
	}
	cfg := authTestConfig()
	cfg.Moderation.Words = []string{"测试命中词"}
	r, _ := Setup(db, nil, nil, cfg, zap.NewNop(), &recordingSender{})
	env := smokeEnv{r: r}
	gen := jwt.NewGenerator(cfg.JWT.Secret, cfg.JWT.AccessTokenTTL, cfg.JWT.RefreshTokenTTL)
	token := func(u *model.User) string {
		t.Helper()
		pair, err := gen.GeneratePair(u.ID, "web", u.TokenVersion)
		if err != nil {
			t.Fatal(err)
		}
		return pair.AccessToken
	}
	ownerToken, peerToken, adminToken := token(owner), token(peer), token(admin)
	const ownProfile = "/api/v1/users/me"
	const queue = "/api/v1/admin/flagged-ugc"
	publicProfile := "/api/v1/users/" + owner.ID.String()

	postStatus := func(body string) map[string]any {
		t.Helper()
		w := env.do(http.MethodPut, ownProfile, body, ownerToken, nil)
		if w.Code != http.StatusOK {
			t.Fatalf("update profile: %d %s", w.Code, w.Body)
		}
		return decode(t, w).Data
	}
	list := func(handled string) []model.FlaggedUGC {
		t.Helper()
		w := env.do(http.MethodGet, queue+"?type=status&handled="+handled, "", adminToken, nil)
		var envelope struct {
			Data  []model.FlaggedUGC `json:"data"`
			Total int                `json:"total"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &envelope); w.Code != http.StatusOK || err != nil || envelope.Total != len(envelope.Data) {
			t.Fatalf("list status flags: %d %s (%v)", w.Code, w.Body, err)
		}
		return envelope.Data
	}
	flag := func(text string) model.FlaggedUGC {
		t.Helper()
		data := postStatus(fmt.Sprintf(`{"status_emoji":"🌙","status_text":%q,"status_duration":600}`, text))
		if data["status_text"] != text {
			t.Fatalf("flagged text was not saved: %v", data)
		}
		rows := list("false")
		if len(rows) != 1 || rows[0].Content != text || rows[0].HitWord != "测试命中词" || rows[0].UserID == nil || *rows[0].UserID != owner.ID {
			t.Fatalf("unexpected pending status flags: %+v", rows)
		}
		return rows[0]
	}
	request := func(method, target, bearer string, want int) {
		t.Helper()
		w := env.do(method, target, "", bearer, nil)
		if w.Code != want {
			t.Fatalf("%s %s: got %d, want %d (%s)", method, target, w.Code, want, w.Body)
		}
	}
	assertStatus := func(wantText string) {
		t.Helper()
		for _, viewer := range []struct{ path, access string }{{ownProfile, ownerToken}, {publicProfile, peerToken}} {
			w := env.do(http.MethodGet, viewer.path, "", viewer.access, nil)
			data := decode(t, w).Data
			if w.Code != http.StatusOK || data["status_text"] != wantText || data["status_emoji"] != "🌙" {
				t.Fatalf("read %s: %d status=(%v, %v)", viewer.path, w.Code, data["status_emoji"], data["status_text"])
			}
		}
	}
	assertResetAudit := func(recordID uuid.UUID, applied bool) {
		t.Helper()
		w := env.do(http.MethodGet, "/api/v1/admin/audit-logs?action=reset_status", "", adminToken, nil)
		var envelope struct {
			Data []model.AdminActionLog `json:"data"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &envelope); w.Code != http.StatusOK || err != nil {
			t.Fatalf("read reset audit: %d %s (%v)", w.Code, w.Body, err)
		}
		count := 0
		for _, log := range envelope.Data {
			var detail struct {
				RecordID uuid.UUID `json:"record_id"`
				Applied  *bool     `json:"applied"`
			}
			if err := json.Unmarshal([]byte(log.Detail), &detail); err != nil {
				t.Fatal(err)
			}
			if detail.RecordID == recordID {
				count++
				if log.ActorID != admin.ID || log.TargetType != "user" || log.TargetID != owner.ID.String() || detail.Applied == nil || *detail.Applied != applied {
					t.Fatalf("unexpected reset audit: %+v", log)
				}
			}
		}
		if count != 1 {
			t.Fatalf("reset audits for %s = %d, want 1", recordID, count)
		}
	}

	postStatus(`{"status_text":"清新的状态","bio":"保留的签名"}`)
	postStatus(`{"status_text":""}`)
	if rows := list("false"); len(rows) != 0 {
		t.Fatalf("clean and empty text were flagged: %+v", rows)
	}

	record := flag("含有测试命中词的状态")
	postStatus(`{"status_emoji":"🌙","status_duration":1200}`)
	postStatus(`{"status_duration":1200}`)
	if rows := list("false"); len(rows) != 1 || rows[0].ID != record.ID {
		t.Fatalf("emoji/duration update generated another flag: %+v", rows)
	}
	assertStatus(record.Content)
	var before, after model.User
	if err := db.First(&before, "id = ?", owner.ID).Error; err != nil {
		t.Fatal(err)
	}
	reset := queue + "/" + record.ID.String() + "/reset"
	request(http.MethodGet, queue, "", http.StatusUnauthorized)
	request(http.MethodGet, queue, ownerToken, http.StatusForbidden)
	request(http.MethodPost, reset, ownerToken, http.StatusForbidden)
	request(http.MethodDelete, queue+"/"+record.ID.String(), ownerToken, http.StatusForbidden)
	request(http.MethodPost, reset, adminToken, http.StatusOK)
	request(http.MethodPost, reset, adminToken, http.StatusOK)
	assertStatus("")
	if err := db.First(&after, "id = ?", owner.ID).Error; err != nil {
		t.Fatal(err)
	}
	if after.StatusExpiresAt == nil || before.StatusExpiresAt == nil || !after.StatusExpiresAt.Equal(*before.StatusExpiresAt) ||
		after.Bio == nil || *after.Bio != "保留的签名" || after.Nickname != before.Nickname {
		t.Fatalf("reset touched unrelated profile fields: %+v", after)
	}
	if rows := list("true"); len(rows) != 1 || rows[0].ID != record.ID || rows[0].HandledAt == nil {
		t.Fatalf("reset did not close the flag: %+v", rows)
	}
	assertResetAudit(record.ID, true)

	stale := flag("另一个测试命中词")
	postStatus(`{"status_text":"用户已自行更正"}`)
	request(http.MethodPost, queue+"/"+stale.ID.String()+"/reset", adminToken, http.StatusOK)
	assertStatus("用户已自行更正")
	assertResetAudit(stale.ID, false)

	dismissed := flag("放行的测试命中词")
	target := queue + "/" + dismissed.ID.String()
	request(http.MethodDelete, target, adminToken, http.StatusOK)
	request(http.MethodDelete, target, adminToken, http.StatusOK)
	request(http.MethodPost, target+"/reset", adminToken, http.StatusOK)
	assertStatus(dismissed.Content)
	var auditCount int64
	if err := db.Model(&model.AdminActionLog{}).
		Where("action = ? AND actor_id = ? AND target_type = ? AND target_id = ?", "clear_ugc_flag", admin.ID, "status", dismissed.ID.String()).
		Count(&auditCount).Error; err != nil || auditCount != 1 {
		t.Fatalf("dismiss audit count = %d, err = %v", auditCount, err)
	}
	if pending := list("false"); len(pending) != 0 {
		t.Fatalf("unexpected remaining pending status flags: %+v", pending)
	}

	orphan := flag("已注销作者的测试命中词")
	if err := db.Delete(owner).Error; err != nil {
		t.Fatal(err)
	}
	request(http.MethodPost, queue+"/"+orphan.ID.String()+"/reset", adminToken, http.StatusOK)
	assertResetAudit(orphan.ID, false)
}
