package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/lib/pq"
	"github.com/yuanchat/server/internal/model"
	"github.com/yuanchat/server/internal/repository"
	"go.uber.org/zap"
)

// ErrNotMember 用户不是会话成员。
var ErrNotMember = errors.New("not a conversation member")

// ErrInvalidReadSeq 已读水位超出会话已提交的序号范围。
var ErrInvalidReadSeq = errors.New("invalid read seq")

// ErrSearchQueryEmpty 去除首尾空白后搜索词为空。
var ErrSearchQueryEmpty = errors.New("q is required")

// 撤回相关错误。
var (
	// ErrMessageNotFound 目标消息不存在（或已软删）。
	ErrMessageNotFound = errors.New("message not found")
	// ErrNotSender 撤回者非消息发送者本人。
	ErrNotSender = errors.New("only the sender can recall the message")
	// ErrRecallWindowExpired 已超出可撤回时间窗口。
	ErrRecallWindowExpired = errors.New("recall window expired")
	// ErrInvalidEmoji 回应 emoji 为空或超长。
	ErrInvalidEmoji = errors.New("invalid emoji")
	// ErrInvalidMention @ 目标不在群成员内 / 非群会话尝试 @。
	ErrInvalidMention = errors.New("invalid mention target")
	// ErrInvalidQuote 引用消息不属于同一会话或不存在。
	ErrInvalidQuote = errors.New("invalid quote target")
	// ErrForwardTargetInvalid 转发目标会话中存在非成员会话。
	ErrForwardTargetInvalid = errors.New("forward target not accessible")
	// ErrForwardTooMany 单次转发超过最大目标数。
	ErrForwardTooMany = errors.New("too many forward targets")
	// ErrForwardNoTarget 转发未提供任何目标会话。
	ErrForwardNoTarget = errors.New("no forward target")
	// ErrForwardEncrypted 端到端加密消息不可转发。
	//
	// 密文是针对「本会话、本棘轮状态」加密的：原样复制到另一个会话后，那边
	// 任何人（包括转发者自己）都拿不到对应的链密钥，只会渲染成"无法解密"。
	// 服务端又无法解密后重新加密（这正是 E2EE 的前提），所以只能在入口拒绝，
	// 而不是让用户成功转发出一条永久乱码。
	ErrForwardEncrypted = errors.New("encrypted message cannot be forwarded")
)

// RecallWindow 消息可撤回的时间窗口（自发送起 2 分钟）。
const RecallWindow = 2 * time.Minute

// MaxForwardTargets 单次转发最多目标会话数（UI 侧对应 CreateGroupModal 复用限制）。
const MaxForwardTargets = 9

// SendResult 消息落库后的结果，供 WS 层构造 ack / receive 推送。
type SendResult struct {
	Message          *model.Message
	SenderNickname   string
	SenderAvatarURL  *string
	MemberIDs        []uuid.UUID
	MentionedMembers []uuid.UUID // SendContent 校验后回填，供 WS 层构造帧
	// Duplicate 为 true 表示这条 client_msg_id 之前已落库（离线补发撞上幂等索引）。
	// handler 应只回 ack 让客户端出队，**不重发 message.receive** —— 收件人
	// 第一次就已经收到了。语义与 RecallResult.Idempotent 一致。
	Duplicate bool
}

// RecallResult 撤回结果，供 handler 构造 message.recalled 推送。
// Idempotent 为 true 时表示消息已处于撤回态，MemberIDs 为空，handler 跳过推送。
type RecallResult struct {
	Message          *model.Message
	OperatorNickname string
	MemberIDs        []uuid.UUID
	Idempotent       bool
}

// MessageService 消息核心服务：发送、历史、已读、撤回、表情回应。
type MessageService struct {
	msgRepo       *repository.MessageRepository
	convRepo      *repository.ConversationRepository
	userRepo      *repository.UserRepository
	reactionRepo  *repository.ReactionRepository
	blocklistRepo *repository.BlocklistRepository
	moderation    *ModerationService // 可为 nil（未配置词库时跳过审核）
	logger        *zap.Logger
}

// SetModeration 注入敏感词审核服务（router 装配时调用，避免改构造函数签名破坏现有测试）。
func (s *MessageService) SetModeration(m *ModerationService) {
	s.moderation = m
}

