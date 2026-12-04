/**
 * 管理端通用 UI 片段：搜索框、数据表、分页条、加载骨架
 */
import { Search } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { ReactNode } from "react";
import type { usePagedQuery } from "../hooks/usePagedQuery";

/**
 * 列表页检索框（受控）。
 *
 * @param value - 当前检索词
 * @param onChange - 检索词变化回调（防抖由 usePagedQuery 负责）
 * @param placeholder - 占位文案
 */
export function SearchBox({
  value,
  onChange,
  placeholder,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
}) {
  return (
    <div className="flex w-80 items-center gap-2 rounded-lg border border-outline-variant bg-surface-container-low px-3 py-2">
      <Search size={16} className="shrink-0 text-on-surface-variant" />
      <input
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className="w-full bg-transparent text-body-md text-on-surface outline-none placeholder:text-on-surface-variant"
      />
    </div>
  );
}

/**
 * 数据表外壳：表头固定由 headers 渲染，行内容由调用方以 `<tr>` 传入。
 *
 * @param headers - 列标题（已翻译），列数以它为准
 * @param query - 分页状态及重试入口。
 * @param children - 查询返回的数据行。
 * @param skeletonRows - 加载占位的行数，与分页大小一致。
 * @param skeletonLines - 每行的占位条数。
 * @param minContentHeight - 媒体列的固定占位高度。
 * @param loadError - 写入已确认但随后读取失败时显示的提示。
 */
export function DataTable({
  headers,
  query,
  children,
  skeletonRows,
  skeletonLines,
  minContentHeight,
  loadError,
}: {
  headers: string[];
  query?: Pick<
    ReturnType<typeof usePagedQuery<unknown>>,
    "list" | "hasResult" | "loading" | "error" | "refresh"
  >;
  children: ReactNode;
  skeletonRows?: number;
  skeletonLines?: number;
  minContentHeight?: number;
  loadError?: string;
}) {
  const { t } = useTranslation();
  const error = query?.error;
  const retry = error && (
    <>
      <span role="alert" className="text-error">
        {error === "forbidden"
          ? t("admin.common.forbidden")
          : (loadError ?? t("admin.common.loadFailed"))}
      </span>
      <button
        type="button"
        onClick={() => void query?.refresh()}
        className="ml-3 text-primary hover:underline"
      >
        {t("common.retry")}
      </button>
    </>
  );
  return (
    <div className="overflow-x-auto rounded-lg border border-outline-variant">
      {query && (
        <div className="flex min-h-8 flex-wrap items-center px-4 text-body-sm">
          {query.hasResult && retry}
          {query.loading && <span role="status">{t("common.loading")}</span>}
        </div>
      )}
      <table aria-busy={query?.loading || undefined} className="w-full text-left">
        <thead>
          <tr className="border-b border-outline-variant bg-surface-container-low">
            {headers.map((h) => (
              <th key={h} className="px-4 py-3 text-label-md font-medium text-on-surface-variant">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {query?.loading && !query.hasResult && (
            <SkeletonRows
              cols={headers.length}
              rows={skeletonRows}
              lines={skeletonLines}
              minContentHeight={minContentHeight}
            />
          )}
          {query?.hasResult && !error && query.list.length === 0 && (
            <EmptyRow colSpan={headers.length} />
          )}
          {children}
          {error && !query?.hasResult && (
            <tr>
              <td colSpan={headers.length} className="px-4 py-5 text-center text-body-md">
                {retry}
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

/**
 * 分页条：总数 + 上一页 / 下一页。
 *
 * @param page - 当前页码（从 1 起）
 * @param totalPages - 总页数（至少 1）
 * @param total - 记录总数，首次读取结果前为 null
 * @param onPage - 翻页回调
 * @param disabled - 首次读取或写入期间暂停翻页
 */
export function Pager({
  page,
  totalPages,
  total,
  onPage,
  disabled = false,
}: {
  page: number;
  totalPages: number;
  total: number | null;
  onPage: (p: number) => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  if (total === null && page === 1) return null;
  return (
    <div className="flex items-center justify-between pt-4">
      <span className="text-label-md text-on-surface-variant">
        {total === null ? null : t("admin.common.total", { count: total })}
      </span>
      <div className="flex items-center gap-2">
        <button
          disabled={disabled || page <= 1}
          onClick={() => onPage(page - 1)}
          className="rounded-lg border border-outline-variant px-3 py-1.5 text-label-lg text-on-surface hover:bg-surface-container disabled:opacity-40"
        >
          {t("admin.common.prev")}
        </button>
        <span className="text-label-md text-on-surface-variant">
          {total === null ? page : `${page} / ${totalPages}`}
        </span>
        <button
          disabled={disabled || page >= totalPages}
          onClick={() => onPage(page + 1)}
          className="rounded-lg border border-outline-variant px-3 py-1.5 text-label-lg text-on-surface hover:bg-surface-container disabled:opacity-40"
        >
          {t("admin.common.next")}
        </button>
      </div>
    </div>
  );
}

/**
 * 表格加载骨架行 — 所有列表页首屏加载期的占位。
 *
 * 占位条与真实单元格共用 `px-4 py-3` 与 `text-body-md`，条高由一个 `&nbsp;`
 * 的行盒自然撑出：不写死 px，字体 / 行高怎么变，
 * 骨架行高都恒等于真实单行行高。真实内容是两行的页面（如用户页的
 * 昵称 + 元聊号）传 `lines={2}` 对齐。
 *
 * `rows` 默认 20，即列表页的分页 size：满页数据时骨架与真实表格等高，
 * 位移为零。不足一页时骨架更高，被顶到首屏之外的分页条回落不计入 CLS；
 * 反过来（骨架矮、数据到达把可见的分页条向下顶）才是真正的跳动，
 * 所以宁可高不可矮。
 *
 * @param cols - 列数，直接传 headers.length
 * @param rows - 占位行数，默认 20（与列表页 size 对齐）
 * @param lines - 单行内的文本行数，默认 1
 * @param minContentHeight - 占位条的最小高度
 */
export function SkeletonRows({
  cols,
  rows = 20,
  lines = 1,
  minContentHeight,
}: {
  cols: number;
  rows?: number;
  lines?: number;
  minContentHeight?: number;
}) {
  return (
    <>
      {Array.from({ length: rows }, (_, r) => (
        <tr key={r} aria-hidden="true" className="border-b border-outline-variant last:border-0">
          {Array.from({ length: cols }, (_, c) => (
            <td key={c} className="px-4 py-3 text-body-md">
              {Array.from({ length: lines }, (_, l) => (
                <div
                  key={l}
                  style={{ minHeight: minContentHeight }}
                  className="w-3/4 animate-pulse rounded bg-surface-container-high"
                >
                  &nbsp;
                </div>
              ))}
            </td>
          ))}
        </tr>
      ))}
    </>
  );
}

/**
 * 空状态行（加载结束且无数据时渲染）。
 *
 * @param colSpan - 跨列数，传 headers.length
 */
export function EmptyRow({ colSpan }: { colSpan: number }) {
  const { t } = useTranslation();
  return (
    <tr>
      <td colSpan={colSpan} className="px-4 py-10 text-center text-body-md text-on-surface-variant">
        {t("common.noData")}
      </td>
    </tr>
  );
}
