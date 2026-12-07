/**
 * MSW Mock 接口处理器
 *
 * @description
 * 开发阶段拦截 API 请求返回模拟数据。
 * 覆盖场景：正常数据、空数据、错误数据、模拟延迟。
 *
 * 处理函数使用 MSW v2 的 http + HttpResponse API。
 *
 * @see https://mswjs.io/docs/
 */
import { http, HttpResponse, passthrough, delay } from "msw";
import { DEMO_FRIENDS, DEMO_MEMBERS, DEMO_MESSAGES } from "./demoData";
import type { ChatMessage, ChatMessageKind } from "../store/messageStore";
import { e2eeHandlers } from "./e2ee";

// ========================================
// Mock 数据
// ========================================

interface MockUser {
  id: string;
  nickname: string;
  avatar_url: string | null;
  email: string;
  short_id: number;
}

const MOCK_USER: MockUser = {
  id: "user_001",
  nickname: "元聊用户",
  avatar_url: null,
  email: "user@yuanchat.com",
  short_id: 10001,
};

// ========================================
// A8 认证补全链路的 Mock 常量与可变状态
// ========================================

/** 唯一被接受的验证码；其余一律回 auth.otpWrong 且不消耗验证码 */
const MOCK_OTP_CODE = "123456";
/** 该手机号用于演示 60 秒冷却分支 */
const MOCK_COOLDOWN_PHONE = "13800138001";
/** 该邮箱用于演示注册发码的 60 秒冷却分支 */
const MOCK_COOLDOWN_EMAIL = "cooldown@yuanchat.com";
/** 该邮箱用于演示「邮箱已被注册」分支 */
const MOCK_TAKEN_EMAIL = "taken@yuanchat.com";
const MOCK_RESET_TICKET = "mock-reset-ticket";
const MOCK_QR_TOKEN = "mock-qr-token";
/** 轮询密钥：只在建会话响应里给出，不进二维码内容 */
const MOCK_QR_POLL_SECRET = "mock-qr-poll-secret";
/** 会话存活秒数，与服务端 expires_in 同义（秒） */
const MOCK_QR_TTL_SECONDS = 120;

/** 票据是否已被消费，用于验证单次消费语义 */
let mockResetTicketUsed = false;
/** 轮询次数，驱动 pending → scanned → confirmed 的状态推进 */
let mockQrPollCount = 0;
/** 令牌是否已被取走，取走后会话即销毁（再轮询回 404） */
let mockQrTokensClaimed = false;
/** 扫码端是否已取消；canceled 是终态，会话仍在但轮询只回该状态 */
let mockQrCanceled = false;

// ========================================
// 辅助函数
// ========================================

function apiOk<T>(data: T) {
  return HttpResponse.json({ code: 0, message: "ok", data });
}

function apiError(code: number, message: string) {
  return HttpResponse.json({ code, message, data: null }, { status: code >= 500 ? 500 : 400 });
}

/**
 * 决定是否拦截当前请求：
 * - 后端可用时（localhost:8085 可达）→ 放行（passthrough）
 * - 后端不可用 → Mock 接管
 *
 * 注意：MSW passthrough 在 Service Worker 层面实现，
 * 这里直接返回 mock 数据即可。如果需要切换真实后端，
 * 将 VITE_ENABLE_MOCK=false 或直接关闭 MSW。
 */

// ========================================
// 贴纸 Mock 状态（进程内可变，模拟"收藏/删除立即生效"）
// ========================================

/** 贴纸 mock 数据形状（与 api/stickers.ts 的 StickerItem 对齐）。 */
interface MockSticker {
  id: string;
  object_key: string;
  width: number;
  height: number;
  /** 去重键，GET /stickers/mine 随收藏项返回。 */
  content_hash?: string;
}

/**
 * 生成一张可直接渲染的内联 SVG 贴纸。
 *
 * @remarks mock 模式下没有 MinIO，`/files/download-url` 返回 data URL 即可让
 *   `<img>` 真的出图——否则 StickerThumb/StickerImage 一律走 error 分支显示破图，
 *   E2E 也就没法验证"贴纸网格里有可点的贴纸"。
 */
function stickerDataUrl(key: string): string {
  // 由 key 派生色相，让不同贴纸在演示与截图里看起来不同
  let hash = 0;
  for (let i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) % 360;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" viewBox="0 0 96 96"><rect width="96" height="96" rx="12" fill="hsl(${hash}, 70%, 88%)"/><circle cx="36" cy="40" r="6" fill="hsl(${hash}, 60%, 30%)"/><circle cx="60" cy="40" r="6" fill="hsl(${hash}, 60%, 30%)"/><path d="M32 60 Q48 74 64 60" stroke="hsl(${hash}, 60%, 30%)" stroke-width="5" fill="none" stroke-linecap="round"/></svg>`;
  return "data:image/svg+xml;utf8," + encodeURIComponent(svg);
}

/**
 * 约 1 毫秒静音单声道 8kHz 8bit WAV 的 data URL（44 字节头 + 8 个静音采样，共 52 字节）。
 *
 * @remarks 供 mock 模式的语音/视频占位，使播放器能成功 decode 而不报错。
 *   刻意取最短长度：只为让 `<audio>`/`<video>` 走通 loadeddata，不承载可听内容。
 */
const SILENT_WAV_DATA_URL =
  "data:audio/wav;base64,UklGRiwAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQgAAACAgICAgICAgA==";

/**
 * 按对象 key 的后缀给出可用的 data URL。
 *
 * @remarks mock 模式没有 MinIO，此前对任何 key 都回内联 SVG，导致点播 demo
 *   语音/视频时 `<audio>`/`<video>` 拿到图片必然报错、toast「播放失败」。
 *   这里按后缀分派：音频给一段极短的静音 WAV，视频暂时也给静音音频
 *   （只为让播放器不报错，演示中不会有画面），其余仍给 SVG 贴纸。
 *   data URL 均为占位，不是真实媒体内容。
 */
function mockObjectDataUrl(key: string): string {
  const lower = key.toLowerCase();
  const isAudio =
    lower.indexOf(".webm") >= 0 ||
    lower.indexOf(".mp3") >= 0 ||
    lower.indexOf(".m4a") >= 0 ||
    lower.indexOf(".wav") >= 0;
  const isVideo = lower.indexOf(".mp4") >= 0 || lower.indexOf(".mov") >= 0;
  if (isAudio || isVideo) return SILENT_WAV_DATA_URL;
  return stickerDataUrl(key);
}

/** 官方表情包（唯一一个，8 张，与后端 seed 的规模一致）。 */
const MOCK_PACK_STICKERS: MockSticker[] = Array.from({ length: 8 }, (_, i) => ({
  id: "pack_sticker_" + (i + 1),
  object_key: "images/2026/08/0f5a1c00-000" + (i + 1) + ".svg",
  width: 96,
  height: 96,
}));

/**
 * 本人收藏（可被 POST/DELETE 改动；预置 2 张让"收藏 tab 非空"可测）。
 *
 * @remarks MSW browser 模式下 handler 在页面上下文求值，故这份状态随页面重载复位——
 *   E2E 各用例天然隔离，无需显式 reset 钩子。
 */
let mockMyStickers: MockSticker[] = [
  {
    id: "fav_sticker_1",
    object_key: "images/2026/08/beef0001-0001.svg",
    width: 96,
    height: 96,
    content_hash: "a".repeat(64),
  },
  {
    id: "fav_sticker_2",
    object_key: "images/2026/08/beef0001-0002.svg",
    width: 96,
    height: 96,
    content_hash: "b".repeat(64),
  },
];

// ========================================
// 收藏 Mock 状态（进程内可变，模拟「收藏/取消立即生效」）
// ========================================

/** 收藏条目 mock 形状（与 api/favorites.ts 的 FavoriteItem 对齐）。 */
interface MockFavorite {
  id: string;
  message_id: string;
  conversation_id: string;
  conv_name: string;
  sender_nickname: string;
  /** 1=文字 2=图片 3=文件 4=语音 */
  message_type: number;
  /** 与消息 content 同构的 JSON 字符串 */
  content: string;
  created_at: string;
}

/**
 * 预置收藏（文字/图片/文件/语音各一条，四个筛选 tab 都有内容可看）。
 *
 * @remarks 收藏端点此前没有 mock，请求会顺着兜底 passthrough 打到真实后端：
 *   后端在跑时 mock 模式的假 token 换回 401 → 触发强制刷新 → 仍 401 → 清登录态，
 *   于是「打开收藏页就被踢回登录页」。mock 模式必须自成闭环，不依赖后端在不在。
 */
let mockFavorites: MockFavorite[] = [
  {
    id: "fav_1",
    message_id: "msg_fav_0001",
    conversation_id: "1",
    conv_name: "产品研发群",
    sender_nickname: "张伟",
    message_type: 1,
    content: JSON.stringify({ text: "发布评审改到明早 9 点，记得提前十分钟到会议室。" }),
    created_at: "2026-08-20T09:02:00+08:00",
  },
  {
    id: "fav_2",
    message_id: "msg_fav_0002",
    conversation_id: "1",
    conv_name: "产品研发群",
    sender_nickname: "李四",
    message_type: 2,
    content: JSON.stringify({
      key: "images/2026/08/deadbeef-0002.png",
      width: 220,
      height: 140,
    }),
    created_at: "2026-08-19T15:40:00+08:00",
  },
  {
    id: "fav_3",
    message_id: "msg_fav_0003",
    conversation_id: "2",
    conv_name: "李四",
    sender_nickname: "李四",
    message_type: 3,
    content: JSON.stringify({ name: "需求评审记录.pdf", size: 402_311 }),
    created_at: "2026-08-18T11:05:00+08:00",
  },
  {
    id: "fav_4",
    message_id: "msg_fav_0004",
    conversation_id: "2",
    conv_name: "李四",
    sender_nickname: "李四",
    message_type: 4,
    content: JSON.stringify({ key: "audio/2026/08/deadbeef-0004.webm", duration: 6 }),
    created_at: "2026-08-17T20:12:00+08:00",
  },
];

/** 测试辅助：剥掉仅 mock 内部使用的 content_hash，保持响应形状与真实接口一致。 */
function toStickerDTO(s: MockSticker) {
  return { id: s.id, object_key: s.object_key, width: s.width, height: s.height };
}