func NewMessageService(
	msgRepo *repository.MessageRepository,
	convRepo *repository.ConversationRepository,
	userRepo *repository.UserRepository,
	reactionRepo *repository.ReactionRepository,
	blocklistRepo *repository.BlocklistRepository,
	logger *zap.Logger,
) *MessageService {
	return &MessageService{
		msgRepo:       msgRepo,
		convRepo:      convRepo,
		userRepo:      userRepo,
		reactionRepo:  reactionRepo,
		blocklistRepo: blocklistRepo,
		logger:        logger,
	}
}

// SendText 校验成员身份后持久化文本消息（seq 事务内原子分配）。
//
// 文本内容序列化为 model.MessageContentText 后委托 SendContent，与图片等类型共用落库/推送骨架。
func (s *MessageService) SendText(
	ctx context.Context,
	senderID, convID uuid.UUID,
	text, clientMsgID string,
	replyTo *uuid.UUID,
) (*SendResult, error) {
	content, err := json.Marshal(model.MessageContentText{Text: text})
	if err != nil {
		return nil, fmt.Errorf("marshal content: %w", err)
	}
	return s.SendContent(ctx, senderID, convID, model.MessageTypeText, string(content), clientMsgID, replyTo, nil)
}

// SendContent 校验成员身份后持久化任意类型消息（content 为已序列化的 JSON 串，seq 事务内原子分配）。
//
// 调用方负责按 messageType 组装并序列化 content（文本、图片等），本方法只保证落库与成员/发送者信息装配一致。
//
// mentions 为群消息 @ 的用户 ID 列表：必须全部为当前会话成员且不含发送者自己。
// 校验通过后落入 messages.mentions（uuid[]）+ 事务里把命中的成员 conversation_members.mention_unread 置 true。
//
// replyTo 为引用回复的目标消息 ID：必须是同一会话内的历史消息，否则返回 ErrInvalidQuote。
func (s *MessageService) SendContent(
	ctx context.Context,
	senderID, convID uuid.UUID,
	messageType int16,
	contentJSON string,
	clientMsgID string,
	replyTo *uuid.UUID,
	mentions []uuid.UUID,
) (*SendResult, error) {
	ok, err := s.convRepo.IsMember(ctx, convID, senderID)
	if err != nil {
		return nil, fmt.Errorf("check membership: %w", err)
	}
	if !ok {
		return nil, ErrNotMember
	}

	// 单聊会话：任一方拉黑另一方即拒发（群聊不受成员间拉黑影响）
	conv, err := s.convRepo.FindByID(ctx, convID)
	if err != nil {
		return nil, fmt.Errorf("load conversation: %w", err)
	}
	if conv != nil && conv.Type == model.ConversationTypePrivate {
		peer, err := s.convRepo.GetPeerUser(ctx, convID, senderID)
		if err != nil {
			return nil, fmt.Errorf("load peer: %w", err)
		}
		if peer != nil {
			blocked, err := s.blocklistRepo.IsBlockedEitherDirection(ctx, senderID, peer.ID)
			if err != nil {
				return nil, fmt.Errorf("check blocklist: %w", err)
			}
			if blocked {
				return nil, ErrBlocked
			}
		}
	}

	// 引用消息校验：必须同会话历史消息
	if replyTo != nil {
		quoted, err := s.msgRepo.FindByID(ctx, *replyTo)
		if err != nil {
			return nil, fmt.Errorf("load quoted message: %w", err)
		}
		if quoted == nil || quoted.ConversationID != convID {
			return nil, ErrInvalidQuote
		}
	}

	// @ 提及校验（仅群聊有意义）：所有目标都必须是当前群成员且非发送者本人
	memberIDs, err := s.convRepo.GetMemberIDs(ctx, convID)
	if err != nil {
		return nil, fmt.Errorf("load members: %w", err)
	}
	validMentions := make([]uuid.UUID, 0, len(mentions))
	if len(mentions) > 0 {
		if conv == nil || conv.Type != model.ConversationTypeGroup {
			return nil, ErrInvalidMention
		}
		memberSet := make(map[uuid.UUID]struct{}, len(memberIDs))
		for _, id := range memberIDs {
			memberSet[id] = struct{}{}
		}
		seen := make(map[uuid.UUID]struct{}, len(mentions))
		for _, id := range mentions {
			if id == senderID {
				continue
			}
			if _, dup := seen[id]; dup {
				continue
			}
			if _, in := memberSet[id]; !in {
				return nil, ErrInvalidMention
			}
			seen[id] = struct{}{}
			validMentions = append(validMentions, id)
		}
	}

	msg := &model.Message{
		ConversationID: convID,
		SenderID:       senderID,
		MessageType:    messageType,
		Content:        contentJSON,
		Status:         model.MessageStatusNormal,
		ReplyToID:      replyTo,
	}
	// 敏感词审核：命中标记 flagged 进审核队列，消息正常发送（不阻塞）
	if s.textHitsModeration(messageType, contentJSON, senderID) {
		msg.Flagged = true
	}
	if len(validMentions) > 0 {
		strs := make(pq.StringArray, len(validMentions))
		for i, id := range validMentions {
			strs[i] = id.String()
		}
		msg.Mentions = strs
	}
	if clientMsgID != "" {
		msg.ClientMsgID = &clientMsgID
	}

	if err := s.msgRepo.CreateWithSeq(ctx, msg); err != nil {
		if !errors.Is(err, repository.ErrDuplicateClientMsg) {
			return nil, fmt.Errorf("persist message: %w", err)
		}
		// 幂等路径：这条 client_msg_id 已落过库（离线补发 / ack 回程丢失后重发）。
		// 回查原行并按重复处理，返回**原 ack**，客户端据此正常出队。
		existing, findErr := s.msgRepo.FindByClientMsgID(ctx, senderID, clientMsgID)
		if findErr != nil {
			return nil, fmt.Errorf("lookup duplicate message: %w", findErr)
		}
		if existing == nil {
			// 唯一索引报了冲突却查不到行：只可能是原行已被软删，
			// 此时按正常错误上报，不伪造一个 ack。
			return nil, fmt.Errorf("duplicate client_msg_id but original not found")
		}
		return s.buildSendResult(ctx, conv, existing, memberIDs, validMentions, true)
	}

	return s.buildSendResult(ctx, conv, msg, memberIDs, validMentions, false)
}

