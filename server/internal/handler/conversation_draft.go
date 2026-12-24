package handler

import (
	"errors"
	"net/http"
	"strings"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"github.com/yuanchat/server/internal/middleware"
	"github.com/yuanchat/server/internal/repository"
	"github.com/yuanchat/server/internal/service"
	"github.com/yuanchat/server/internal/ws"
	"go.uber.org/zap"
)

// ConversationDraftHandler 处理本人会话草稿及版本广播。
type ConversationDraftHandler struct {
	repo       *repository.ConversationRepository
	dispatcher ws.Dispatcher
	logger     *zap.Logger
}

// NewConversationDraftHandler 创建草稿端点。
func NewConversationDraftHandler(repo *repository.ConversationRepository, dispatcher ws.Dispatcher, logger *zap.Logger) *ConversationDraftHandler {
	return &ConversationDraftHandler{repo: repo, dispatcher: dispatcher, logger: logger}
}

func draftRequest(c *gin.Context) (uuid.UUID, uuid.UUID, bool) {
	c.Header("Cache-Control", "private, no-store")
	userID, ok := middleware.GetUserID(c)
	if !ok {
		Unauthorized(c, "unauthorized")
		return uuid.Nil, uuid.Nil, false
	}
	convID, err := uuid.Parse(c.Param("id"))
	if err != nil {
		BadRequest(c, "invalid conversation id")
		return uuid.Nil, uuid.Nil, false
	}
	return userID, convID, true
}

func (h *ConversationDraftHandler) fail(c *gin.Context, err error) {
	switch {
	case errors.Is(err, repository.ErrDraftAccess):
		NotFound(c, "draft not found")
	case errors.Is(err, repository.ErrDraftConflict):
		Error(c, http.StatusConflict, 409, "draft revision conflict")
	case errors.Is(err, repository.ErrDraftLocalOnly):
		Error(c, http.StatusForbidden, 403, "draft is local only")
	default:
		// 驱动错误可能包含写入值，只记录与正文无关的错误类别。
		h.logger.Error("conversation draft storage failed")
		InternalError(c, "draft unavailable")
	}
}

// Get 返回当前成员的草稿快照。
func (h *ConversationDraftHandler) Get(c *gin.Context) {
	userID, convID, ok := draftRequest(c)
	if !ok {
		return
	}
	draft, err := h.repo.ReadDraft(c.Request.Context(), convID, userID)
	if err != nil {
		h.fail(c, err)
		return
	}
	Success(c, draft)
}

// Put 按版本保存或清空草稿，成功后只通知本人的在线设备。
func (h *ConversationDraftHandler) Put(c *gin.Context) {
	userID, convID, ok := draftRequest(c)
	if !ok {
		return
	}
	var body struct {
		MemberID   uuid.UUID  `json:"member_id"`
		Expected   *int64     `json:"expected_revision"`
		Text       *string    `json:"text"`
		MutationID *uuid.UUID `json:"mutation_id"`
	}
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 32*1024)
	if err := c.ShouldBindJSON(&body); err != nil || body.MemberID == uuid.Nil ||
		body.Expected == nil || *body.Expected < 0 || *body.Expected >= 9007199254740991 ||
		body.Text == nil || strings.ContainsRune(*body.Text, 0) || utf8.RuneCountInString(*body.Text) > service.MessageTextLimit {
		BadRequest(c, "invalid draft")
		return
	}
	draft, err := h.repo.SaveDraft(c.Request.Context(), convID, userID, body.MemberID, *body.Expected, *body.Text, body.MutationID)
	if err != nil {
		h.fail(c, err)
		return
	}
	pushDraftUpdate(h.dispatcher, userID, convID, draft.MemberID, draft.Revision, true)
	Success(c, draft)
}

func pushDraftUpdate(dispatcher ws.Dispatcher, userID, convID, memberID uuid.UUID, revision int64, allowed bool) {
	if frame, err := ws.Encode(ws.TypeConversationDraftUpdated, ws.ConversationDraftUpdatedPayload{
		ConversationID: convID, MemberID: memberID, Revision: revision, CloudAllowed: allowed,
	}); err == nil {
		dispatcher.SendToUsers([]uuid.UUID{userID}, frame)
	}
}