// ========================================
// 表情商城 Mock 状态（商城/发布/编辑，进程内可变）
// ========================================

/** 商城表情包 mock 形状（字段与 service 层各 DTO 投影对齐）。 */
interface MockPack {
  id: string;
  name: string;
  cover_url: string | null;
  owner_name: string | null;
  is_official: boolean;
  /** 是否在商城公开（官方包恒可见；发布即公开，本 mock 无草稿态） */
  is_public: boolean;
  /** 相对 mock 用户的归属（is_owner 判定用） */
  published_by_me: boolean;
  flagged: boolean;
  taken_down: boolean;
  created_at: string;
  stickers: MockSticker[];
}

/**
 * 商城预置：官方包 + 24 个演示用户包。
 *
 * @remarks 24 个是为了让默认页大小 20 之下必然出现 next_cursor，
 *   E2E 能直接验证游标分页与「加载更多」。created_at 全部唯一且倒序生成，
 *   与服务端 created_at DESC + 游标语义一致。发布上限 20 也能自然触发：
 *   mock 用户从 0 个起发，连发 20 个后回 400 + 业务码 4003 `publish limit exceeded`。
 */
const MARKET_SEED_COUNT = 24;

/** 演示发布者昵称池（轮转取用，让商城列表看起来有多人发布） */
const MARKET_OWNERS = ["阿明", "阿珍", "小北", "柚子"];

function seedMarketPacks(): MockPack[] {
  const baseMs = Date.UTC(2026, 7, 30, 12, 0, 0); // 2026-08-30T12:00:00Z
  const packs: MockPack[] = [];
  for (let i = 0; i < MARKET_SEED_COUNT; i++) {
    const id = "pack_market_" + String(i + 1).padStart(2, "0");
    const stickers: MockSticker[] = Array.from({ length: 6 }, (_, j) => ({
      id: id + "_s" + (j + 1),
      object_key: "images/2026/07/beef0002-" + String(i + 1).padStart(2, "0") + (j + 1) + ".svg",
      width: 96,
      height: 96,
    }));
    packs.push({
      id,
      name: "演示表情包 " + (i + 1),
      cover_url: stickerDataUrl("cover-" + id),
      owner_name: MARKET_OWNERS[i % MARKET_OWNERS.length],
      is_official: false,
      is_public: true,
      published_by_me: false,
      flagged: false,
      taken_down: false,
      created_at: new Date(baseMs - i * 3600_000).toISOString(),
      stickers,
    });
  }
  return packs;
}

/**
 * 全量表情包（官方 + 商城演示 + 本人发布）。发布/删除直接改这份状态。
 *
 * @remarks MSW browser 模式下状态随页面重载复位，E2E 各用例天然隔离。
 */
let mockPacks: MockPack[] = [
  {
    id: "pack_official_1",
    name: "元聊小黄脸",
    cover_url: null,
    owner_name: null,
    is_official: true,
    is_public: true,
    published_by_me: false,
    flagged: false,
    taken_down: false,
    created_at: "2026-01-01T00:00:00Z",
    stickers: MOCK_PACK_STICKERS,
  },
  ...seedMarketPacks(),
];

/** 当前 mock 用户已添加的包 id（「已添加」角标与 GET /sticker-packs 的可见集） */
const mockAddedPackIds = new Set<string>();

/** 测试辅助：剥掉 mock 内部字段，投影成商城列表项（added 相对 mock 用户）。 */
function toMarketPackDTO(p: MockPack) {
  return {
    id: p.id,
    name: p.name,
    cover_url: p.cover_url,
    owner_name: p.owner_name,
    is_official: p.is_official,
    sticker_count: p.stickers.length,
    created_at: p.created_at,
    added: mockAddedPackIds.has(p.id),
  };
}

/** 投影成「我发布的」列表项。 */
function toMyPackDTO(p: MockPack) {
  return {
    id: p.id,
    name: p.name,
    cover_url: p.cover_url,
    owner_name: p.owner_name,
    is_official: p.is_official,
    sticker_count: p.stickers.length,
    created_at: p.created_at,
    is_owner: true,
  };
}

/** 投影成包详情响应（pack 元信息 + 全部贴纸 + added）。 */
function toPackDetailDTO(p: MockPack) {
  return {
    pack: {
      id: p.id,
      name: p.name,
      cover_url: p.cover_url,
      is_official: p.is_official,
      owner_name: p.owner_name,
      is_owner: p.published_by_me,
      flagged: p.flagged,
      sticker_count: p.stickers.length,
      created_at: p.created_at,
    },
    stickers: p.stickers.map(toStickerDTO),
    added: mockAddedPackIds.has(p.id),
  };
}

/** 按 created_at 倒序排的商城可见集（is_public || is_official，下架的排除）。 */
function visiblePacksByNewest(): MockPack[] {
  return mockPacks
    .filter((p) => !p.taken_down && (p.is_public || p.is_official))
    .sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
}

/**
 * 发布/追加贴纸的来源体校验：collection 校验收藏存在，upload 校验
 * images/ 锚定正则与 64 位十六进制 hash（与服务端同口径）。
 * 校验失败返回错误响应，成功返回要新建的贴纸行。
 */
// ========================================
// 媒体相册 Mock（由 DEMO_MESSAGES 过滤映射，与消息流同源）
// ========================================

/** 相册 type 参数 → 允许的消息 kind（与后端 message_type 白名单一致） */
const MEDIA_KINDS_BY_TYPE: Record<string, ChatMessageKind[]> = {
  all: ["image", "file", "voice", "video", "sticker"],
  image: ["image"],
  file: ["file"],
  voice: ["voice"],
  video: ["video"],
  sticker: ["sticker"],
};

/** 消息 kind → 后端 message_type */
const MEDIA_TYPE_BY_KIND: Record<string, 2 | 3 | 4 | 5 | 8> = {
  image: 2,
  file: 3,
  voice: 4,
  video: 5,
  sticker: 8,
};

/** 全部 kind → 后端 message_type（历史 DTO 用，比相册多出 text / system） */
const MOCK_MSG_TYPE_BY_KIND: Record<string, number> = {
  ...MEDIA_TYPE_BY_KIND,
  text: 1,
  system: 6,
};

/**
 * demo 文件/视频消息的字节数。
 *
 * @remarks 相册 DTO 的 `size` 是**字节数**，而 demo 数据里的 `file.size` / `video.size`
 *   是 "3.2 MB" 这类展示文案——直接 parseFloat 会把 3.2 当字节发出去（前端再格式化成 "3 B"）。
 *   故此处给出与展示文案自洽的真实字节数。
 */
const DEMO_MEDIA_BYTES: Record<string, number> = { file: 3355443, video: 2048000 };

/**
 * 通话房间快照（`GET /calls/:call_id`）。
 *
 * 字段与 `server/internal/handler/call.go` 的 `callRoomDTO` 对齐：给的是
 * `caller_id` 而非主叫完整资料。`conn_id` 在 `state=invited` 时为空串 ——
 * 前端 mesh 只对 `state=joined` 的成员建连，这个空串是分支覆盖的关键样本。
 */
const MOCK_CALL_ROOM = {
  call_id: "6f1c9c62-7f9a-4d7e-8f2b-1b0b1f2e3a41",
  conversation_id: "0a4c2f10-6f3d-4a58-9f77-2b0c9d1e4f52",
  media: "video",
  state: "ringing",
  caller_id: MOCK_USER.id,
  participants: [
    {
      user_id: MOCK_USER.id,
      conn_id: "b1e2c3d4-0000-4000-8000-000000000001",
      nickname: MOCK_USER.nickname,
      avatar_url: null,
      state: "joined",
    },
    {
      user_id: "5d0e2b8f-1c3a-4d92-8b7e-6f1a2c3d4e50",
      conn_id: "",
      nickname: "Bob",
      avatar_url: null,
      state: "invited",
    },
  ],
};

/** 相册条目 DTO（与 api/chat.ts 的 MediaItemDTO 同构，omitempty 语义靠 undefined 表达） */
interface MockMediaItem {
  message_id: string;
  seq: number;
  message_type: 2 | 3 | 4 | 5 | 8;
  sender_nickname: string;
  created_at: string;
  key?: string;
  thumb_key?: string;
  name?: string;
  size?: number;
  duration?: number;
  width?: number;
  height?: number;
  sticker_id?: string;
}

/** demo 消息 → 历史 DTO；content 按后端各类型的 JSON 形状序列化（见 ws/handler.go 的 buildContent） */
function toMockMessageDTO(m: ChatMessage): Record<string, unknown> {
  const contentOf = (): unknown => {
    if (m.kind === "image")
      return { key: m.image?.key, width: m.image?.width, height: m.image?.height, size: 102400 };
    if (m.kind === "file")
      return { key: m.file?.key, name: m.file?.name, size: DEMO_MEDIA_BYTES.file };
    if (m.kind === "voice") return { key: m.voice?.key, duration: m.voice?.seconds, size: 20480 };
    if (m.kind === "video")
      return {
        key: m.video?.key,
        thumb_key: m.video?.thumbKey,
        name: m.video?.name,
        size: DEMO_MEDIA_BYTES.video,
        duration: m.video?.duration,
        width: m.video?.width,
        height: m.video?.height,
      };
    if (m.kind === "sticker")
      return {
        sticker_id: m.sticker?.stickerId,
        key: m.sticker?.key,
        width: m.sticker?.width,
        height: m.sticker?.height,
      };
    return { text: m.text ?? "" };
  };
  return {
    id: m.id,
    conversation_id: m.conversationId,
    sender_id: m.isSelf ? MOCK_USER.id : (m.senderId ?? "peer_001"),
    seq: m.seq ?? 0,
    message_type: MOCK_MSG_TYPE_BY_KIND[m.kind] ?? 1,
    content: JSON.stringify(contentOf()),
    // 撤回样本在 demo 里用 recalled 标记，DTO 侧对应 status=2
    status: m.recalled ? 2 : 1,
    reply_to_id: m.replyToId ?? null,
    mentions: m.mentions ?? null,
    client_msg_id: m.clientMsgId ?? null,
    created_at: new Date(m.createdAtMs ?? Date.now()).toISOString(),
    edit_count: m.editCount ?? 0,
    sender_nickname: m.senderName ?? MOCK_USER.nickname,
    sender_avatar_url: null,
  };
}