// buildSendResult 装配发送结果：mention_unread 打标 → 装载发送者署名 → 组装 SendResult。
//
// duplicate 为 true 时**跳过 mention_unread 打标** —— 第一次发送时已经打过了，
// 再打一次会把对方已读掉的 @ 红点重新点亮。其余装配照常，因为 ack 仍需要
// 发送者昵称与成员列表。
func (s *MessageService) buildSendResult(
	ctx context.Context,
	conv *model.Conversation,
	msg *model.Message,
	memberIDs []uuid.UUID,
	validMentions []uuid.UUID,
	duplicate bool,
) (*SendResult, error) {
	// mention_unread 打标：命中成员的会话面板红点
	if !duplicate && len(validMentions) > 0 {
		if err := s.convRepo.SetMentionUnread(ctx, msg.ConversationID, validMentions); err != nil {
			s.logger.Warn("set mention_unread failed", zap.Error(err))
		}
	}

	sender, err := s.userRepo.FindByID(ctx, msg.SenderID)
	if err != nil || sender == nil {
		return nil, fmt.Errorf("load sender: %w", err)
	}
	senderNickname := sender.Nickname

	// 群会话署名取本人群昵称（alias 非空时覆盖本名），与历史消息 COALESCE 投影保持一致
	if conv != nil && conv.Type == model.ConversationTypeGroup {
		if m, ok, err := s.convRepo.GetMember(ctx, msg.ConversationID, msg.SenderID); err != nil {
			s.logger.Warn("load sender alias failed", zap.Error(err))
		} else if ok && m.Alias != nil && *m.Alias != "" {
			senderNickname = *m.Alias
		}
	}

	return &SendResult{
		Message:          msg,
		SenderNickname:   senderNickname,
		SenderAvatarURL:  sender.AvatarURL,
		MemberIDs:        memberIDs,
		MentionedMembers: validMentions,
		Duplicate:        duplicate,
	}, nil
}

