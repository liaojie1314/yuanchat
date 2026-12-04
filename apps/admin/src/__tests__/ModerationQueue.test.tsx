import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeAll, beforeEach, afterAll, afterEach, expect, it, vi } from "vitest";
import i18n from "@yuanchat/design-system/i18n";
import { createStatusModerationHandlers } from "@yuanchat/shared/mocks/adminModeration";
import { server } from "@yuanchat/shared/mocks/server";
import { ModerationQueuePage } from "../pages/ModerationQueue";

type Scenarios = Parameters<typeof createStatusModerationHandlers>[0];
let scenarios: Scenarios;
let root: Root;
let host: HTMLDivElement;

beforeAll(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  await i18n.changeLanguage("zh-CN");
  server.listen({ onUnhandledRequest: "error" });
});

beforeEach(() => {
  scenarios = { list: "normal", write: "normal" };
  server.use(...createStatusModerationHandlers(scenarios));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  server.resetHandlers();
});

afterAll(() => server.close());

function button(label: string, container: ParentNode = host) {
  const match = [...container.querySelectorAll("button")].find(
    (node) => node.textContent === label,
  );
  if (!match) throw new Error(`找不到按钮：${label}`);
  return match;
}

async function mount() {
  await act(async () => root.render(<ModerationQueuePage />));
  await act(async () => button("UGC 审核").click());
}

async function waitForRender(assertion: () => void) {
  await vi.waitFor(
    async () => {
      await act(async () => new Promise<void>((resolve) => setTimeout(resolve, 15)));
      assertion();
    },
    { interval: 1, timeout: 2000 },
  );
}

async function waitForText(text: string, selector = "tbody") {
  await waitForRender(() =>
    expect(host.querySelector(selector)?.textContent ?? "").toContain(text),
  );
}

async function confirmReset() {
  await act(async () => button("清除状态文本").click());
  const dialog = document.body.querySelector('[role="dialog"]')!;
  expect(dialog.textContent).toContain("仅当当前状态文本仍与这条记录一致时才会清除");
  await act(async () => button("确认", dialog).click());
}

it("将状态归类并在确认清除后关闭审核项", async () => {
  await mount();
  await waitForText("个人状态中的测试词");
  expect(host.querySelector("tbody td")?.textContent).toBe("个人状态");
  await confirmReset();
  await waitForText("审核已处理", '[role="status"]');
  await waitForText("暂无数据");
  await waitForRender(() => expect(button("已处置").disabled).toBe(false));
  await act(async () => button("已处置").click());
  await waitForText("个人状态中的测试词");
  expect(host.querySelector("tbody button")).toBeNull();
});

it("放行失败时保留待处理项，重试期间禁用审批按钮", async () => {
  await mount();
  await waitForText("个人状态中的测试词");
  scenarios.write = "error";
  await act(async () => button("通过").click());
  await waitForText("审核处理失败，请重试", '[role="alert"]');
  expect(host.querySelector("tbody")?.textContent).toContain("个人状态中的测试词");
  scenarios.write = "slow";
  await act(async () => button("通过").click());
  expect(button("通过").disabled).toBe(true);
  expect(button("清除状态文本").disabled).toBe(true);
  await waitForText("暂无数据");
});

it("清除已确认但刷新失败时仍显示处置已完成", async () => {
  await mount();
  await waitForText("个人状态中的测试词");
  scenarios.list = "error";
  await confirmReset();
  await waitForText("审核已处理，列表刷新失败", '[role="alert"]');
  expect(host.querySelector("tbody button")).toBeNull();
  scenarios.list = "normal";
  await act(async () => button("重试").click());
  await waitForText("暂无数据");
});

it.each([
  ["empty", "暂无数据"],
  ["error", "列表加载失败"],
] as const)("正确呈现审核列表的 %s 响应", async (scenario, message) => {
  scenarios.list = scenario;
  await mount();
  await waitForText(message);
});

it("审核列表延迟时先展示骨架占位", async () => {
  scenarios.list = "slow";
  await mount();
  expect(host.querySelector('table[aria-busy="true"]')).not.toBeNull();
  expect(host.querySelector("tbody")?.textContent).not.toContain("暂无数据");
  await waitForText("个人状态中的测试词");
});
