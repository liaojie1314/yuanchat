/**
 * 认证状态管理 Store — JWT 双 Token
 *
 * @description
 * 管理用户登录/注册流程，存储 Access Token（15min）和 Refresh Token（7天）。
 * 使用 Zustand persist 中间件持久化 token 到 localStorage，刷新后自动恢复登录态。
 *
 * 静默刷新（滑动会话）：expiresAt 记录 access 过期时刻，
 * api/tokenManager 在临近过期或 401 时调用此处注册的 refresh handler
 * 置换全新 token 对；refresh 也失效时自动清登录态回登录页。
 *
 * API 调用流程：
 * 1. loginWithPassword() → POST /api/v1/auth/login → 存储 token
 * 2. requestRegisterCode() → POST /api/v1/auth/register/otp → 验证码发到邮箱（不动登录态）
 * 3. registerWithPassword() → POST /api/v1/auth/register → 存储 token
 * 4. logout() → POST /api/v1/auth/logout → 清空所有状态
 * 5. sessionFromTokens() → 已签发的令牌对（扫码登录）→ 存储 token 并拉 GET /users/me 补资料
 *
 * @example
 * ```tsx
 * const { loginWithPassword, isAuthenticated, user } = useAuthStore();
 * await loginWithPassword("13800000001", "password123");
 * if (isAuthenticated) navigate("/chat");
 * ```
 */
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { ApiError, apiGet, apiPost, setTokenProvider } from "../api/client";
import { setRefreshHandler } from "../api/tokenManager";
import { sendRegisterCode } from "../api/auth";
import { updateMyProfile } from "../api/users";
import type { ProfilePatch } from "../api/users";
import { chatSocket } from "../ws/chatSocket";

// ========================================
// 类型定义
// ========================================

interface User {
  id: string;
  nickname: string;
  avatarUrl?: string | null;
  email?: string;
  /** QQ 号风格短号（元聊号） */
  shortId?: number;
  /** 个性签名 */
  bio?: string | null;
  /** 0=未知 1=男 2=女 */
  gender?: 0 | 1 | 2;
  /** 个人状态 emoji（K11）；服务端读时做过期判定，已过期吐空串 */
  statusEmoji?: string;
  /** 个人状态文案；已过期吐空串 */
  statusText?: string;
}

/** 后端 user JSON（snake_case） */
interface UserDTO {
  id: string;
  nickname: string;
  avatar_url?: string | null;
  email?: string | null;
  short_id?: number;
  bio?: string | null;
  gender?: number;
  status_emoji?: string;
  status_text?: string;
}

/** POST /api/v1/auth/login 响应 */
interface LoginResponse {
  user: UserDTO;
  access_token: string;
  refresh_token: string;
  expires_in: number;
}

/** 后端 POST /api/v1/auth/refresh 响应（无 user） */
interface RefreshResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
}

/**
 * 已签发的令牌对
 *
 * 扫码登录由手机端确认、服务端签发，被扫端只是把令牌取回来，
 * 因此需要一个不带账号密码的登录态入口。
 */
export interface TokenPair {
  accessToken: string;
  refreshToken: string;
  /** access 令牌寿命（秒） */
  expiresIn: number;
}

/** expires_in（秒）→ 本地过期时刻（Unix ms） */
function expiryOf(expiresInSec: number): number {
  return Date.now() + expiresInSec * 1000;
}

function mapUser(dto: UserDTO): User {
  return {
    id: dto.id,
    nickname: dto.nickname,
    avatarUrl: dto.avatar_url,
    email: dto.email ?? undefined,
    shortId: dto.short_id,
    bio: dto.bio ?? undefined,
    gender: (dto.gender === 1 || dto.gender === 2 ? dto.gender : 0) as 0 | 1 | 2,
    statusEmoji: dto.status_emoji ?? "",
    statusText: dto.status_text ?? "",
  };
}