// textHitsModeration 判定文本是否命中敏感词并记日志，命中返回 true。
//
// 发送与编辑两条路径共用：若编辑不走这里，「先发干净文本 → 编辑成敏感词」
// 就能完全绕过内容审核。命中只打标不拦截，沿用既有「打标不阻塞」范式。
func (s *MessageService) textHitsModeration(messageType int16, contentJSON string, actorID uuid.UUID) bool {
	if s.moderation == nil || messageType != model.MessageTypeText {
		return false
	}
	var tc model.MessageContentText
	if err := json.Unmarshal([]byte(contentJSON), &tc); err != nil {
		return false
	}
	hit := s.moderation.Check(tc.Text)
	if hit == "" {
		return false
	}
	s.logger.Info("message flagged by moderation",
		zap.String("word", hit), zap.String("actor", actorID.String()))
	return true
}

// Forward 一次转发到多个目标会话：source 与所有 target 都必须是 actor 参与的会话。
//
// 逐个会话独立走 SendContent 骨架（含拉黑/@校验/seq 分配），任何一个失败立即回错、
// 已成功的目标已产生独立消息不做回滚（转发本身是"广播"语义，容忍部分成功由前端顺序发起时反馈）。
func (s *MessageService) Forward(
	ctx context.Context,
	actorID, sourceMsgID uuid.UUID,
	targetConvIDs []uuid.UUID,
) ([]*SendResult, error) {
	if len(targetConvIDs) == 0 {
		return nil, ErrForwardNoTarget
	}
	if len(targetConvIDs) > MaxForwardTargets {
		return nil, ErrForwardTooMany
	}

	src, err := s.msgRepo.FindByID(ctx, sourceMsgID)
	if err != nil {
		return nil, fmt.Errorf("load source message: %w", err)
	}
	if src == nil || src.Status != model.MessageStatusNormal {
		return nil, ErrMessageNotFound
	}
	// 系统消息不允许转发
	if src.MessageType == model.MessageTypeSystem {
		return nil, ErrMessageNotFound
	}
	// E2EE 密文换会话即不可解，转发出去只会是一条永久"无法解密"，入口直接拒绝
	if src.MessageType == model.MessageTypeE2EE {
		return nil, ErrForwardEncrypted
	}
	// actor 必须是 source 会话成员，且必须是每个 target 会话成员
	if ok, err := s.convRepo.IsMember(ctx, src.ConversationID, actorID); err != nil {
		return nil, err
	} else if !ok {
		return nil, ErrNotMember
	}
	for _, tid := range targetConvIDs {
		if ok, err := s.convRepo.IsMember(ctx, tid, actorID); err != nil {
			return nil, err
		} else if !ok {
			return nil, ErrForwardTargetInvalid
		}
	}

	results := make([]*SendResult, 0, len(targetConvIDs))
	for _, tid := range targetConvIDs {
		res, err := s.SendContent(ctx, actorID, tid, src.MessageType, src.Content, "", nil, nil)
		if err != nil {
			return results, err
		}
		results = append(results, res)
	}
	return results, nil
}

// GetHistory 校验成员身份后按 seq 降序分页取历史消息。
// 返回的切片仍为降序，由 handler/前端决定展示顺序。
// 成员行的 cleared_before_seq 作为下界：单侧清空后旧消息对本人不可见（对方不受影响）。
func (s *MessageService) GetHistory(
	ctx context.Context,
	userID, convID uuid.UUID,
	beforeSeq int64,
	limit int,
) ([]repository.MessageWithSender, error) {
	member, ok, err := s.convRepo.GetMember(ctx, convID, userID)
	if err != nil {
		return nil, fmt.Errorf("check membership: %w", err)
	}
	if !ok {
		return nil, ErrNotMember
	}

	if limit <= 0 || limit > 100 {
		limit = 30
	}
	messages, err := s.msgRepo.ListBefore(ctx, convID, beforeSeq, member.ClearedBeforeSeq, limit)
	if err != nil {
		return nil, err
	}
	s.backfillReactions(ctx, userID, messages)
	return messages, nil
}

