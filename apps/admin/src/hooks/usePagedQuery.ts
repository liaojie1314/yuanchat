/** 管理列表的搜索、翻页和刷新状态。 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ApiError } from "@yuanchat/shared";
import type { Page } from "../api";

type QueryKey = { q: string; page: number; version: unknown };
type QueryError = "failed" | "forbidden";
type LoadOutcome = "loaded" | "failed" | "superseded";

interface QueryFrame<T> {
  key: QueryKey;
  result: Page<T> | null;
  error: QueryError | null;
  loading: boolean;
}

/**
 * 仅将请求结果交给当前查询，保留同查询刷新前的成功快照。
 * @param fetcher - 按关键词与页码读取列表。
 * @param size - 服务端分页大小。
 * @param version - 非关键词的筛选条件标记。
 * @param initialQ - 深链传入的初始关键词。
 * @returns 页状态、刷新结果及写成功后的列表更新入口。
 */
export function usePagedQuery<T>(
  fetcher: (q: string, page: number) => Promise<Page<T>>,
  size = 20,
  version: unknown = 0,
  initialQ = "",
) {
  const [q, setQ] = useState(initialQ);
  const [page, setPage] = useState(1);
  const key = useMemo(() => ({ q, page, version }), [q, page, version]);
  const [frame, setFrame] = useState<QueryFrame<T> | null>(null);
  const latest = useRef<{ key: QueryKey; fetcher: typeof fetcher } | null>(null);
  const requestState = useRef({ sequence: 0 });
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const lastSearch = useRef(initialQ);
  useLayoutEffect(() => {
    latest.current = { key, fetcher };
    return () => {
      latest.current = null;
    };
  }, [key, fetcher]);

  const refresh = useCallback(async (): Promise<LoadOutcome> => {
    if (!latest.current) return "superseded";
    const { key, fetcher } = latest.current;
    const state = requestState.current;
    clearTimeout(timer.current);
    const request = ++state.sequence;
    // 查询、刷新或卸载会让旧请求失效，包括其拒绝结果。
    const isCurrent = () => request === state.sequence && key === latest.current?.key;
    setFrame((prev) => ({
      key,
      result: prev?.key === key ? prev.result : null,
      error: null,
      loading: true,
    }));

    try {
      const result = await fetcher(key.q, key.page);
      if (!isCurrent()) return "superseded";
      setFrame({ key, result, error: null, loading: false });
      return "loaded";
    } catch (error) {
      if (!isCurrent()) return "superseded";
      // 管理 API 会取消失去会话归属的结果，移除该会话的旧快照。
      if (error instanceof DOMException && error.name === "AbortError") {
        setFrame({ key, result: null, error: null, loading: false });
        return "superseded";
      }
      const forbidden = error instanceof ApiError && error.code === 403;
      setFrame((prev) => ({
        key,
        result: !forbidden && prev?.key === key ? prev.result : null,
        error: forbidden ? "forbidden" : "failed",
        loading: false,
      }));
      return "failed";
    }
  }, []);

  useEffect(() => {
    const state = requestState.current;
    const wait = key.q && lastSearch.current !== key.q ? 300 : 0;
    lastSearch.current = key.q;
    timer.current = setTimeout(() => void refresh(), wait);
    return () => {
      clearTimeout(timer.current);
      state.sequence++;
    };
  }, [key, refresh]);

  const search = (next: string) => {
    setQ(next);
    setPage(1);
  };

  const updateList = (update: (rows: T[]) => T[]) => {
    if (!latest.current) return;
    const { key } = latest.current;
    setFrame((prev) =>
      prev?.key === key && prev.result
        ? { ...prev, result: { ...prev.result, list: update(prev.result.list) } }
        : prev,
    );
  };

  const view = frame?.key === key ? frame : null;
  const total = view?.result?.total ?? null;
  return {
    q,
    search,
    page,
    setPage,
    list: view?.result?.list ?? [],
    total,
    totalPages: Math.max(1, Math.ceil((total ?? 0) / size)),
    hasResult: total !== null,
    loading: view?.loading ?? true,
    error: view?.error ?? null,
    refresh,
    updateList,
  };
}
