import { delay, http, HttpResponse } from "msw";

type Scenario = "normal" | "empty" | "error" | "slow";

/** 为个人状态审核创建独立的 MSW 队列。
 * @param scenarios - 可独立切换读取与处置的正常、空、错误和延迟响应。
 * @returns 可交给 MSW worker 或 server 的请求处理器。
 */
export function createStatusModerationHandlers(scenarios: { list: Scenario; write: Scenario }) {
  const status = {
    id: "80c172d0-5224-4c8e-9d8d-c5ed29eb934b",
    ugc_type: "status",
    content: "个人状态中的测试词",
    hit_word: "测试词",
    user_id: "0353365a-6f5c-4775-9b4b-74f78fef4dc8",
    created_at: "2026-11-08T01:00:00Z",
    handled_at: undefined as string | undefined,
  };
  const queue = "*/api/v1/admin/flagged-ugc";
  const page = (request: Request, data: unknown[]) => {
    const url = new URL(request.url);
    return HttpResponse.json({
      code: 0,
      message: "ok",
      data,
      total: data.length,
      page: Number(url.searchParams.get("page") ?? 1),
      size: Number(url.searchParams.get("size") ?? 20),
    });
  };
  const failure = (code: number, message: string) =>
    HttpResponse.json({ code, message }, { status: code });

  const resolve = async (id: unknown, action: "reset" | "dismissed") => {
    const scenario = scenarios.write;
    if (scenario === "slow") await delay(350);
    if (scenario === "error") return failure(500, "dispose flagged ugc failed");
    if (scenario === "empty" || id !== status.id) return failure(404, "flagged ugc not found");
    status.handled_at ??= "2026-11-08T01:10:00Z";
    return HttpResponse.json({ code: 0, message: "ok", data: { [action]: true } });
  };

  return [
    // 进入审核页时的初始消息页签没有命中。
    http.get("*/api/v1/admin/messages", ({ request }) => page(request, [])),
    http.get(queue, async ({ request }) => {
      const scenario = scenarios.list;
      if (scenario === "slow") await delay(350);
      if (scenario === "error") return failure(500, "list flagged ugc failed");
      const params = new URL(request.url).searchParams;
      const handled = params.get("handled") ?? "false";
      const type = params.get("type");
      const matchesHandled =
        handled === "all" || (handled === "true") === Boolean(status.handled_at);
      const matchesType = !type || type === status.ugc_type;
      return page(request, scenario !== "empty" && matchesHandled && matchesType ? [status] : []);
    }),
    http.post(queue + "/:id/reset", ({ params }) => resolve(params.id, "reset")),
    http.delete(queue + "/:id", ({ params }) => resolve(params.id, "dismissed")),
  ];
}