// GetHistoryAfter 取 seq > afterSeq 的最早 limit 条消息（升序），供客户端补空洞。
//
// 成员校验、cleared_before_seq 水位、表情回应回填**全部与 GetHistory 同口径**
// （共用 historyQuery 与 backfillReactions），故两条路径不会漂移出越权差异。
func (s *MessageService) GetHistoryAfter(
	ctx context.Context,
	userID, convID uuid.UUID,
	afterSeq int64,
	limit int,
) ([]repository.MessageWithSender, error) {
	member, ok, err := s.convRepo.GetMember(ctx, convID, userID)
	if err != nil {
		return nil, fmt.Errorf("check membership: %w", err)
	}
	if !ok {
		return nil, ErrNotMember
	}

	if limit <= 0 || limit > 100 {
		limit = 30
	}
	messages, err := s.msgRepo.ListAfter(ctx, convID, afterSeq, member.ClearedBeforeSeq, limit)
	if err != nil {
		return nil, err
	}
	s.backfillReactions(ctx, userID, messages)
	return messages, nil
}

// backfillReactions 就地回填表情回应聚合（Mine 相对 userID）。
//
// 加载失败只记 warn 不返回错误：表情回应是附加信息，
// 拿不到时让整个历史拉取失败是不成比例的。
func (s *MessageService) backfillReactions(
	ctx context.Context,
	userID uuid.UUID,
	messages []repository.MessageWithSender,
) {
	if len(messages) == 0 {
		return
	}
	ids := make([]uuid.UUID, 0, len(messages))
	for _, m := range messages {
		ids = append(ids, m.ID)
	}
	aggs, err := s.reactionRepo.AggregateFor(ctx, ids, userID)
	if err != nil {
		s.logger.Warn("load reactions failed", zap.Error(err))
		return
	}
	for i := range messages {
		messages[i].Reactions = aggs[messages[i].ID]
	}
}

// ErrInvalidMediaType 相册 type 参数不在白名单内。
var ErrInvalidMediaType = errors.New("invalid media type")

// mediaTypeGroups 相册 type 参数 → 消息类型集合。
//
// 刻意不含 text(1)/system(6)/e2ee(7)：前两者没有对象可展示，E2EE 密文服务端无法解读
// （content 里没有 key），放进来只会得到点不开的空格子。
var mediaTypeGroups = map[string][]int16{
	"all": {
		model.MessageTypeImage, model.MessageTypeFile, model.MessageTypeVoice,
		model.MessageTypeVideo, model.MessageTypeSticker,
	},
	"image":   {model.MessageTypeImage},
	"file":    {model.MessageTypeFile},
	"voice":   {model.MessageTypeVoice},
	"video":   {model.MessageTypeVideo},
	"sticker": {model.MessageTypeSticker},
}

// MediaItemView 相册条目（handler 直接序列化的形状，omitempty 字段按消息类型填充）。
type MediaItemView struct {
	MessageID      uuid.UUID `json:"message_id"`
	Seq            int64     `json:"seq"`
	MessageType    int16     `json:"message_type"`
	SenderNickname string    `json:"sender_nickname"`
	CreatedAt      time.Time `json:"created_at"`
	Key            string    `json:"key"`
	ThumbKey       string    `json:"thumb_key,omitempty"`
	Name           string    `json:"name,omitempty"`
	Size           int64     `json:"size,omitempty"`
	Duration       int       `json:"duration,omitempty"`
	Width          int       `json:"width,omitempty"`
	Height         int       `json:"height,omitempty"`
	StickerID      string    `json:"sticker_id,omitempty"`
}