interface AuthState {
  user: User | null;
  /** 每次登录独立的身份；令牌刷新不改变，用于拒绝旧窗口的迟到操作。 */
  sessionId: string | null;
  accessToken: string | null;
  refreshToken: string | null;
  /** access token 过期时刻（Unix ms），静默刷新判据 */
  expiresAt: number | null;
  isAuthenticated: boolean;

  /** 账号（手机号/邮箱/元聊号）+ 密码登录 */
  loginWithPassword: (account: string, password: string) => Promise<void>;
  /** 下发注册邮箱验证码 */
  requestRegisterCode: (email: string) => Promise<void>;
  /** 密码注册（邮箱验证码校验通过即建号） */
  registerWithPassword: (
    email: string,
    code: string,
    password: string,
    nickname: string,
  ) => Promise<void>;
  /** 登出（异步：先调 API 再清本地状态） */
  logout: () => Promise<void>;
  /** 只清本地登录态，不调服务端；用于服务端令牌已失效的场景（如改密后 token_version 递增） */
  clearSession: (expectedSessionId?: string | null) => void;
  /** 用已经签发好的令牌对建立登录态（扫码登录换出的令牌走这里，不带用户资料） */
  sessionFromTokens: (tokens: TokenPair) => Promise<void>;
  /** 更新我的资料并同步本地 user（设置页保存用） */
  updateProfile: (patch: ProfilePatch) => Promise<void>;
  /** 本人其他设备推送的公开资料仅更新同一用户，不改凭据与私有字段。 */
  applyProfile: (profile: Pick<User, "id" | "nickname" | "avatarUrl">) => void;
  /** 判断异步动作是否仍属于当前有效会话；共享登录已变更时结束旧承载。 */
  isCurrentSession: (expectedSessionId?: string | null) => boolean;
}

// 退役只属于当前 JS 上下文，不能持久化或把另一窗口的新凭据载入旧聊天数据。
let retired = false;
// 公开资料更新单独计数，签名等保存响应不能误拦并行的头像保存。
let profileRevision = 0;
let retirementHandler = () => {
  if (typeof window !== "undefined") window.location.reload();
};
const retirementListeners = new Set<() => void>();

/** 注入旧承载的退出动作；默认重载主页面，原生子窗口由桌面入口关闭。 */
export function setSessionRetirementHandler(handler: () => void): void {
  retirementHandler = handler;
}

/** 生命周期清理与宿主退出组合注册；退订不会覆盖原生子窗原有动作。 */
export function subscribeSessionRetirement(listener: () => void): () => void {
  retirementListeners.add(listener);
  return () => retirementListeners.delete(listener);
}

/** 退出动作完成前，已退役上下文不能继续发请求或建立另一登录。 */
function assertNotRetired(): void {
  if (retired) throw new DOMException("", "AbortError");
}

/** 旧持久化没有 sessionId 时，以最初 access token 作为兼容身份。 */
function sessionIdentity(state: Pick<AuthState, "sessionId" | "accessToken">): string | null {
  return state.sessionId ?? state.accessToken;
}

/** getRandomValues 在旧 WebView 也可用，无需依赖较新的 randomUUID。 */
function newSessionId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