/** demo 消息 → 相册条目；按类型只填该类型有的字段（无 key 的样本由调用方过滤掉） */
function toMockMediaItem(m: ChatMessage): MockMediaItem {
  const base = {
    message_id: m.id,
    seq: m.seq ?? 0,
    message_type: MEDIA_TYPE_BY_KIND[m.kind],
    sender_nickname: m.senderName ?? MOCK_USER.nickname,
    created_at: new Date(m.createdAtMs ?? Date.now()).toISOString(),
  };
  if (m.kind === "image") {
    return { ...base, key: m.image?.key, width: m.image?.width, height: m.image?.height };
  }
  if (m.kind === "file") {
    return { ...base, key: m.file?.key, name: m.file?.name, size: DEMO_MEDIA_BYTES.file };
  }
  if (m.kind === "voice") {
    return { ...base, key: m.voice?.key, duration: m.voice?.seconds };
  }
  if (m.kind === "video") {
    return {
      ...base,
      key: m.video?.key,
      thumb_key: m.video?.thumbKey,
      name: m.video?.name,
      size: DEMO_MEDIA_BYTES.video,
      duration: m.video?.duration,
      width: m.video?.width,
      height: m.video?.height,
    };
  }
  return {
    ...base,
    key: m.sticker?.key,
    sticker_id: m.sticker?.stickerId,
    width: m.sticker?.width,
    height: m.sticker?.height,
  };
}

function resolveSource(src: {
  source?: string;
  sticker_id?: string;
  object_key?: string;
  width?: number;
  height?: number;
  content_hash?: string;
}): { ok: true; sticker: MockSticker } | { ok: false; response: ReturnType<typeof apiError> } {
  if (src.source === "collection") {
    const fav = mockMyStickers.find((s) => s.id === src.sticker_id);
    if (!fav) return { ok: false, response: apiError(40401, "sticker not found") };
    return {
      ok: true,
      sticker: {
        id: "pk_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8),
        object_key: fav.object_key,
        width: fav.width,
        height: fav.height,
      },
    };
  }
  if (src.source === "upload") {
    const KEY_RE = /^images\/[0-9]{4}\/[0-9]{2}\/[0-9a-f-]+\.[a-z0-9]+$/;
    if (!src.object_key || !KEY_RE.test(src.object_key)) {
      return { ok: false, response: apiError(40011, "invalid object key") };
    }
    if (!src.content_hash || !/^[0-9a-f]{64}$/.test(src.content_hash)) {
      return { ok: false, response: apiError(40012, "invalid content hash") };
    }
    if (!src.width || !src.height || src.width <= 0 || src.height <= 0) {
      return { ok: false, response: apiError(40013, "invalid size") };
    }
    return {
      ok: true,
      sticker: {
        id: "pk_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8),
        object_key: src.object_key,
        width: src.width,
        height: src.height,
      },
    };
  }
  return { ok: false, response: apiError(400, "invalid sticker source") };
}

// ========================================
// 朋友圈 Mock 数据
// ========================================

/** 帖子媒体项（与后端 `model.MomentMediaItem` 的 json 形状一致） */
interface MockMomentMedia {
  key: string;
  thumb_key?: string;
  duration?: number;
  w: number;
  h: number;
}

interface MockMomentUser {
  id: string;
  nickname: string;
  avatar_url: string;
  status_emoji: string;
}

const MOCK_MOMENT_SELF: MockMomentUser = {
  id: MOCK_USER.id,
  nickname: MOCK_USER.nickname,
  avatar_url: "",
  status_emoji: "🌊",
};

const MOCK_MOMENT_FRIEND: MockMomentUser = {
  id: "user_002",
  nickname: "李四",
  avatar_url: "",
  status_emoji: "",
};

/** 一条最小形态的帖子（纯文本、无互动），媒体与可见性由调用方覆盖 */
function mockMomentPost(id: string, content: string) {
  return {
    id,
    user: MOCK_MOMENT_SELF,
    content,
    media_kind: 0,
    media: [] as MockMomentMedia[],
    visibility: 0,
    like_count: 0,
    liked_by_me: false,
    likes: [] as MockMomentUser[],
    comments: [] as {
      id: string;
      user: MockMomentUser;
      reply_to_user: MockMomentUser | null;
      content: string;
      created_at: string;
    }[],
    created_at: new Date().toISOString(),
    deletable: true,
  };
}

/** 演示信息流：纯文本 + 单图 + 九图，覆盖三种媒体网格分支 */
const MOCK_MOMENT_POSTS = [
  {
    ...mockMomentPost("moment_001", "今天天气很好，适合出门走走。"),
    like_count: 2,
    liked_by_me: true,
    likes: [MOCK_MOMENT_SELF, MOCK_MOMENT_FRIEND],
    comments: [
      {
        id: "moment_comment_001",
        user: MOCK_MOMENT_FRIEND,
        reply_to_user: null,
        content: "确实不错",
        created_at: new Date().toISOString(),
      },
    ],
  },
  {
    ...mockMomentPost("moment_002", "随手一拍。"),
    user: MOCK_MOMENT_FRIEND,
    deletable: false,
    media_kind: 1,
    media: [{ key: "images/2026/09/moment-single.svg", w: 1200, h: 900 }],
  },
  {
    ...mockMomentPost("moment_003", "周末出游九连拍。"),
    media_kind: 1,
    media: Array.from({ length: 9 }, (_, i) => ({
      key: "images/2026/09/moment-grid-" + (i + 1) + ".svg",
      w: 800,
      h: 800,
    })),
  },
];

/** 演示互动消息：一条未读评论 + 一条已读点赞 */
const MOCK_MOMENT_ACTIVITIES = [
  {
    id: "moment_activity_001",
    kind: 2,
    post_id: "moment_001",
    actor: MOCK_MOMENT_FRIEND,
    comment_preview: "确实不错",
    post_preview: "今天天气很好，适合出门走走。",
    post_thumb_key: "",
    read: false,
    created_at: new Date().toISOString(),
  },
  {
    id: "moment_activity_002",
    kind: 1,
    post_id: "moment_003",
    actor: MOCK_MOMENT_FRIEND,
    comment_preview: "",
    post_preview: "周末出游九连拍。",
    post_thumb_key: "images/2026/09/moment-grid-1.svg",
    read: true,
    created_at: new Date().toISOString(),
  },
];

// ========================================
// 处理器
// ========================================

/** 对外类型名 → message_type，与后端 handler 的 searchTypeNames 同构 */
const SEARCH_TYPE_IDS: Record<string, number> = {
  text: 1,
  image: 2,
  file: 3,
  voice: 4,
  video: 5,
  sticker: 8,
};

/**
 * 搜索结果 mock：至少覆盖 text / file / image 三类。
 * image 带 object_key，让缩略图那条路径也在 mock 覆盖之内。
 */
const MOCK_SEARCH_RESULTS = [
  {
    message_id: "msg_search_1",
    conversation_id: "conv_001",
    conv_name: "产品讨论组",
    sender_nickname: "李明",
    excerpt: "季度报告写完了，下午发群里",
    created_at: "2026-10-10T08:30:00Z",
    seq: 128,
    message_type: 1,
  },
  {
    message_id: "msg_search_2",
    conversation_id: "conv_001",
    conv_name: "产品讨论组",
    sender_nickname: "王芳",
    excerpt: "季度财报.xlsx",
    created_at: "2026-10-09T14:05:00Z",
    seq: 115,
    message_type: 3,
    file_name: "季度财报.xlsx",
    object_key: "files/2026/10/季度财报.xlsx",
  },
  {
    message_id: "msg_search_3",
    conversation_id: "conv_002",
    conv_name: "张伟",
    sender_nickname: "张伟",
    excerpt: "报告封面.png",
    created_at: "2026-10-08T03:12:00Z",
    seq: 42,
    message_type: 2,
    file_name: "报告封面.png",
    object_key: "images/2026/10/cover.png",
  },
];

/** 各领域开发与 CI 网络替身；保险库门禁仍使用正式实现。 */
interface MockDraft {
  member_id: string;
  revision: number;
  text: string;
  cloud_allowed: boolean;
  mutation_id?: string;
}

const mockDrafts = new Map<string, MockDraft>();

/** 草稿四态仅测试环境可选，默认始终从已保存版本开始。 */
async function draftScenario(request: Request, id: string) {
  const scenario = new URL(request.url).searchParams.get("scenario");
  if (scenario === "slow") await delay(1000);
  const key = (request.headers.get("Authorization") ?? "") + "\n" + id;
  const empty: MockDraft = {
    member_id: "member-" + id,
    revision: 0,
    text: "",
    cloud_allowed: true,
  };
  const draft = scenario === "empty" ? empty : (mockDrafts.get(key) ?? empty);
  return { key, draft, error: scenario === "error" };
}