// GetMedia 拉取会话媒体相册：校验成员身份与 type 参数，按 seq 游标倒序分页。
//
// 可见性口径与 GetHistory 完全一致——成员才可读（否则 ErrNotMember），
// 并以成员行的 cleared_before_seq 为下界（单侧清空后旧媒体对本人不可见）。
// filter 不在 mediaTypeGroups 内时返回 ErrInvalidMediaType（handler 映射 400）。
func (s *MessageService) GetMedia(
	ctx context.Context,
	userID, convID uuid.UUID,
	filter string,
	beforeSeq int64,
	limit int,
) ([]MediaItemView, error) {
	member, ok, err := s.convRepo.GetMember(ctx, convID, userID)
	if err != nil {
		return nil, fmt.Errorf("check membership: %w", err)
	}
	if !ok {
		return nil, ErrNotMember
	}

	types, ok := mediaTypeGroups[filter]
	if !ok {
		return nil, ErrInvalidMediaType
	}
	if limit <= 0 || limit > 100 {
		limit = 30
	}

	rows, err := s.msgRepo.ListMedia(ctx, convID, types, beforeSeq, member.ClearedBeforeSeq, limit)
	if err != nil {
		return nil, fmt.Errorf("list media: %w", err)
	}

	items := make([]MediaItemView, 0, len(rows))
	for _, r := range rows {
		item := MediaItemView{
			MessageID:      r.ID,
			Seq:            r.Seq,
			MessageType:    r.MessageType,
			SenderNickname: r.SenderNickname,
			CreatedAt:      r.CreatedAt,
		}
		// content 是 jsonb 自由结构，按类型取字段而非按 struct 反序列化：
		// 一次遍历要同时处理 image/file/voice/video/sticker 五种形状。
		var content map[string]any
		if err := json.Unmarshal([]byte(r.Content), &content); err != nil {
			// 脏数据跳过而非整页失败：相册是浏览视图，单条坏 content 不该让整页 500。
			s.logger.Warn("media item has invalid content json",
				zap.String("message_id", r.ID.String()), zap.Error(err))
			continue
		}
		if k, _ := content["key"].(string); k != "" {
			item.Key = k
		}
		if tk, _ := content["thumb_key"].(string); tk != "" {
			item.ThumbKey = tk
		}
		if n, _ := content["name"].(string); n != "" {
			item.Name = n
		}
		// jsonb 数字经 encoding/json 一律落 float64，故先取 float64 再收窄
		if sz, _ := content["size"].(float64); sz > 0 {
			item.Size = int64(sz)
		}
		if d, _ := content["duration"].(float64); d > 0 {
			item.Duration = int(d)
		}
		if w, _ := content["width"].(float64); w > 0 {
			item.Width = int(w)
		}
		if h, _ := content["height"].(float64); h > 0 {
			item.Height = int(h)
		}
		// 局部变量不叫 s：那会遮蔽 *MessageService 接收者
		if sid, _ := content["sticker_id"].(string); sid != "" {
			item.StickerID = sid
		}
		items = append(items, item)
	}
	return items, nil
}

// ReadReceiptAudience 是共享同一接收者水位的账号集合，单聊省略聚合值。
type ReadReceiptAudience struct {
	UserIDs          []uuid.UUID
	OthersMinReadSeq *int64
}

// MarkReadResult 包含读者实际保存的进度与回执投递目标。
type MarkReadResult struct {
	Seq       int64
	Audiences []ReadReceiptAudience
}

// MarkRead 推进用户已读进度，并按当前成员计算每位接收者的回执水位。
func (s *MessageService) MarkRead(ctx context.Context, userID, convID uuid.UUID, seq int64) (*MarkReadResult, error) {
	ok, err := s.convRepo.IsMember(ctx, convID, userID)
	if err != nil {
		return nil, fmt.Errorf("check membership: %w", err)
	}
	if !ok {
		return nil, ErrNotMember
	}
	conv, err := s.convRepo.FindByID(ctx, convID)
	if err != nil {
		return nil, fmt.Errorf("load conversation: %w", err)
	}
	if conv == nil {
		return nil, ErrConversationNotFound
	}
	if seq < 0 || seq > conv.LastSeq {
		return nil, ErrInvalidReadSeq
	}

	if err := s.convRepo.UpdateLastReadSeq(ctx, convID, userID, seq); err != nil {
		return nil, fmt.Errorf("update read seq: %w", err)
	}
	// 推进提交后才取快照。并发的不同读者中，最后提交者能看见前面的推进。
	members, err := s.convRepo.MemberReadSeqs(ctx, convID)
	if err != nil {
		return nil, fmt.Errorf("load member read seqs: %w", err)
	}
	result := &MarkReadResult{Seq: -1}
	ids := make([]uuid.UUID, 0, len(members))
	for _, member := range members {
		ids = append(ids, member.UserID)
		if member.UserID == userID {
			result.Seq = member.LastReadSeq
		}
	}
	if result.Seq < 0 {
		return nil, ErrNotMember
	}
	if conv.Type != model.ConversationTypeGroup {
		result.Audiences = []ReadReceiptAudience{{UserIDs: ids}}
		return result, nil
	}

	// 只有排第一的接收者需要排除这一行。并列最低时第二行水位自然相等。
	othersForFirst := int64(0)
	if len(members) > 1 {
		othersForFirst = members[1].LastReadSeq
		result.Audiences = append(result.Audiences, ReadReceiptAudience{ids[1:], &members[0].LastReadSeq})
	}
	result.Audiences = append(result.Audiences, ReadReceiptAudience{ids[:1], &othersForFirst})
	return result, nil
}

