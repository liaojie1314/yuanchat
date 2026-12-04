/**
 * 内容审核队列页 — 敏感词命中消息 + UGC 命中 + 用户举报 + 表情包，多 tab
 */
import { useCallback, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { ConfirmDialog } from "@yuanchat/ui";
import {
  listFlaggedMessages,
  clearMessageFlag,
  deleteMessage,
  listFlaggedPacks,
  takedownPack,
  clearPackFlag,
  listReports,
  handleReport,
  listFlaggedUGC,
  resetFlaggedUGC,
  dismissFlaggedUGC,
  type AdminMessage,
  type AdminStickerPack,
  type AdminReport,
  type FlaggedUGC,
} from "../api";
import { usePagedQuery } from "../hooks/usePagedQuery";
import { DataTable, Pager } from "../components/Table";
import { MessageMediaCell } from "../components/MessageMedia";
import { cn } from "@yuanchat/shared/utils";

function FlaggedTab() {
  const { t } = useTranslation();
  const fetcher = useCallback((_q: string, p: number) => listFlaggedMessages(p), []);
  const query = usePagedQuery<AdminMessage>(fetcher);
  const { page, setPage, list, total, totalPages, loading, refresh } = query;

  const headers = [
    t("admin.messages.colContent"),
    t("admin.messages.colSender"),
    t("admin.messages.colTime"),
    t("admin.users.colActions"),
  ];

  return (
    <>
      <DataTable headers={headers} query={query} minContentHeight={48}>
        {list.map((m) => (
          <tr
            key={m.id}
            className="border-b border-outline-variant last:border-0 hover:bg-surface-container-low"
          >
            <td className="max-w-md px-4 py-3 text-body-md text-on-surface">
              <MessageMediaCell message={m} />
            </td>
            <td className="px-4 py-3 text-body-md text-on-surface-variant">{m.sender_nickname}</td>
            <td className="whitespace-nowrap px-4 py-3 text-body-md text-on-surface-variant">
              {new Date(m.created_at).toLocaleString()}
            </td>
            <td className="space-x-3 whitespace-nowrap px-4 py-3">
              <button
                onClick={() => void clearMessageFlag(m.id).then(refresh)}
                className="text-label-lg text-primary hover:underline"
              >
                {t("admin.moderation.approve")}
              </button>
              <button
                onClick={() => void deleteMessage(m.id).then(refresh)}
                className="text-label-lg text-error hover:underline"
              >
                {t("common.delete")}
              </button>
            </td>
          </tr>
        ))}
      </DataTable>
      <Pager
        page={page}
        totalPages={totalPages}
        total={total}
        onPage={setPage}
        disabled={loading && total === null}
      />
    </>
  );
}

/** 表情包审核队列：包名敏感词命中的包，可下架或放行 */
function FlaggedPacksTab() {
  const { t } = useTranslation();
  const fetcher = useCallback((_q: string, p: number) => listFlaggedPacks(p), []);
  const query = usePagedQuery<AdminStickerPack>(fetcher);
  const { page, setPage, list, total, totalPages, loading, refresh } = query;

  const headers = [
    t("admin.moderation.colPack"),
    t("admin.moderation.colOwner"),
    t("admin.moderation.colStickers"),
    t("admin.messages.colTime"),
    t("admin.users.colActions"),
  ];

  return (
    <>
      <DataTable headers={headers} query={query}>
        {list.map((p) => (
          <tr
            key={p.id}
            className="border-b border-outline-variant last:border-0 hover:bg-surface-container-low"
          >
            <td className="max-w-md px-4 py-3 text-body-md text-on-surface">
              <p className="line-clamp-2">{p.name}</p>
            </td>
            <td className="px-4 py-3 text-body-md text-on-surface-variant">
              {p.owner_name ??
                t(p.is_official ? "sticker.market.byOfficial" : "sticker.market.deletedUser")}
            </td>
            <td className="px-4 py-3 text-body-md text-on-surface-variant">{p.sticker_count}</td>
            <td className="whitespace-nowrap px-4 py-3 text-body-md text-on-surface-variant">
              {new Date(p.created_at).toLocaleString()}
            </td>
            <td className="space-x-3 whitespace-nowrap px-4 py-3">
              <button
                onClick={() => void clearPackFlag(p.id).then(refresh)}
                className="text-label-lg text-primary hover:underline"
              >
                {t("admin.moderation.approve")}
              </button>
              <button
                onClick={() => void takedownPack(p.id).then(refresh)}
                className="text-label-lg text-error hover:underline"
              >
                {t("admin.moderation.takedown")}
              </button>
            </td>
          </tr>
        ))}
      </DataTable>
      <Pager
        page={page}
        totalPages={totalPages}
        total={total}
        onPage={setPage}
        disabled={loading && total === null}
      />
    </>
  );
}

const REPORT_STATUS_KEY: Record<number, string> = {
  0: "admin.moderation.statusPending",
  1: "admin.moderation.statusKept",
  2: "admin.moderation.statusDeleted",
};

function ReportsTab() {
  const { t } = useTranslation();
  const [status, setStatus] = useState(0);
  const fetcher = useCallback((_q: string, p: number) => listReports(status, p), [status]);
  const query = usePagedQuery<AdminReport>(fetcher, 20, status);
  const { page, setPage, list, total, totalPages, loading, refresh } = query;
  // 封禁用户是破坏性动作，弹确认框；记录待封禁的举报条目
  const [banTarget, setBanTarget] = useState<AdminReport | null>(null);

  const headers = [
    t("admin.moderation.colReporter"),
    t("admin.moderation.colTarget"),
    t("admin.moderation.colReason"),
    t("admin.moderation.colStatus"),
    t("admin.users.colActions"),
  ];

  const STATUS_TABS = [
    { value: 0, label: t("admin.moderation.statusPending") },
    { value: -1, label: t("admin.conversations.typeAll") },
  ];

  return (
    <>
      <div className="mb-3 inline-flex rounded-lg bg-surface-container p-1">
        {STATUS_TABS.map(({ value, label }) => (
          <button
            key={value}
            onClick={() => {
              setStatus(value);
              setPage(1);
            }}
            className={cn(
              "rounded-md px-3 py-1.5 text-label-lg font-medium transition-all",
              status === value
                ? "bg-surface text-on-surface shadow-elevation-1"
                : "text-on-surface-variant hover:text-on-surface",
            )}
          >
            {label}
          </button>
        ))}
      </div>

      <DataTable headers={headers} query={query}>
        {list.map((r) => (
          <tr
            key={r.id}
            className="border-b border-outline-variant last:border-0 hover:bg-surface-container-low"
          >
            <td className="px-4 py-3 text-body-md font-medium text-on-surface">
              {r.reporter_nickname}
            </td>
            <td className="px-4 py-3 text-body-md text-on-surface-variant">
              {r.target_type === "user" ? (
                // user 举报：完整 target_id 可点，深链到用户检索（按 ID 精确匹配）
                <Link
                  to={`/users?q=${r.target_id}`}
                  className="font-mono text-xs text-primary hover:underline"
                >
                  {r.target_type}:{r.target_id}
                </Link>
              ) : (
                <span className="font-mono text-xs">
                  {r.target_type}:{r.target_id}
                </span>
              )}
            </td>
            <td className="max-w-xs px-4 py-3 text-body-md text-on-surface-variant">
              <p className="line-clamp-2">{r.reason || "—"}</p>
            </td>
            <td className="px-4 py-3">
              <span
                className={cn(
                  "rounded px-2 py-0.5 text-label-sm",
                  r.status === 0
                    ? "bg-primary-container text-primary-on-container"
                    : "bg-surface-container text-on-surface-variant",
                )}
              >
                {t(REPORT_STATUS_KEY[r.status] ?? "admin.moderation.statusPending")}
              </span>
            </td>
            <td className="space-x-3 whitespace-nowrap px-4 py-3">
              {r.status === 0 && (
                <>
                  <button
                    onClick={() => void handleReport(r.id, "keep").then(refresh)}
                    className="text-label-lg text-primary hover:underline"
                  >
                    {t("admin.moderation.keep")}
                  </button>
                  {/* 删除消息 / 下架贴纸包：处置动作都是 handleReport(id, "delete")，
                      差异只在服务端落地语义（消息硬删 / 包置 taken_down） */}
                  {r.target_type === "message" && (
                    <button
                      onClick={() => void handleReport(r.id, "delete").then(refresh)}
                      className="text-label-lg text-error hover:underline"
                    >
                      {t("admin.moderation.deleteMsg")}
                    </button>
                  )}
                  {r.target_type === "sticker_pack" && (
                    <button
                      onClick={() => void handleReport(r.id, "delete").then(refresh)}
                      className="text-label-lg text-error hover:underline"
                    >
                      {t("admin.moderation.takedownPack")}
                    </button>
                  )}
                  {/* user 举报闭环：delete 处置在服务端落地为封禁（复用 BanUser + 踢下线） */}
                  {r.target_type === "user" && (
                    <button
                      onClick={() => setBanTarget(r)}
                      className="text-label-lg text-error hover:underline"
                    >
                      {t("admin.moderation.banUser")}
                    </button>
                  )}
                </>
              )}
            </td>
          </tr>
        ))}
      </DataTable>
      <Pager
        page={page}
        totalPages={totalPages}
        total={total}
        onPage={setPage}
        disabled={loading && total === null}
      />

      <ConfirmDialog
        open={banTarget !== null}
        title={t("admin.moderation.banUser")}
        message={t("admin.moderation.banUserConfirm")}
        danger
        onConfirm={() => {
          const target = banTarget;
          setBanTarget(null);
          if (target) void handleReport(target.id, "delete").then(refresh);
        }}
        onCancel={() => setBanTarget(null)}
      />
    </>
  );
}

/** 处置资料、群聊与朋友圈的敏感词命中记录。 */
function FlaggedUGCTab() {
  const { t } = useTranslation();
  const [handled, setHandled] = useState<"false" | "true" | "all">("false");
  const fetcher = useCallback((_q: string, p: number) => listFlaggedUGC(handled, p), [handled]);
  const query = usePagedQuery<FlaggedUGC>(fetcher, 20, handled);
  const { page, setPage, list, total, totalPages, loading, refresh, updateList } = query;
  // 强制重置会改写用户 / 群的内容，弹确认框
  const [resetTarget, setResetTarget] = useState<FlaggedUGC | null>(null);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<"done" | "failed" | null>(null);
  const writing = useRef(false);

  // 两种处置共用提交闩锁，列表刷新失败时已确认的处置仍生效。
  const dispose = async (id: string, clear: boolean) => {
    if (writing.current) return;
    writing.current = true;
    setSaving(true);
    setNotice(null);
    try {
      await (clear ? resetFlaggedUGC(id) : dismissFlaggedUGC(id));
      updateList((rows) => rows.filter((row) => row.id !== id));
      setNotice("done");
      await refresh();
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "AbortError")) setNotice("failed");
    } finally {
      writing.current = false;
      setSaving(false);
    }
  };

  const changePage = (next: number) => {
    setNotice(null);
    setPage(next);
  };

  const headers = [
    t("admin.ugc.colType"),
    t("admin.ugc.colContent"),
    t("admin.ugc.colHit"),
    t("admin.ugc.colOwner"),
    t("admin.messages.colTime"),
    t("admin.users.colActions"),
  ];

  const TYPE_KEY: Record<string, string> = {
    nickname: "admin.ugc.typeNickname",
    bio: "admin.ugc.typeBio",
    status: "admin.ugc.typeStatus",
    group_name: "admin.ugc.typeGroupName",
    announcement: "admin.ugc.typeAnnouncement",
    moment_post: "admin.ugc.typeMomentPost",
    moment_comment: "admin.ugc.typeMomentComment",
  };

  // 朋友圈两类没有「默认值」可退回，处置就是删掉那一条：按钮与确认文案照实说删除，
  // 后端仍走同一个 reset 接口按类型分派
  const isMomentType = (u: FlaggedUGC) =>
    u.ugc_type === "moment_post" || u.ugc_type === "moment_comment";

  const resetLabel = (u: FlaggedUGC | null) => {
    if (u?.ugc_type === "status") return "admin.ugc.resetStatus";
    if (u && isMomentType(u)) return "common.delete";
    return "admin.ugc.reset";
  };

  const HANDLED_TABS = [
    { value: "false", label: t("admin.moderation.statusPending") },
    { value: "true", label: t("admin.moderation.statusHandled") },
    { value: "all", label: t("admin.conversations.typeAll") },
  ] as const;

  return (
    <>
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <div className="inline-flex rounded-lg bg-surface-container p-1">
          {HANDLED_TABS.map(({ value, label }) => (
            <button
              key={value}
              type="button"
              disabled={saving}
              onClick={() => {
                setHandled(value);
                changePage(1);
              }}
              className={cn(
                "rounded-md px-3 py-1.5 text-label-lg font-medium transition-all",
                handled === value
                  ? "bg-surface text-on-surface shadow-elevation-1"
                  : "text-on-surface-variant hover:text-on-surface",
              )}
            >
              {label}
            </button>
          ))}
        </div>
        {notice === "failed" && (
          <span role="alert" className="text-body-sm text-error">
            {t("admin.ugc.actionFailed")}
          </span>
        )}
        {notice === "done" && query.error !== "failed" && (
          <span role="status" className="text-body-sm text-on-surface-variant">
            {t("admin.ugc.actionDone")}
          </span>
        )}
      </div>

      <DataTable
        headers={headers}
        query={query}
        loadError={notice === "done" ? t("admin.ugc.refreshFailed") : undefined}
      >
        {list.map((u) => (
          <tr
            key={u.id}
            className="border-b border-outline-variant last:border-0 hover:bg-surface-container-low"
          >
            <td className="px-4 py-3 text-body-md text-on-surface">
              {t(TYPE_KEY[u.ugc_type] ?? "admin.ugc.colType")}
            </td>
            <td className="max-w-xs px-4 py-3 text-body-md text-on-surface">
              <p className="line-clamp-2">{u.content}</p>
            </td>
            <td className="px-4 py-3">
              <span className="rounded bg-error-container px-2 py-0.5 text-label-sm text-error-on-container">
                {u.hit_word}
              </span>
            </td>
            <td className="max-w-[140px] truncate px-4 py-3 font-mono text-xs text-on-surface-variant">
              {u.user_id ?? "—"}
            </td>
            <td className="whitespace-nowrap px-4 py-3 text-body-md text-on-surface-variant">
              {new Date(u.created_at).toLocaleString()}
            </td>
            <td className="space-x-3 whitespace-nowrap px-4 py-3">
              {u.handled_at == null && (
                <>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => setResetTarget(u)}
                    className="text-label-lg text-error enabled:hover:underline disabled:opacity-50"
                  >
                    {t(resetLabel(u))}
                  </button>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => void dispose(u.id, false)}
                    className="text-label-lg text-primary enabled:hover:underline disabled:opacity-50"
                  >
                    {t("admin.moderation.approve")}
                  </button>
                </>
              )}
            </td>
          </tr>
        ))}
      </DataTable>
      <Pager
        page={page}
        totalPages={totalPages}
        total={total}
        onPage={changePage}
        disabled={saving || (loading && total === null)}
      />

      <ConfirmDialog
        open={resetTarget !== null}
        title={t(resetLabel(resetTarget))}
        message={t(
          resetTarget?.ugc_type === "status"
            ? "admin.ugc.resetStatusConfirm"
            : resetTarget && isMomentType(resetTarget)
              ? "admin.ugc.deleteConfirm"
              : "admin.ugc.resetConfirm",
        )}
        danger
        onConfirm={() => {
          const target = resetTarget;
          setResetTarget(null);
          if (target) void dispose(target.id, true);
        }}
        onCancel={() => setResetTarget(null)}
      />
    </>
  );
}
/** 展示各类待处置的审核记录。 */
export function ModerationQueuePage() {
  const { t } = useTranslation();
  const [tab, setTab] = useState<"flagged" | "ugc" | "packs" | "reports">("flagged");

  return (
    <div>
      <div className="mb-4 flex items-center justify-between">
        <h1 className="text-title-lg font-semibold text-on-surface">{t("admin.nav.moderation")}</h1>
        <div className="inline-flex rounded-lg bg-surface-container p-1">
          {(
            [
              { value: "flagged", label: t("admin.moderation.tabFlagged") },
              { value: "ugc", label: t("admin.moderation.tabUGC") },
              { value: "packs", label: t("admin.moderation.tabPacks") },
              { value: "reports", label: t("admin.moderation.tabReports") },
            ] as const
          ).map(({ value, label }) => (
            <button
              key={value}
              onClick={() => setTab(value)}
              className={cn(
                "rounded-md px-3 py-1.5 text-label-lg font-medium transition-all",
                tab === value
                  ? "bg-surface text-on-surface shadow-elevation-1"
                  : "text-on-surface-variant hover:text-on-surface",
              )}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {tab === "flagged" && <FlaggedTab />}
      {tab === "ugc" && <FlaggedUGCTab />}
      {tab === "packs" && <FlaggedPacksTab />}
      {tab === "reports" && <ReportsTab />}
    </div>
  );
}