export const handlers = [
  ...e2eeHandlers,
  // --------------------------------------------------
  // 认证 — 登录
  // POST /api/v1/auth/login
  // 请求体：{ account: string; password: string }
  // --------------------------------------------------
  http.post("http://localhost:8085/api/v1/auth/login", async ({ request }) => {
    await delay(600); // 模拟网络延迟
    const body = (await request.json()) as { account?: string; password?: string };

    // 参数校验
    if (!body.account || body.account.trim().length < 3) {
      return apiError(40001, "账号长度至少 3 位");
    }
    if (!body.password || body.password.length < 6) {
      return apiError(40002, "密码长度至少 6 位");
    }

    // 演示：错误的密码
    // "wrong" — 短密码，走客户端校验
    // "Wrong@1234" — 满足客户端校验但服务端返回认证失败
    if (body.password === "wrong" || body.password === "Wrong@1234") {
      return apiError(40101, "账号或密码错误");
    }

    return apiOk({
      user: {
        ...MOCK_USER,
        nickname: body.account, // 用账号作为昵称
      },
      access_token: "mock_access_token_" + Date.now(),
      refresh_token: "mock_refresh_token_" + Date.now(),
      expires_in: 900, // 15 分钟
    });
  }),

  // --------------------------------------------------
  // 认证 — 注册发码
  // POST /api/v1/auth/register/otp
  // 正常 → 204 空体；空/非法邮箱 → 400；冷却邮箱 → 429；delay 给加载态
  // --------------------------------------------------
  http.post("http://localhost:8085/api/v1/auth/register/otp", async ({ request }) => {
    await delay(300);
    const body = (await request.json()) as { email?: string };

    if (!body.email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email)) {
      return apiError(400, "auth.emailInvalid");
    }
    // 同邮箱 60 秒冷却：真实后端按 Redis 键判，mock 用固定邮箱演示该分支
    if (body.email === MOCK_COOLDOWN_EMAIL) {
      return HttpResponse.json({ code: 429, message: "auth.otpCooldown" }, { status: 429 });
    }
    return new HttpResponse(null, { status: 204 });
  }),

  // --------------------------------------------------
  // 认证 — 注册
  // POST /api/v1/auth/register
  // 邮箱 + 6 位验证码 + 密码 + 昵称必填，没有手机号字段；
  // 码错 → 400 auth.otpWrong，邮箱已占用 → 409 auth.accountTaken
  // --------------------------------------------------
  http.post("http://localhost:8085/api/v1/auth/register", async ({ request }) => {
    await delay(800);
    const body = (await request.json()) as {
      email?: string;
      code?: string;
      password?: string;
      nickname?: string;
    };

    if (!body.email || !body.password || !body.nickname) {
      return apiError(400, "auth.registerFailed");
    }
    if (!body.code) {
      return apiError(400, "auth.otpRequired");
    }
    if (body.code !== MOCK_OTP_CODE) {
      return apiError(400, "auth.otpWrong");
    }
    if (body.email === MOCK_TAKEN_EMAIL) {
      return HttpResponse.json({ code: 409, message: "auth.accountTaken" }, { status: 409 });
    }

    return apiOk({
      user: {
        ...MOCK_USER,
        id: "user_" + Date.now(),
        email: body.email,
        nickname: body.nickname,
      },
      access_token: "mock_access_token_" + Date.now(),
      refresh_token: "mock_refresh_token_" + Date.now(),
      expires_in: 900,
    });
  }),

  // --------------------------------------------------
  // 认证 — 登出
  // POST /api/v1/auth/logout
  // --------------------------------------------------
  http.post("http://localhost:8085/api/v1/auth/logout", async () => {
    await delay(300);
    return apiOk({ message: "logged out" });
  }),

  // --------------------------------------------------
  // 会话 — 清空聊天记录（单侧软清空）
  http.get("http://localhost:8085/api/v1/conversations/:id/draft", async ({ params, request }) => {
    const { draft, error } = await draftScenario(request, String(params.id));
    return error ? apiError(500, "mock draft unavailable") : apiOk(draft);
  }),
  http.put("http://localhost:8085/api/v1/conversations/:id/draft", async ({ params, request }) => {
    const { key, draft, error } = await draftScenario(request, String(params.id));
    if (error) return apiError(500, "mock draft unavailable");
    const body = (await request.json()) as {
      member_id: string;
      expected_revision: number;
      text: string;
      mutation_id?: string;
    };
    if (typeof body?.text !== "string") return apiError(400, "invalid draft");
    if (body.member_id !== draft.member_id || body.expected_revision !== draft.revision) {
      return HttpResponse.json({ code: 409, message: "draft revision conflict" }, { status: 409 });
    }
    const saved = {
      ...draft,
      revision: draft.revision + 1,
      text: body.text,
      mutation_id: body.mutation_id,
    };
    mockDrafts.set(key, saved);
    return apiOk(saved);
  }),

  // DELETE /api/v1/conversations/:id/messages
  // --------------------------------------------------
  http.delete("http://localhost:8085/api/v1/conversations/:id/messages", async () => {
    await delay(200);
    return apiOk({});
  }),

  // --------------------------------------------------
  // 会话 — 消息历史（双向游标：before_seq 往前翻、after_seq 往后补）
  // GET /api/v1/conversations/:id/messages?before_seq=&after_seq=&limit=
  //
  // 两个游标与后端同口径**互斥**：两者都 > 0 时回 400，避免前端在 mock 下
  // 写出真实后端会拒的调用。走哪个分支看「after_seq 是否出现」而非值是否 > 0 ——
  // 断线补齐首次会带 after_seq=0（从头补），那是合法请求。
  // --------------------------------------------------
  http.get(
    "http://localhost:8085/api/v1/conversations/:id/messages",
    async ({ params, request }) => {
      // 300ms 延迟：让骨架屏（加载态）在演示与 E2E 里真的能看见
      await delay(300);
      const url = new URL(request.url);
      // ?error=1 仅 mock 支持，供错误态+重试联调（真实后端会忽略该参数）
      if (url.searchParams.get("error") === "1") {
        return apiError(500, "history load failed");
      }
      const hasAfter = url.searchParams.get("after_seq") !== null;
      const beforeSeq = Number(url.searchParams.get("before_seq") ?? "0") || 0;
      const afterSeq = Number(url.searchParams.get("after_seq") ?? "0") || 0;
      if (beforeSeq > 0 && afterSeq > 0) {
        return apiError(400, "before_seq and after_seq are mutually exclusive");
      }
      const limit = Math.min(100, Number(url.searchParams.get("limit") ?? "30") || 30);
      // 未知会话自然落空数组，即「空态」样本
      const source = DEMO_MESSAGES[String(params.id)] ?? [];

      if (hasAfter) {
        const all = source
          .filter((m) => (m.seq ?? 0) > afterSeq)
          .sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
        const page = all.slice(0, limit);
        // has_more 与后端同口径：满页即视为「同方向上可能还有」（见 handler/message.go 的 History）
        return apiOk({ messages: page.map(toMockMessageDTO), has_more: page.length === limit });
      }

      const all = source
        .filter((m) => beforeSeq <= 0 || (m.seq ?? 0) < beforeSeq)
        .sort((a, b) => (b.seq ?? 0) - (a.seq ?? 0));
      const page = all.slice(0, limit);
      return apiOk({ messages: page.map(toMockMessageDTO), has_more: page.length === limit });
    },
  ),

  // --------------------------------------------------
  // 会话 — 媒体相册（按类型聚合，seq 降序）
  // GET /api/v1/conversations/:id/media?type=&before_seq=&limit=
  // --------------------------------------------------
  http.get("http://localhost:8085/api/v1/conversations/:id/media", async ({ params, request }) => {
    // 300ms 延迟：让骨架屏（加载态）在演示与 E2E 里真的能看见
    await delay(300);
    const url = new URL(request.url);
    // ?error=1 仅 mock 支持，供错误态+重试联调（真实后端会忽略该参数）
    if (url.searchParams.get("error") === "1") {
      return apiError(500, "media load failed");
    }
    const type = url.searchParams.get("type") ?? "all";
    const kinds = MEDIA_KINDS_BY_TYPE[type];
    // 非白名单 type 与后端同口径回 400，避免前端在 mock 下写出真实后端会拒的调用
    if (!kinds) return apiError(400, "invalid media type");

    const beforeSeq = Number(url.searchParams.get("before_seq") ?? "0") || 0;
    const limit = Math.min(100, Number(url.searchParams.get("limit") ?? "30") || 30);
    const source = DEMO_MESSAGES[String(params.id)] ?? [];
    const all = source
      .filter((m) => kinds.indexOf(m.kind) >= 0)
      .map(toMockMediaItem)
      // 无对象 key 的样本（历史遗留 demo 条目）不构成媒体，签不出下载 URL
      .filter((i) => !!i.key)
      .filter((i) => beforeSeq <= 0 || i.seq < beforeSeq)
      .sort((a, b) => b.seq - a.seq);
    const page = all.slice(0, limit);
    // has_more 与后端同口径：满页即视为「可能还有更早的」（见 handler/message.go 的 Media）
    return apiOk({ items: page, has_more: page.length === limit });
  }),

  // --------------------------------------------------
  // 会话 — 群成员列表
  // GET /api/v1/conversations/:id/members
  //
  // 成员表是「群通话选人」与详情页头像墙的数据源。给 5 个人（含自己）是为了
  // 让 mesh 上限 4 人（= 自己 + 3 名受邀人）这条前置拦截在 mock 下也能走到：
  // 排除自己后剩 4 个候选，选满 3 个后第 4 个必须点不动。
  // --------------------------------------------------
  http.get("http://localhost:8085/api/v1/conversations/:id/members", async () => {
    await delay(150);
    return apiOk({ members: DEMO_MEMBERS });
  }),

  // --------------------------------------------------
  // 会话 — 更新群公告（管理员，空串清除）
  // PATCH /api/v1/conversations/:id/announcement
  // --------------------------------------------------
  http.patch("http://localhost:8085/api/v1/conversations/:id/announcement", async ({ request }) => {
    await delay(200);
    const body = (await request.json()) as { announcement?: string | null };
    return apiOk({ announcement: body.announcement ?? null });
  }),

  // --------------------------------------------------
  // 会话 — 设置本人群昵称（空串清除）
  // PUT /api/v1/conversations/:id/my-alias
  // --------------------------------------------------
  http.put("http://localhost:8085/api/v1/conversations/:id/my-alias", async ({ request }) => {
    await delay(200);
    const body = (await request.json()) as { alias?: string };
    return apiOk({ alias: body.alias ?? "" });
  }),

  // --------------------------------------------------
  // 用户 — 公开资料（点消息头像弹出的资料卡按 id 现拉）
  // GET /api/v1/users/:id
  // 好友表里找不到时也返回一份占位资料：群里的陌生人同样要能看
  // --------------------------------------------------
  http.get("http://localhost:8085/api/v1/users/:id", async ({ params }) => {
    await delay(150);
    const id = String(params.id);
    const friend = DEMO_FRIENDS.find((f) => f.id === id);
    return apiOk({
      id,
      nickname: friend?.nickname ?? MOCK_USER.nickname,
      avatar_url: friend?.avatarUrl ?? null,
      short_id: friend?.shortId ?? MOCK_USER.short_id,
      bio: "这是 mock 模式下的个性签名",
      gender: 0,
    });
  }),

  // --------------------------------------------------
  // 消息 — 编辑正文（四态：正常 / 窗口过期 / 次数超限 / 延迟）
  // PATCH /api/v1/messages/:id
  // --------------------------------------------------
  http.patch("http://localhost:8085/api/v1/messages/:id", async ({ request }) => {
    await delay(200);
    const url = new URL(request.url);
    // ?error= 仅 mock 支持，供错误态联调（真实后端忽略该参数）
    const err = url.searchParams.get("error");
    if (err === "window") return apiError(4032, "edit window expired");
    if (err === "limit") return apiError(4033, "edit limit exceeded");
    const body = (await request.json()) as { text?: string };
    if (!body.text || body.text.trim() === "") return apiError(4004, "message not editable");
    return apiOk({ edited_at: new Date().toISOString(), edit_count: 1 });
  }),

  // --------------------------------------------------
  // 消息 — 编辑历史（四态：正常 / 空 / 错误 / 延迟）
  // GET /api/v1/messages/:id/edits
  // --------------------------------------------------
  http.get("http://localhost:8085/api/v1/messages/:id/edits", async ({ request }) => {
    // 300ms 延迟：让骨架屏在演示与 E2E 里真的能看见
    await delay(300);
    const url = new URL(request.url);
    if (url.searchParams.get("error") === "1") return apiError(500, "load edit history failed");
    if (url.searchParams.get("empty") === "1") return apiOk({ versions: [] });
    return apiOk({
      versions: [
        { version: 1, text: "最初发出的版本", edited_at: "2026-09-05T09:58:00Z" },
        { version: 2, text: "第一次修改", edited_at: "2026-09-05T09:59:00Z" },
        { version: 3, text: "当前版本", edited_at: "2026-09-05T10:00:00Z", current: true },
      ],
    });
  }),

  // --------------------------------------------------
  // 消息 — 撤回（此前缺失 mock，随编辑功能一并补上）
  // POST /api/v1/messages/:id/recall
  // --------------------------------------------------
  http.post("http://localhost:8085/api/v1/messages/:id/recall", async ({ request }) => {
    await delay(150);
    if (new URL(request.url).searchParams.get("error") === "expired") {
      return apiError(4031, "recall window expired");
    }
    return apiOk({ message: "recalled" });
  }),

  // --------------------------------------------------
  // 通话 — ICE 服务器凭据
  // GET /api/v1/calls/ice-servers（?empty=1 无中继 / ?error=1 签发失败）
  // --------------------------------------------------
  http.get("http://localhost:8085/api/v1/calls/ice-servers", async ({ request }) => {
    // 150ms 延迟：通话界面「连接中…」这一态在演示里要真的出现
    await delay(150);
    const url = new URL(request.url);
    if (url.searchParams.get("error") === "1") return apiError(500, "sign turn credential failed");
    // 空态 = TURN 未部署（turn.enabled=false）：只给 STUN，同网段仍可通
    if (url.searchParams.get("empty") === "1") {
      return apiOk({ ice_servers: [{ urls: ["stun:localhost:3478"] }], ttl: 3600 });
    }
    return apiOk({
      ice_servers: [
        { urls: ["stun:localhost:3478"] },
        {
          urls: ["turn:localhost:3478?transport=udp", "turn:localhost:3478?transport=tcp"],
          username: "1757142000:" + MOCK_USER.id,
          credential: "bW9jay1obWFjLXNoYTEtY3JlZGVudGlhbA==",
        },
      ],
      ttl: 3600,
    });
  }),

  // --------------------------------------------------
  // 通话 — 房间快照（桌面通话窗口启动时拉）
  // GET /api/v1/calls/:callId（callId=missing 已终结 / ?error=1 服务端故障）
  // --------------------------------------------------
  http.get("http://localhost:8085/api/v1/calls/:callId", async ({ params, request }) => {
    await delay(150);
    if (new URL(request.url).searchParams.get("error") === "1") {
      return apiError(500, "load call room failed");
    }
    // 房间已终结：通话窗口须据此自行关闭，而不是停在空界面
    if (params.callId === "missing") return apiError(404, "call not found");
    return apiOk({ ...MOCK_CALL_ROOM, call_id: String(params.callId) });
  }),

  // --------------------------------------------------
  // 文件 — 换取下载 URL（mock 模式无 MinIO，直接给 data URL）
  // GET /api/v1/files/download-url?key=...[&name=...]
  //
  // name 是「按附件下载」的原始文件名。mock 下 data URL 带不了
  // Content-Disposition，照样只回 URL —— 这里存在只为让带 name 的请求不报 400。
  // --------------------------------------------------
  http.get("http://localhost:8085/api/v1/files/download-url", ({ request }) => {
    const key = new URL(request.url).searchParams.get("key") ?? "";
    if (!key) return apiError(40010, "key required");
    return apiOk({ url: mockObjectDataUrl(key), expires_in: 3600 });
  }),

  // --------------------------------------------------
  // 贴纸 — 本人收藏列表
  // GET /api/v1/stickers/mine
  // --------------------------------------------------
  http.get("http://localhost:8085/api/v1/stickers/mine", async () => {
    await delay(150);
    return apiOk({
      stickers: mockMyStickers.map((sticker) => ({
        ...toStickerDTO(sticker),
        content_hash: sticker.content_hash,
      })),
      has_more: false,
    });
  }),

  // --------------------------------------------------
  // 贴纸 — 收藏一张（按 content_hash 幂等，与后端 ON CONFLICT 语义一致）
  // POST /api/v1/stickers
  // --------------------------------------------------
  http.post("http://localhost:8085/api/v1/stickers", async ({ request }) => {
    await delay(200);
    const body = (await request.json()) as {
      object_key?: string;
      width?: number;
      height?: number;
      content_hash?: string;
    };
    // 与服务端同口径的形态校验：key 锚定正则、hash 必须是 64 位小写十六进制、宽高为正
    // 与服务端 handler/file.go 的锚定正则同形（贴纸只收 images/ 前缀）
    const KEY_RE = /^images\/[0-9]{4}\/[0-9]{2}\/[0-9a-f-]+\.[a-z0-9]+$/;
    if (!body.object_key || !KEY_RE.test(body.object_key)) {
      return apiError(40011, "invalid object key");
    }
    if (!body.content_hash || !/^[0-9a-f]{64}$/.test(body.content_hash)) {
      return apiError(40012, "invalid content hash");
    }
    if (!body.width || !body.height || body.width <= 0 || body.height <= 0) {
      return apiError(40013, "invalid size");
    }
    const existing = mockMyStickers.find((s) => s.content_hash === body.content_hash);
    if (existing) return apiOk(toStickerDTO(existing));
    if (mockMyStickers.length >= 500) return apiError(409, "too many favorited stickers");

    const created: MockSticker = {
      id: "fav_sticker_" + (mockMyStickers.length + 1) + "_" + Date.now(),
      object_key: body.object_key,
      width: body.width,
      height: body.height,
      content_hash: body.content_hash,
    };
    mockMyStickers = [created].concat(mockMyStickers);
    return apiOk(toStickerDTO(created));
  }),

  // --------------------------------------------------
  // 贴纸 — 取消收藏（不存在回 404，与服务端 RowsAffected==0 的口径一致）
  // DELETE /api/v1/stickers/:id
  // --------------------------------------------------
  http.delete("http://localhost:8085/api/v1/stickers/:id", async ({ params }) => {
    await delay(150);
    const id = String(params.id);
    if (!mockMyStickers.some((s) => s.id === id)) return apiError(40401, "sticker not found");
    mockMyStickers = mockMyStickers.filter((s) => s.id !== id);
    return apiOk({ message: "removed" });
  }),

  // 全局搜索首次打开会拉好友列表；四态复用已有 scenario 约定，禁止穿透真实后端。
  http.get("http://localhost:8085/api/v1/contacts", async ({ request }) => {
    const scenario = new URL(request.url).searchParams.get("scenario");
    if (scenario === "error") return apiError(500, "mock contacts error");
    await delay(scenario === "slow" ? 2000 : 150);
    const friends =
      scenario === "empty"
        ? []
        : DEMO_FRIENDS.map((friend) => ({
            user_id: friend.id,
            nickname: friend.nickname,
            avatar_url: friend.avatarUrl,
            short_id: friend.shortId,
            conversation_id: friend.conversationId,
          }));
    return apiOk({ friends });
  }),

  // --------------------------------------------------
  // 消息搜索 — 全局 / 会话内，带类型筛选
  // GET /api/v1/messages/search
  //
  // 四态开关走关键词，不另开 query 参数：命令面板只有一个输入框，
  // 用关键词触发才测得到真实链路。
  //   正常 → 任意关键词；空 → 含 "nomatch"；错误 → 含 "boom"；加载 → 含 "slow"
  // --------------------------------------------------
  http.get("http://localhost:8085/api/v1/messages/search", async ({ request }) => {
    const qs = new URL(request.url).searchParams;
    const q = (qs.get("q") ?? "").trim();
    if (!q) return apiError(400, "q is required");
    const types = (qs.get("types") ?? "").split(",").filter(Boolean);

    if (q.includes("boom")) return apiError(500, "search failed");
    if (q.includes("slow")) await delay(1500);
    else await delay(150);
    if (q.includes("nomatch")) return apiOk({ results: [], has_more: false });

    // 未知类型与服务端同口径返 400，否则前端以为筛选生效了。
    // 这里传 400 而不是 4xxxx 业务码：apiError 用业务码挑 HTTP 状态，
    // 五位业务码会被判成 >= 500 而映射到 HTTP 500（本文件既有的坑）。
    const unknown = types.find((t) => !(t in SEARCH_TYPE_IDS));
    if (unknown) return apiError(400, "unknown message type: " + unknown);

    const wanted = new Set(types.map((t) => SEARCH_TYPE_IDS[t]));
    // 会话范围与类型同时收敛，避免用全局夹具制造会话内搜索的假阳性。
    const conversationId = qs.get("conversation_id");
    const results = MOCK_SEARCH_RESULTS.filter(
      (r) =>
        (!conversationId || r.conversation_id === conversationId) &&
        (!wanted.size || wanted.has(r.message_type)),
    );
    return apiOk({ results, has_more: false });
  }),

  // --------------------------------------------------
  // 贴纸 — 我的表情包列表（官方包 + 已添加的包，与服务端扩展后的语义一致）
  // GET /api/v1/sticker-packs
  // --------------------------------------------------
  http.get("http://localhost:8085/api/v1/sticker-packs", async ({ request }) => {
    await delay(150);
    const qs = new URL(request.url).searchParams;
    const limit = Number(qs.get("limit") ?? 0) || 0;
    const cursor = qs.get("cursor");
    const visible = mockPacks.filter((p) => p.is_official || mockAddedPackIds.has(p.id));
    const toDTO = (p: (typeof visible)[number]) => ({
      pack: { id: p.id, name: p.name, cover_url: p.cover_url, is_official: p.is_official, sort: 0 },
      stickers: p.stickers.map(toStickerDTO),
    });
    // 分页可选：不传 limit 返回全量（向后兼容）；传 limit 按 created_at 升序
    // 游标分页，next_cursor 为最后一条的 created_at（与服务端 ListPacks 契约一致）
    if (limit > 0) {
      const ordered = visible
        .slice()
        .sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0));
      const filtered = cursor ? ordered.filter((p) => p.created_at > cursor) : ordered;
      const page = filtered.slice(0, limit);
      const nextCursor =
        filtered.length > page.length && page.length > 0 ? page[page.length - 1].created_at : null;
      return apiOk({ packs: page.map(toDTO), next_cursor: nextCursor });
    }
    return apiOk({ packs: visible.map(toDTO), next_cursor: null });
  }),

  // --------------------------------------------------
  // 收藏 — 列表（倒序 + created_at 游标 + 类型过滤，与服务端 List 同口径）
  // GET /api/v1/favorites
  // --------------------------------------------------
  http.get("http://localhost:8085/api/v1/favorites", async ({ request }) => {
    await delay(150);
    const qs = new URL(request.url).searchParams;
    const type = Number(qs.get("type") ?? 0);
    const limit = Number(qs.get("limit") ?? 20) || 20;
    const before = qs.get("before");
    let list = mockFavorites.slice().sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
    if (type > 0) list = list.filter((f) => f.message_type === type);
    // 游标是上一页最后一条的 created_at，严格早于它的才算下一页
    if (before) list = list.filter((f) => f.created_at < before);
    const page = list.slice(0, limit);
    return apiOk({ favorites: page, has_more: list.length > page.length });
  }),

  // --------------------------------------------------
  // 收藏 — 添加（按 message_id 幂等，与服务端唯一索引语义一致）
  // POST /api/v1/favorites
  // --------------------------------------------------
  http.post("http://localhost:8085/api/v1/favorites", async ({ request }) => {
    await delay(200);
    const body = (await request.json()) as { message_id?: string };
    if (!body.message_id) return apiError(40014, "message_id required");
    const existing = mockFavorites.find((f) => f.message_id === body.message_id);
    if (existing) return apiOk({ id: existing.id, message_id: existing.message_id });

    // 真实后端按被收藏消息落快照；mock 拿不到那条消息，统一记成文字快照
    const created: MockFavorite = {
      id: "fav_" + (mockFavorites.length + 1) + "_" + Date.now(),
      message_id: body.message_id,
      conversation_id: "1",
      conv_name: "产品研发群",
      sender_nickname: "李四",
      message_type: 1,
      content: JSON.stringify({ text: "刚刚收藏的消息" }),
      created_at: new Date().toISOString(),
    };
    mockFavorites = [created].concat(mockFavorites);
    return apiOk({ id: created.id, message_id: created.message_id });
  }),

  // --------------------------------------------------
  // 收藏 — 取消（按 message_id；不存在也回成功，与服务端不校验 RowsAffected 一致）
  // DELETE /api/v1/favorites/:messageId
  // --------------------------------------------------
  http.delete("http://localhost:8085/api/v1/favorites/:messageId", async ({ params }) => {
    await delay(150);
    const messageId = String(params.messageId);
    mockFavorites = mockFavorites.filter((f) => f.message_id !== messageId);
    return apiOk({ message: "removed" });
  }),

  // ==================================================
  // A8 认证补全链路
  // ==================================================

  // --------------------------------------------------
  // 改密第 1 步 — 下发验证码
  // POST /api/v1/auth/password/otp
  // 未注册账号与已注册的响应完全一致（同 204、同空体），避免暴露注册状态
  // 账号形态与服务端一致：只有 account（邮箱），手机号已于迁移 021 移除
  // --------------------------------------------------
  http.post("http://localhost:8085/api/v1/auth/password/otp", async ({ request }) => {
    await delay(300);
    const body = (await request.json()) as { account?: string };
    const account = body.account;
    if (!account) {
      return apiError(400, "auth.otpRequired");
    }
    if (account === MOCK_COOLDOWN_PHONE || account === MOCK_COOLDOWN_EMAIL) {
      return HttpResponse.json({ code: 429, message: "auth.sendFailed" }, { status: 429 });
    }
    return new HttpResponse(null, { status: 204 });
  }),

  // --------------------------------------------------
  // 改密第 2 步 — 校验验证码换一次性票据
  // POST /api/v1/auth/password/verify
  // 码错不消耗验证码，用户可原地重输
  // --------------------------------------------------
  http.post("http://localhost:8085/api/v1/auth/password/verify", async ({ request }) => {
    await delay(300);
    const body = (await request.json()) as { account?: string; code?: string };
    if (!body.account || !body.code) {
      return apiError(400, "auth.otpRequired");
    }
    if (body.code !== MOCK_OTP_CODE) {
      return apiError(400, "auth.otpWrong");
    }
    return apiOk({ reset_ticket: MOCK_RESET_TICKET, expires_in: 300 });
  }),

  // --------------------------------------------------
  // 改密第 3 步 — 用票据设置新密码
  // POST /api/v1/auth/password/reset
  // 票据单次消费；弱密码被拒时票据不消耗
  // --------------------------------------------------
  http.post("http://localhost:8085/api/v1/auth/password/reset", async ({ request }) => {
    await delay(300);
    const body = (await request.json()) as { reset_ticket?: string; new_password?: string };
    if (!body.reset_ticket || !body.new_password) {
      return apiError(400, "auth.resetFailed");
    }
    if (body.reset_ticket !== MOCK_RESET_TICKET || mockResetTicketUsed) {
      return apiError(400, "auth.resetFailed");
    }
    if (!/[a-z]/.test(body.new_password)) {
      return apiError(400, "validation.passwordLowercase");
    }
    mockResetTicketUsed = true;
    return new HttpResponse(null, { status: 204 });
  }),

  // --------------------------------------------------
  // 扫码登录 — 建会话（被扫端，公开）
  // POST /api/v1/auth/qr/session
  // poll_secret 只在此处下发，绝不进 qr_payload
  // --------------------------------------------------
  http.post("http://localhost:8085/api/v1/auth/qr/session", async () => {
    await delay(200);
    mockQrPollCount = 0;
    mockQrTokensClaimed = false;
    mockQrCanceled = false;
    return apiOk({
      qr_token: MOCK_QR_TOKEN,
      qr_payload: "yuanchat://login?t=" + MOCK_QR_TOKEN,
      expires_in: MOCK_QR_TTL_SECONDS,
      poll_secret: MOCK_QR_POLL_SECRET,
    });
  }),

  // --------------------------------------------------
  // 扫码登录 — 轮询（被扫端，公开但必须带 X-Qr-Poll-Secret）
  // GET /api/v1/auth/qr/:token
  // 前两次 pending/scanned，第三次 confirmed 并交出令牌；令牌只能取走一次
  // --------------------------------------------------
  http.get("http://localhost:8085/api/v1/auth/qr/:token", async ({ params, request }) => {
    await delay(120);
    if (request.headers.get("X-Qr-Poll-Secret") !== MOCK_QR_POLL_SECRET) {
      return HttpResponse.json({ code: 403, message: "auth.qrFailed" }, { status: 403 });
    }
    if (String(params.token) !== MOCK_QR_TOKEN || mockQrTokensClaimed) {
      return HttpResponse.json({ code: 404, message: "auth.qrExpired" }, { status: 404 });
    }

    mockQrPollCount += 1;
    const remaining = Math.max(0, MOCK_QR_TTL_SECONDS - mockQrPollCount * 2);
    // 取消是终态且会话不销毁：被扫端只有轮询到它才能区分「手机上按了取消」与「已过期」
    if (mockQrCanceled) {
      return apiOk({ status: "canceled", expires_in: remaining });
    }
    if (mockQrPollCount === 1) {
      return apiOk({ status: "pending", expires_in: remaining });
    }
    if (mockQrPollCount === 2) {
      return apiOk({ status: "scanned", expires_in: remaining });
    }

    mockQrTokensClaimed = true;
    return apiOk({
      status: "confirmed",
      expires_in: 0,
      tokens: {
        access_token: "mock-qr-access-token",
        refresh_token: "mock-qr-refresh-token",
        expires_in: 900,
      },
    });
  }),

  // --------------------------------------------------
  // 扫码登录 — 扫描（扫码端，需 Bearer 令牌）
  // POST /api/v1/auth/qr/:token/scan
  // --------------------------------------------------
  http.post("http://localhost:8085/api/v1/auth/qr/:token/scan", async ({ params }) => {
    await delay(150);
    if (String(params.token) !== MOCK_QR_TOKEN) {
      return HttpResponse.json({ code: 404, message: "auth.qrExpired" }, { status: 404 });
    }
    return apiOk({ nickname: MOCK_USER.nickname, avatar_url: MOCK_USER.avatar_url });
  }),

  // --------------------------------------------------
  // 扫码登录 — 确认（扫码端，需 Bearer 令牌）
  // POST /api/v1/auth/qr/:token/confirm
  // --------------------------------------------------
  http.post("http://localhost:8085/api/v1/auth/qr/:token/confirm", async ({ params }) => {
    await delay(150);
    if (String(params.token) !== MOCK_QR_TOKEN) {
      return HttpResponse.json({ code: 404, message: "auth.qrExpired" }, { status: 404 });
    }
    return new HttpResponse(null, { status: 204 });
  }),

  // --------------------------------------------------
  // 扫码登录 — 取消（扫码端，需 Bearer 令牌）
  // POST /api/v1/auth/qr/:token/cancel
  // 会话进入 canceled 终态但不销毁，被扫端下一次轮询即看到该状态
  // --------------------------------------------------
  http.post("http://localhost:8085/api/v1/auth/qr/:token/cancel", async ({ params }) => {
    await delay(150);
    if (String(params.token) !== MOCK_QR_TOKEN) {
      return HttpResponse.json({ code: 404, message: "auth.qrExpired" }, { status: 404 });
    }
    mockQrCanceled = true;
    return new HttpResponse(null, { status: 204 });
  }),

  // --------------------------------------------------
  // 退出登录
  // POST /api/v1/auth/logout
  // 服务端不吊销令牌，客户端删本地令牌即为登出
  // --------------------------------------------------
  http.post("http://localhost:8085/api/v1/auth/logout", async () => {
    await delay(100);
    return new HttpResponse(null, { status: 204 });
  }),

  // ==================================================
  // 表情商城与自主发布
  // 覆盖四态：正常（预置官方+24 个演示包）/ 空（我发布的初始为空）/
  // 错误（非法游标 400、发布体非法 400、达 20 个上限 400、越权 403、
  // 不存在 404）/ 加载（各 handler 统一 delay）
  // ==================================================

  // --------------------------------------------------
  // 文件 — 申请预签名上传 URL（按类别分流；公共读类别附 public_url）
  // POST /api/v1/files/upload-url?category=images|avatars|sticker-covers
  // --------------------------------------------------
  http.post("http://localhost:8085/api/v1/files/upload-url", async ({ request }) => {
    await delay(150);
    const body = (await request.json()) as { filename?: string; content_type?: string };
    const category = new URL(request.url).searchParams.get("category") ?? "images";
    const ext =
      body.filename && body.filename.includes(".")
        ? body.filename.slice(body.filename.lastIndexOf("."))
        : ".png";
    const now = new Date();
    const objectKey =
      category +
      "/" +
      now.getUTCFullYear() +
      "/" +
      String(now.getUTCMonth() + 1).padStart(2, "0") +
      "/" +
      crypto.randomUUID() +
      ext;
    const data: {
      upload_url: string;
      object_key: string;
      public_url?: string;
      expires_in: number;
    } = {
      upload_url: "http://localhost:8085/mock-storage/" + objectKey,
      object_key: objectKey,
      expires_in: 3600,
    };
    // 公共读类别（头像/表情包封面）直接给可渲染的公共 URL；mock 里用 data URL，
    // 让 <img> 无需 MinIO 就能真的出图
    if (category === "avatars" || category === "sticker-covers") {
      data.public_url = stickerDataUrl(objectKey);
    }
    return apiOk(data);
  }),

  // --------------------------------------------------
  // 对象存储 — mock 直传端点（配合上面的 upload_url）
  // PUT /mock-storage/:key…
  // --------------------------------------------------
  http.put("http://localhost:8085/mock-storage/*", async () => {
    await delay(150);
    return new HttpResponse(null, { status: 200 });
  }),

  // --------------------------------------------------
  // 举报 — 提交（本批新增 target_type=sticker_pack）
  // POST /api/v1/reports
  // --------------------------------------------------
  http.post("http://localhost:8085/api/v1/reports", async () => {
    await delay(200);
    return apiOk({ id: "report_" + Date.now(), status: 0 });
  }),

  // --------------------------------------------------
  // 商城 — 列表（created_at 倒序 + created_at 游标，与服务端 Market 同口径）
  // GET /api/v1/sticker-packs/market?cursor=&limit=
  // 注意：静态段 market/mine 须先于 :id 注册，避免被参数路由吃掉
  // --------------------------------------------------
  http.get("http://localhost:8085/api/v1/sticker-packs/market", async ({ request }) => {
    await delay(200);
    const qs = new URL(request.url).searchParams;
    const limit = Math.min(50, Number(qs.get("limit")) || 20);
    const cursor = qs.get("cursor");
    if (cursor) {
      // 与服务端一致：游标必须是合法 RFC3339 时间戳
      if (Number.isNaN(Date.parse(cursor))) {
        return apiError(400, "invalid cursor");
      }
    }
    let list = visiblePacksByNewest();
    if (cursor) list = list.filter((p) => p.created_at < cursor);
    const page = list.slice(0, limit);
    const hasMore = list.length > page.length;
    return apiOk({
      packs: page.map(toMarketPackDTO),
      next_cursor: hasMore && page.length > 0 ? page[page.length - 1].created_at : null,
    });
  }),

  // --------------------------------------------------
  // 商城 — 我发布的（初始为空，发布后出现）
  // GET /api/v1/sticker-packs/mine
  // --------------------------------------------------
  http.get("http://localhost:8085/api/v1/sticker-packs/mine", async () => {
    await delay(200);
    return apiOk({
      packs: mockPacks.filter((p) => p.published_by_me).map(toMyPackDTO),
    });
  }),

  // --------------------------------------------------
  // 商城 — 发布（一步创建即公开；达 20 个回 400 + 业务码 4003 publish limit exceeded）
  // POST /api/v1/sticker-packs
  // --------------------------------------------------
  http.post("http://localhost:8085/api/v1/sticker-packs", async ({ request }) => {
    await delay(300);
    const body = (await request.json()) as {
      name?: string;
      cover_object_key?: string;
      sticker_sources?: Array<Record<string, unknown>>;
    };
    const name = (body.name ?? "").trim();
    if (!name || name.length > 64) return apiError(400, "invalid pack name");
    if (!Array.isArray(body.sticker_sources) || body.sticker_sources.length === 0) {
      return apiError(400, "sticker sources must not be empty");
    }
    if (mockPacks.filter((p) => p.published_by_me).length >= 20) {
      // 与真实服务端同码：400 + 业务码 4003，前端按 code 识别上限错误
      return apiError(4003, "publish limit exceeded");
    }
    const stickers: MockSticker[] = [];
    for (const src of body.sticker_sources) {
      const resolved = resolveSource(src);
      if (!resolved.ok) return resolved.response;
      stickers.push(resolved.sticker);
    }
    const pack: MockPack = {
      id: "pack_" + crypto.randomUUID(),
      name,
      // 服务端把 cover_object_key 转成公共 URL；mock 里给可渲染的 data URL
      cover_url: body.cover_object_key ? stickerDataUrl(body.cover_object_key) : null,
      owner_name: MOCK_USER.nickname,
      is_official: false,
      is_public: true,
      published_by_me: true,
      flagged: false,
      taken_down: false,
      created_at: new Date().toISOString(),
      stickers,
    };
    mockPacks = [pack].concat(mockPacks);
    return apiOk(toPackDetailDTO(pack));
  }),

  // --------------------------------------------------
  // 商城 — 包详情（含全部贴纸与 is_owner；不存在/下架未添加回 404）
  // GET /api/v1/sticker-packs/:id
  // --------------------------------------------------
  http.get("http://localhost:8085/api/v1/sticker-packs/:id", async ({ params }) => {
    await delay(200);
    const id = String(params.id);
    const pack = mockPacks.find((p) => p.id === id);
    if (!pack || (pack.taken_down && !mockAddedPackIds.has(id))) {
      return apiError(40404, "sticker pack not found");
    }
    return apiOk(toPackDetailDTO(pack));
  }),

  // --------------------------------------------------
  // 商城 — 添加到我的表情包（幂等；下架/未公开回 404）
  // POST /api/v1/sticker-packs/:id/add
  // --------------------------------------------------
  http.post("http://localhost:8085/api/v1/sticker-packs/:id/add", async ({ params }) => {
    await delay(200);
    const id = String(params.id);
    const pack = mockPacks.find((p) => p.id === id);
    if (!pack || pack.taken_down || !(pack.is_public || pack.is_official)) {
      return apiError(40404, "sticker pack not available");
    }
    mockAddedPackIds.add(id);
    return apiOk({ message: "added" });
  }),

  // --------------------------------------------------
  // 商城 — 从我的表情包移除（幂等，不影响包本身）
  // DELETE /api/v1/sticker-packs/:id/add
  // --------------------------------------------------
  http.delete("http://localhost:8085/api/v1/sticker-packs/:id/add", async ({ params }) => {
    await delay(200);
    mockAddedPackIds.delete(String(params.id));
    return apiOk({ message: "removed" });
  }),

  // --------------------------------------------------
  // 商城 — 编辑本人发布的包（改名/换封面；非本人 403）
  // PATCH /api/v1/sticker-packs/:id
  // --------------------------------------------------
  http.patch("http://localhost:8085/api/v1/sticker-packs/:id", async ({ params, request }) => {
    await delay(250);
    const id = String(params.id);
    const pack = mockPacks.find((p) => p.id === id);
    if (!pack) return apiError(40404, "sticker pack not found");
    if (!pack.published_by_me) return apiError(403, "not the pack owner");
    const body = (await request.json()) as {
      name?: string;
      cover_object_key?: string;
    };
    if (body.name !== undefined) {
      const name = body.name.trim();
      if (!name || name.length > 64) return apiError(400, "invalid pack name");
      pack.name = name;
    }
    if (body.cover_object_key) pack.cover_url = stickerDataUrl(body.cover_object_key);
    return apiOk(toPackDetailDTO(pack));
  }),

  // --------------------------------------------------
  // 商城 — 给本人发布的包追加贴纸（collection/upload 两来源）
  // POST /api/v1/sticker-packs/:id/stickers
  // --------------------------------------------------
  http.post(
    "http://localhost:8085/api/v1/sticker-packs/:id/stickers",
    async ({ params, request }) => {
      await delay(250);
      const id = String(params.id);
      const pack = mockPacks.find((p) => p.id === id);
      if (!pack) return apiError(40404, "sticker pack not found");
      if (!pack.published_by_me) return apiError(403, "not the pack owner");
      const body = (await request.json()) as Record<string, unknown>;
      const resolved = resolveSource(body);
      if (!resolved.ok) return resolved.response;
      pack.stickers = [resolved.sticker].concat(pack.stickers);
      return apiOk({ message: "added" });
    },
  ),

  // --------------------------------------------------
  // 商城 — 从本人发布的包移除贴纸（不动原收藏）
  // DELETE /api/v1/sticker-packs/:id/stickers/:stickerId
  // --------------------------------------------------
  http.delete(
    "http://localhost:8085/api/v1/sticker-packs/:id/stickers/:stickerId",
    async ({ params }) => {
      await delay(200);
      const id = String(params.id);
      const pack = mockPacks.find((p) => p.id === id);
      if (!pack) return apiError(40404, "sticker pack not found");
      if (!pack.published_by_me) return apiError(403, "not the pack owner");
      pack.stickers = pack.stickers.filter((s) => s.id !== String(params.stickerId));
      return apiOk({ message: "removed" });
    },
  ),

  // --------------------------------------------------
  // 商城 — 删除本人发布的包（级联清除添加关系；非本人 403）
  // DELETE /api/v1/sticker-packs/:id
  // --------------------------------------------------
  http.delete("http://localhost:8085/api/v1/sticker-packs/:id", async ({ params }) => {
    await delay(250);
    const id = String(params.id);
    const pack = mockPacks.find((p) => p.id === id);
    if (!pack) return apiError(40404, "sticker pack not found");
    if (!pack.published_by_me) return apiError(403, "not the pack owner");
    mockPacks = mockPacks.filter((p) => p.id !== id);
    mockAddedPackIds.delete(id);
    return apiOk({ message: "deleted" });
  }),

  // --------------------------------------------------
  // 朋友圈 — 信息流（默认 3 帖：纯文本 / 单图 / 九图）
  // GET /api/v1/moments/feed[?scenario=empty|error|slow]
  // --------------------------------------------------
  http.get("http://localhost:8085/api/v1/moments/feed", async ({ request }) => {
    const scenario = new URL(request.url).searchParams.get("scenario");
    if (scenario === "empty") return apiOk({ posts: [], next_cursor: "" });
    if (scenario === "error") return apiError(500, "mock error");
    if (scenario === "slow") await delay(2000);
    else await delay(200);
    return apiOk({ posts: MOCK_MOMENT_POSTS, next_cursor: "" });
  }),

  // --------------------------------------------------
  // 朋友圈 — 互动消息列表 / 标记已读
  // GET /api/v1/moments/activities · POST /api/v1/moments/activities/read
  // --------------------------------------------------
  http.get("http://localhost:8085/api/v1/moments/activities", async ({ request }) => {
    const scenario = new URL(request.url).searchParams.get("scenario");
    if (scenario === "empty") return apiOk({ activities: [], unread_count: 0, next_cursor: "" });
    if (scenario === "error") return apiError(500, "mock error");
    if (scenario === "slow") await delay(2000);
    else await delay(200);
    return apiOk({
      activities: MOCK_MOMENT_ACTIVITIES,
      unread_count: MOCK_MOMENT_ACTIVITIES.filter((a) => !a.read).length,
      next_cursor: "",
    });
  }),

  http.post("http://localhost:8085/api/v1/moments/activities/read", async () => {
    await delay(100);
    return apiOk({ read: true });
  }),

  // --------------------------------------------------
  // OTA — 更新检查（Tauri updater 与 Android 自建链路共用）
  // GET /api/v1/updates/:platform/:arch
  // 四态：正常（动态格式更新体）/ 空（204）/ 错误（500）/ 加载（delay）
  // 注意响应体**不带 {code,data} 信封** —— updater 直接解析根对象
  // --------------------------------------------------
  http.get("http://localhost:8085/api/v1/updates/:platform/:arch", async ({ request }) => {
    await delay(300);
    const url = new URL(request.url);
    if (url.searchParams.get("error") === "1") {
      return HttpResponse.json(
        { code: 500, message: "resolve failed", data: null },
        { status: 500 },
      );
    }
    if (url.searchParams.get("empty") === "1") {
      return new HttpResponse(null, { status: 204 });
    }
    return HttpResponse.json({
      version: "9.9.9",
      notes: "mock：修复若干问题，优化体验。",
      pub_date: "2026-10-01T08:00:00Z",
      url: "http://localhost:9002/releases/mock/app.apk",
      signature: "mock-signature",
      sha256: "aa".repeat(32),
      size: 42_000_000,
      mandatory: false,
    });
  }),

  // --------------------------------------------------
  // GitHub OTA 后备源：正常 / 空（404）/ 错误 / 延迟加载，不混入自建服务器鉴权。
  // --------------------------------------------------
  http.get(
    "https://api.github.com/repos/liaojie1314/yuanchat/releases/latest",
    async ({ request }) => {
      const params = new URL(request.url).searchParams;
      await delay(params.get("loading") === "1" ? 1500 : 500);
      if (params.get("error") === "1") return new HttpResponse(null, { status: 503 });
      if (params.get("empty") === "1") return new HttpResponse(null, { status: 404 });
      return HttpResponse.json({
        tag_name: "v9.9.9",
        draft: false,
        prerelease: false,
        html_url: "https://github.com/liaojie1314/yuanchat/releases/tag/v9.9.9",
        body: "mock：更新分发测试。",
        published_at: "2026-11-07T00:00:00Z",
        assets: [
          {
            name: "yuanchat-v9.9.9-app-universal-release.apk",
            size: 5,
            digest: "sha256:2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
            browser_download_url:
              "https://github.com/liaojie1314/yuanchat/releases/download/v9.9.9/yuanchat-v9.9.9-app-universal-release.apk",
            url: "https://api.github.com/repos/liaojie1314/yuanchat/releases/assets/123",
          },
        ],
      });
    },
  ),
  http.get(
    "https://api.github.com/repos/liaojie1314/yuanchat/releases/assets/:id",
    async ({ request }) => {
      const params = new URL(request.url).searchParams;
      await delay(params.get("loading") === "1" ? 1500 : 500);
      if (params.get("error") === "1") return new HttpResponse(null, { status: 503 });
      if (params.get("empty") === "1") return new HttpResponse(null, { status: 204 });
      return new HttpResponse("hello", {
        headers: {
          "Content-Type": "application/vnd.android.package-archive",
          "Content-Length": "5",
        },
      });
    },
  ),

  // --------------------------------------------------
  // OTA — 下载页目录（每个平台/架构的最新已发布版本）
  // GET /api/v1/updates/catalog
  // 四态：正常（三桌面 + 安卓）/ 空（[]）/ 错误（500）/ 加载（delay）
  // --------------------------------------------------
  http.get("http://localhost:8085/api/v1/updates/catalog", async ({ request }) => {
    await delay(300);
    const url = new URL(request.url);
    if (url.searchParams.get("error") === "1") return apiError(500, "catalog failed");
    if (url.searchParams.get("empty") === "1") return apiOk({ items: [] });
    return apiOk({
      items: [
        {
          platform: "linux",
          arch: "x86_64",
          version: "0.8.0",
          size: 78_000_000,
          notes: "Linux AppImage 安装包",
          url: "http://localhost:9002/releases/mock/yuanchat-linux.AppImage",
        },
        {
          platform: "windows",
          arch: "x86_64",
          version: "0.8.0",
          size: 64_000_000,
          notes: "Windows 安装包",
          url: "http://localhost:9002/releases/mock/yuanchat-setup.exe",
        },
        {
          platform: "darwin",
          arch: "universal",
          version: "0.8.0",
          size: 82_000_000,
          notes: "macOS 通用安装包",
          url: "http://localhost:9002/releases/mock/yuanchat.dmg",
        },
        {
          platform: "android",
          arch: "aarch64",
          version: "0.8.0",
          size: 42_000_000,
          notes: "Android APK",
          sha256: "bb".repeat(32),
          url: "http://localhost:9002/releases/mock/yuanchat.apk",
        },
      ],
    });
  }),

  // --------------------------------------------------
  // 朋友圈 — 某人的主页动态
  // GET /api/v1/moments/user/:id
  // --------------------------------------------------
  http.get("http://localhost:8085/api/v1/moments/user/:id", async ({ params }) => {
    await delay(200);
    const id = String(params.id);
    return apiOk({ posts: MOCK_MOMENT_POSTS.filter((p) => p.user.id === id), next_cursor: "" });
  }),

  // --------------------------------------------------
  // 朋友圈 — 发布 / 单帖 / 删除
  // POST /api/v1/moments · GET|DELETE /api/v1/moments/:id
  // --------------------------------------------------
  http.post("http://localhost:8085/api/v1/moments", async ({ request }) => {
    await delay(300);
    const body = (await request.json()) as {
      content?: string;
      media?: MockMomentMedia[];
      media_kind?: number;
      visibility?: number;
    };
    const post = {
      ...mockMomentPost("moment_new_" + Date.now(), body.content ?? ""),
      media: body.media ?? [],
      media_kind: body.media_kind ?? 0,
      visibility: body.visibility ?? 0,
    };
    MOCK_MOMENT_POSTS.unshift(post);
    return apiOk(post);
  }),

  http.get("http://localhost:8085/api/v1/moments/:id", async ({ params }) => {
    await delay(150);
    const post = MOCK_MOMENT_POSTS.find((p) => p.id === String(params.id));
    if (!post) return apiError(40404, "moment not found");
    return apiOk(post);
  }),

  http.delete("http://localhost:8085/api/v1/moments/:id", async ({ params }) => {
    await delay(150);
    const idx = MOCK_MOMENT_POSTS.findIndex((p) => p.id === String(params.id));
    if (idx < 0) return apiError(40404, "moment not found");
    MOCK_MOMENT_POSTS.splice(idx, 1);
    return apiOk({ deleted: true });
  }),

  // --------------------------------------------------
  // 朋友圈 — 点赞 / 取消点赞 / 评论
  // --------------------------------------------------
  http.post("http://localhost:8085/api/v1/moments/:id/like", async () => {
    await delay(120);
    return apiOk({ liked: true });
  }),

  http.delete("http://localhost:8085/api/v1/moments/:id/like", async () => {
    await delay(120);
    return apiOk({ liked: false });
  }),

  http.post("http://localhost:8085/api/v1/moments/:id/comments", async ({ request }) => {
    await delay(200);
    const body = (await request.json()) as { content?: string; reply_to_user_id?: string };
    return apiOk({
      id: "moment_comment_" + Date.now(),
      user: MOCK_MOMENT_SELF,
      reply_to_user: body.reply_to_user_id ? MOCK_MOMENT_FRIEND : null,
      content: body.content ?? "",
      created_at: new Date().toISOString(),
    });
  }),

  http.delete("http://localhost:8085/api/v1/moments/comments/:id", async () => {
    await delay(120);
    return apiOk({ deleted: true });
  }),

  // --------------------------------------------------
  // 兜底：其他未匹配的 localhost 请求放行
  // --------------------------------------------------
  http.all("http://localhost:8085/*", () => {
    return passthrough();
  }),
];