// TypingTargets 校验成员身份，返回发送者昵称与会话成员（供推送 typing 事件）。
func (s *MessageService) TypingTargets(ctx context.Context, userID, convID uuid.UUID) (string, []uuid.UUID, error) {
	ok, err := s.convRepo.IsMember(ctx, convID, userID)
	if err != nil || !ok {
		return "", nil, ErrNotMember
	}

	user, err := s.userRepo.FindByID(ctx, userID)
	if err != nil || user == nil {
		return "", nil, fmt.Errorf("load user: %w", err)
	}

	memberIDs, err := s.convRepo.GetMemberIDs(ctx, convID)
	if err != nil {
		return "", nil, err
	}
	return user.Nickname, memberIDs, nil
}

// Recall 撤回消息：仅发送者本人、且在 RecallWindow 内可撤回。
//
// 已撤回的消息重复调用视为幂等成功（Idempotent=true，不再推送）。
func (s *MessageService) Recall(ctx context.Context, userID, messageID uuid.UUID) (*RecallResult, error) {
	msg, err := s.msgRepo.FindByID(ctx, messageID)
	if err != nil {
		return nil, fmt.Errorf("find message: %w", err)
	}
	if msg == nil {
		return nil, ErrMessageNotFound
	}
	if msg.SenderID != userID {
		return nil, ErrNotSender
	}

	// 已撤回：幂等返回，不重复推送。
	if msg.Status == model.MessageStatusRevoked {
		return &RecallResult{Message: msg, Idempotent: true}, nil
	}

	if time.Since(msg.CreatedAt) > RecallWindow {
		return nil, ErrRecallWindowExpired
	}

	flipped, err := s.msgRepo.Recall(ctx, messageID)
	if err != nil {
		return nil, fmt.Errorf("recall message: %w", err)
	}
	// 并发下已被撤回（flipped=false）同样按幂等处理，不推送。
	if !flipped {
		return &RecallResult{Message: msg, Idempotent: true}, nil
	}
	msg.Status = model.MessageStatusRevoked
	msg.Content = "{}"

	operator, err := s.userRepo.FindByID(ctx, userID)
	if err != nil || operator == nil {
		return nil, fmt.Errorf("load operator: %w", err)
	}

	memberIDs, err := s.convRepo.GetMemberIDs(ctx, msg.ConversationID)
	if err != nil {
		return nil, fmt.Errorf("load members: %w", err)
	}

	return &RecallResult{
		Message:          msg,
		OperatorNickname: operator.Nickname,
		MemberIDs:        memberIDs,
	}, nil
}

// ReactionResult 表情回应 toggle 结果，供 handler 组帧推送。
type ReactionResult struct {
	Message   *model.Message
	Emoji     string
	Count     int64
	Reacted   bool
	MemberIDs []uuid.UUID
}

