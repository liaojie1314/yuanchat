/** 分页请求与其查询条件绑定，刷新失败保留同一查询的数据。 */
import { act, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError } from "@yuanchat/shared";
import { usePagedQuery } from "../hooks/usePagedQuery";
import type { Page } from "../api";

let root: Root;
let query: ReturnType<typeof usePagedQuery<string>>;
const fetcher = vi.fn<(q: string, page: number) => Promise<Page<string>>>();

function Probe() {
  const current = usePagedQuery(fetcher);
  useLayoutEffect(() => {
    query = current;
  }, [current]);
  return null;
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.useFakeTimers();
  fetcher.mockReset();
  root = createRoot(document.createElement("div"));
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
});

async function mount() {
  await act(async () => root.render(<Probe />));
  await act(async () => vi.runOnlyPendingTimersAsync());
}

it("首屏失败无总数，成功重试才得到真实空结果", async () => {
  fetcher.mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ total: 0, list: [] });
  await mount();
  expect(query).toMatchObject({ loading: false, error: "failed", total: null });
  await act(async () => expect(await query.refresh()).toBe("loaded"));
  expect(query).toMatchObject({ loading: false, error: null, total: 0 });
});

it("同一查询刷新失败保留快照，权限取消时清除旧记录", async () => {
  fetcher
    .mockResolvedValueOnce({ total: 1, list: ["visible"] })
    .mockRejectedValueOnce(new Error("offline"))
    .mockRejectedValueOnce(new ApiError(403, "forbidden"));
  await mount();
  await act(async () => expect(await query.refresh()).toBe("failed"));
  expect(query).toMatchObject({ loading: false, error: "failed", total: 1, list: ["visible"] });
  await act(async () => expect(await query.refresh()).toBe("failed"));
  expect(query).toMatchObject({ loading: false, error: "forbidden", total: null, list: [] });
});

it("关键词变更时立即隐藏旧结果，旧响应无法覆盖新查询", async () => {
  let finishOld!: (value: Page<string>) => void;
  fetcher
    .mockResolvedValueOnce({ total: 1, list: ["old"] })
    .mockReturnValueOnce(new Promise((resolve) => (finishOld = resolve)))
    .mockResolvedValueOnce({ total: 1, list: ["new"] });
  await mount();
  let refresh!: ReturnType<typeof query.refresh>;
  await act(async () => {
    refresh = query.refresh();
  });
  expect(query).toMatchObject({ loading: true, list: ["old"] });
  await act(async () => query.search("new"));
  expect(query).toMatchObject({ loading: true, list: [] });
  await act(async () => vi.runOnlyPendingTimersAsync());
  await act(async () => finishOld({ total: 1, list: ["late"] }));
  expect(await refresh).toBe("superseded");
  expect(query).toMatchObject({ loading: false, error: null, list: ["new"] });
});

it("只延迟变更后的搜索词，翻页立即读取", async () => {
  fetcher.mockResolvedValue({ total: 30, list: ["visible"] });
  await mount();
  await act(async () => query.search("yuan"));
  await act(async () => vi.advanceTimersByTimeAsync(299));
  expect(fetcher).toHaveBeenCalledTimes(1);
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(fetcher).toHaveBeenLastCalledWith("yuan", 1);
  await act(async () => query.setPage(2));
  await act(async () => vi.advanceTimersByTimeAsync(0));
  expect(fetcher).toHaveBeenLastCalledWith("yuan", 2);
});

it("过期会话请求取消时清除快照，且没有列表错误或假空结果", async () => {
  fetcher
    .mockResolvedValueOnce({ total: 1, list: ["visible"] })
    .mockRejectedValueOnce(new DOMException("", "AbortError"));
  await mount();
  await act(async () => expect(await query.refresh()).toBe("superseded"));
  expect(query).toMatchObject({
    hasResult: false,
    loading: false,
    error: null,
    total: null,
    list: [],
  });
});