/** 只有内存和共享存储仍属于发起会话时才能写入；失配时结束旧承载，不切换其账号。 */
function ownsSession(expectedSessionId: string | null): boolean {
  if (retired || sessionIdentity(useAuthStore.getState()) !== expectedSessionId) return false;
  const persistence = useAuthStore.persist;
  const options = persistence?.getOptions();
  if (!options?.storage) return true;
  if (!options.name) return false;
  try {
    const persisted = options.storage.getItem(options.name);
    // 当前使用同步 localStorage；读取未完成或失败时不能覆盖共享凭据。
    if (persisted instanceof Promise) return false;
    if (persisted && sessionIdentity(persisted.state) !== expectedSessionId) {
      // 先阻断所有后续动作再退出；不能 clearSession，否则会覆盖新凭据并删除同账号本地库。
      retired = true;
      chatSocket.disconnect();
      for (const listener of retirementListeners) {
        try {
          listener();
        } catch {
          // 清理观察者失败不能重新启用旧凭据或阻止宿主退出。
        }
      }
      retirementHandler();
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

// ========================================
// Store 定义
// ========================================

/** 当前窗口的认证状态；跨窗口迟到写入必须先校验会话归属。 */
export const useAuthStore = create<AuthState>()(
  persist(
    (set, get) => ({
      user: null,
      sessionId: null,
      accessToken: null,
      refreshToken: null,
      expiresAt: null,
      isAuthenticated: false,
      isCurrentSession: (expectedSessionId = sessionIdentity(get())) =>
        ownsSession(expectedSessionId),

      applyProfile: (profile) => {
        if (!ownsSession(sessionIdentity(get())) || get().user?.id !== profile.id) return;
        profileRevision++;
        set((s) => ({ user: s.user ? { ...s.user, ...profile } : null }));
      },

      /**
       * 账号 + 密码登录
       * account 支持邮箱 / 元聊号（后端 LoginRequest.Account 按是否含 @ 分派，
       * 纯数字按元聊号解析；手机号已于迁移 021 移除）
       */
      loginWithPassword: async (account: string, password: string) => {
        const sessionId = sessionIdentity(get());
        if (!ownsSession(sessionId)) throw new DOMException("", "AbortError");
        const data = await apiPost<LoginResponse>("/api/v1/auth/login", {
          account,
          password,
        });
        if (!ownsSession(sessionId)) throw new DOMException("", "AbortError");
        set({
          user: mapUser(data.user),
          sessionId: newSessionId(),
          accessToken: data.access_token,
          refreshToken: data.refresh_token,
          expiresAt: expiryOf(data.expires_in),
          isAuthenticated: true,
        });
      },

      /**
       * 下发注册邮箱验证码
       *
       * 不触碰任何登录态，只是让注册页不必直接依赖 api 层。
       * 冷却、格式非法、下发失败都以 `ApiError` 抛出，由页面落地成文案。
       */
      requestRegisterCode: async (email: string) => {
        await sendRegisterCode(email);
      },

      /**
       * 密码注册
       *
       * 需要邮箱 + 邮箱验证码 + 密码 + 昵称，没有别的字段 —— 注册只认邮箱。
       */
      registerWithPassword: async (
        email: string,
        code: string,
        password: string,
        nickname: string,
      ) => {
        const sessionId = sessionIdentity(get());
        if (!ownsSession(sessionId)) throw new DOMException("", "AbortError");
        const data = await apiPost<LoginResponse>("/api/v1/auth/register", {
          email,
          code,
          password,
          nickname,
        });
        if (!ownsSession(sessionId)) throw new DOMException("", "AbortError");
        set({
          user: mapUser(data.user),
          sessionId: newSessionId(),
          accessToken: data.access_token,
          refreshToken: data.refresh_token,
          expiresAt: expiryOf(data.expires_in),
          isAuthenticated: true,
        });
      },

      /**
       * 登出
       *
       * 先调用服务端登出接口使 token 失效，
       * 无论服务端是否成功都清除本地登录态。
       */
      logout: async () => {
        const sessionId = sessionIdentity(get());
        try {
          await apiPost("/api/v1/auth/logout", {});
        } catch {
          // 即使服务端调用失败也清除本地状态
        }
        get().clearSession(sessionId);
      },

      /**
       * 清空本地登录态（纯本地，不发请求）
       *
       * 服务端已经让令牌失效的场景用它：改密会把 token_version +1，
       * 此时再调 logout 只会拿 401，本地状态却必须立刻清干净。
       */
      clearSession: (expectedSessionId = sessionIdentity(get())) => {
        if (!ownsSession(expectedSessionId)) return;
        set({
          user: null,
          sessionId: null,
          accessToken: null,
          refreshToken: null,
          expiresAt: null,
          isAuthenticated: false,
        });
      },

      /**
       * 用已经签发好的令牌对建立登录态
       *
       * 扫码登录的令牌由手机端确认、服务端签发，被扫端只把它取回来，
       * 因此拿不到登录接口那份 user JSON —— 令牌先落地，再用它拉一次
       * `GET /users/me` 补齐资料。资料拉取失败时不留半个登录态：
       * 清干净并把错误抛给调用方，否则界面会顶着一个没有昵称头像的空账号。
       */
      sessionFromTokens: async (tokens: TokenPair) => {
        if (!ownsSession(sessionIdentity(get()))) throw new DOMException("", "AbortError");
        const sessionId = newSessionId();
        set({
          sessionId,
          accessToken: tokens.accessToken,
          refreshToken: tokens.refreshToken,
          expiresAt: expiryOf(tokens.expiresIn),
        });
        try {
          const dto = await apiGet<UserDTO>("/api/v1/users/me");
          if (ownsSession(sessionId)) set({ user: mapUser(dto), isAuthenticated: true });
        } catch (e) {
          get().clearSession(sessionId);
          throw e;
        }
      },

      /** 更新我的资料并同步本地 user（设置页保存用） */
      updateProfile: async (patch) => {
        const sessionId = sessionIdentity(get());
        const revision = profileRevision;
        const updated = await updateMyProfile(patch);
        if (!ownsSession(sessionId)) return;
        // 请求途中收到的公开资料优先，迟到回包仍可补齐本次保存的其他字段。
        set((s) => ({
          user: s.user
            ? {
                ...s.user,
                nickname: profileRevision === revision ? updated.nickname : s.user.nickname,
                avatarUrl: profileRevision === revision ? updated.avatarUrl : s.user.avatarUrl,
                bio: updated.bio,
                gender: updated.gender,
                statusEmoji: updated.statusEmoji,
                statusText: updated.statusText,
              }
            : s.user,
        }));
      },
    }),
    { name: "yuanchat-auth" },
  ),
);

// ========================================
// API 层接线（模块加载即注册，不依赖任何页面组件挂载——
// 直接刷新进 /contacts 等非聊天页时 REST 也能带上 Authorization）
// ========================================

setTokenProvider(
  () => {
    assertNotRetired();
    return useAuthStore.getState().accessToken;
  },
  () => {
    assertNotRetired();
    return sessionIdentity(useAuthStore.getState());
  },
);

setRefreshHandler({
  getExpiresAt: () => {
    const s = useAuthStore.getState();
    // 未登录或没有 refresh token 时不触发刷新
    if (!s.isAuthenticated || !s.refreshToken) return null;
    return s.expiresAt ?? null;
  },

  refresh: async () => {
    const state = useAuthStore.getState();
    const { refreshToken } = state;
    const sessionId = sessionIdentity(state);
    if (!refreshToken || !ownsSession(sessionId)) return null;
    try {
      const data = await apiPost<RefreshResponse>("/api/v1/auth/refresh", {
        refresh_token: refreshToken,
      });
      if (!ownsSession(sessionId)) return null;
      // 只接受完整的新凭据；坏成功信封不能把仍有效的本地会话写成 undefined 或 NaN。
      if (
        !data ||
        typeof data.access_token !== "string" ||
        data.access_token.trim().length === 0 ||
        typeof data.refresh_token !== "string" ||
        data.refresh_token.trim().length === 0 ||
        typeof data.expires_in !== "number" ||
        !Number.isFinite(data.expires_in) ||
        data.expires_in <= 0
      )
        return null;
      const expiresAt = expiryOf(data.expires_in);
      if (!Number.isFinite(expiresAt)) return null;
      useAuthStore.setState({
        // 旧会话首次刷新时固化原 access 身份，已建立的连接不会因换 token 失去归属。
        sessionId,
        accessToken: data.access_token,
        refreshToken: data.refresh_token,
        expiresAt,
      });
      return data.access_token;
    } catch (error) {
      // 只有明确认证拒绝才清原会话；离线、服务异常与坏响应保留凭据供原重试链恢复。
      if (error instanceof ApiError && (error.code === 401 || error.code === 40301)) {
        useAuthStore.getState().clearSession(sessionId);
      }
      return null;
    }
  },
});