// ToggleReaction 切换用户对消息的某个 emoji 回应（有则删、无则加）。
// 已撤回消息视同不存在（不可回应）。
func (s *MessageService) ToggleReaction(ctx context.Context, userID, messageID uuid.UUID, emoji string) (*ReactionResult, error) {
	emoji = strings.TrimSpace(emoji)
	if emoji == "" || len([]rune(emoji)) > 8 {
		return nil, ErrInvalidEmoji
	}

	msg, err := s.msgRepo.FindByID(ctx, messageID)
	if err != nil {
		return nil, fmt.Errorf("find message: %w", err)
	}
	if msg == nil || msg.Status != model.MessageStatusNormal {
		return nil, ErrMessageNotFound
	}

	ok, err := s.convRepo.IsMember(ctx, msg.ConversationID, userID)
	if err != nil {
		return nil, fmt.Errorf("check membership: %w", err)
	}
	if !ok {
		return nil, ErrNotMember
	}

	reacted, count, err := s.reactionRepo.Toggle(ctx, messageID, userID, emoji)
	if err != nil {
		return nil, fmt.Errorf("toggle reaction: %w", err)
	}

	memberIDs, err := s.convRepo.GetMemberIDs(ctx, msg.ConversationID)
	if err != nil {
		return nil, fmt.Errorf("load members: %w", err)
	}

	return &ReactionResult{
		Message:   msg,
		Emoji:     emoji,
		Count:     count,
		Reacted:   reacted,
		MemberIDs: memberIDs,
	}, nil
}

// MessageSearchResult 搜索结果 DTO，供 handler 层 JSON 序列化。
type MessageSearchResult struct {
	MessageID      uuid.UUID `json:"message_id"`
	ConversationID uuid.UUID `json:"conversation_id"`
	ConvName       string    `json:"conv_name"`
	SenderNickname string    `json:"sender_nickname"`
	Excerpt        string    `json:"excerpt"`
	CreatedAt      time.Time `json:"created_at"`
	Seq            int64     `json:"seq"`
	// MessageType 消息类型（对应 model.MessageType），前端据此分组与选图标。
	MessageType int16 `json:"message_type"`
	// FileName 图片/文件/视频的原始文件名；文本消息为空。
	FileName string `json:"file_name,omitempty"`
	// ObjectKey 对象键，用于出缩略图；文本消息为空。
	ObjectKey string `json:"object_key,omitempty"`
}

// Search 全文搜索消息，返回最多 limit 条按时间倒序的结果。
//
// types 非空时限定消息类型（前端的「文件/图片/视频/语音」筛选器），为空不过滤。
func (s *MessageService) Search(
	ctx context.Context,
	userID uuid.UUID,
	query string,
	convIDStr string,
	types []int16,
	beforeStr string,
	limit int,
) ([]MessageSearchResult, bool, error) {
	query = strings.TrimSpace(query)
	if query == "" {
		return nil, false, ErrSearchQueryEmpty
	}
	if limit <= 0 || limit > 50 {
		limit = 20
	}

	var convID *uuid.UUID
	if convIDStr != "" {
		id, err := uuid.Parse(convIDStr)
		if err != nil {
			return nil, false, fmt.Errorf("invalid conversation_id: %w", err)
		}
		convID = &id
	}

	var beforeTime *time.Time
	if beforeStr != "" {
		t, err := time.Parse(time.RFC3339, beforeStr)
		if err != nil {
			return nil, false, fmt.Errorf("invalid before timestamp: %w", err)
		}
		beforeTime = &t
	}

	rows, err := s.msgRepo.Search(ctx, userID, query, convID, types, beforeTime, limit+1)
	if err != nil {
		return nil, false, err
	}

	hasMore := len(rows) > limit
	if hasMore {
		rows = rows[:limit]
	}

	results := make([]MessageSearchResult, 0, len(rows))
	for _, row := range rows {
		var content struct {
			Text string `json:"text"`
			Name string `json:"name"`
			Key  string `json:"key"`
		}
		// 脏 content 不让整页失败：搜索是浏览视图，取不到字段就当空值。
		_ = json.Unmarshal([]byte(row.Content), &content)
		// 文件类消息没有 text，摘要退回文件名 —— 否则列表里是一行空白。
		raw := content.Text
		if raw == "" {
			raw = content.Name
		}
		excerpt := []rune(raw)
		if len(excerpt) > 120 {
			excerpt = append(excerpt[:120], []rune("…")...)
		}
		results = append(results, MessageSearchResult{
			MessageID:      row.ID,
			ConversationID: row.ConversationID,
			ConvName:       row.ConvName,
			SenderNickname: row.SenderNickname,
			Excerpt:        string(excerpt),
			CreatedAt:      row.CreatedAt,
			Seq:            row.Seq,
			MessageType:    row.MessageType,
			FileName:       content.Name,
			ObjectKey:      content.Key,
		})
	}
	return results, hasMore, nil
}
