/** 真实版本页交互：失败不能伪装成已修改灰度，也不能产生未处理拒绝。 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import i18n from "@yuanchat/design-system/i18n";
import { ApiError } from "@yuanchat/shared";
const api = vi.hoisted(() => ({
  listReleases: vi.fn(),
  updateRelease: vi.fn(),
  publishRelease: vi.fn(),
  rollbackRelease: vi.fn(),
  createRelease: vi.fn(),
}));
vi.mock("../api", async (original) => ({ ...(await original<object>()), ...api }));
import { ReleasesPage } from "../pages/Releases";

let root: Root;
let host: HTMLDivElement;
const release = {
  id: "r1",
  platform: "linux",
  arch: "x86_64",
  version: "0.9.0",
  channel: "stable",
  rollout: 100,
  mandatory: false,
  size: 10,
  notes: "",
  object_key: "releases/test.AppImage",
  status: "draft",
  created_at: "2026-11-03T00:00:00Z",
};

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.useFakeTimers();
  Object.values(api).forEach((fn) => fn.mockReset());
  api.listReleases.mockResolvedValue({ list: [release], total: 1 });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
});

async function mount() {
  await act(async () => root.render(<ReleasesPage />));
  await act(async () => vi.runOnlyPendingTimersAsync());
}
function button(key: string, scope: ParentNode = host) {
  const found = Array.from(scope.querySelectorAll("button")).find(
    (b) => b.textContent?.trim() === i18n.t(key),
  );
  if (!found) throw new Error(`missing button: ${key}`);
  return found;
}
async function editRollout(value: string) {
  await act(async () => button("common.edit").click());
  const input = host.querySelector<HTMLInputElement>("tbody input")!;
  await changeInput(input, value);
  await act(async () => input.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
  return input;
}
async function changeInput(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function combobox(key: string, scope: ParentNode = host): HTMLButtonElement {
  const label = i18n.t(key);
  const control = scope.querySelector<HTMLButtonElement>(
    `[role="combobox"][aria-label="${label}"]`,
  );
  if (!control) throw new Error(`missing selector: ${key}`);
  return control;
}

const choose = async (control: HTMLButtonElement, label: string) => {
  if (control.getAttribute("aria-expanded") !== "true") await act(async () => control.click());
  const option = Array.from(host.querySelectorAll<HTMLElement>('[role="option"]')).find(
    (node) => node.textContent?.trim() === label,
  );
  if (!option) throw new Error(`missing option: ${label}`);
  await act(async () => option.click());
};

it("显式灰度保存失败时保留草稿，并给出可见错误", async () => {
  api.updateRelease.mockRejectedValue(new Error("503 internal path"));
  await mount();
  const input = await editRollout("0");
  expect(api.updateRelease).not.toHaveBeenCalled();
  await act(async () => button("common.save").click());
  expect(input.value).toBe("0");
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(
    i18n.t("admin.releases.actionFailed"),
  );
});

it.each(["", "0.5", "1e2", " 10", "101"])("灰度输入 %s 不会当成合法整数提交", async (value) => {
  api.updateRelease.mockResolvedValue({ updated: true });
  await mount();
  const input = await editRollout(value);
  await act(async () => button("common.save").click());
  expect(api.updateRelease).not.toHaveBeenCalled();
  expect(input.value).toBe(value);
});

it("失焦后取消草稿，不提交也不改变已保存百分比", async () => {
  await mount();
  await editRollout("25");
  await act(async () => button("common.cancel").click());
  expect(api.updateRelease).not.toHaveBeenCalled();
  expect(host.querySelector("tbody input")).toBeNull();
  expect(host.querySelector("tbody")?.textContent).toContain("100%");
});

it("灰度写成功但列表刷新失败时仍显示确认比例", async () => {
  api.listReleases
    .mockResolvedValueOnce({ list: [release], total: 1 })
    .mockRejectedValue(new Error("offline"));
  api.updateRelease.mockResolvedValue({ updated: true });
  await mount();
  await editRollout("25");
  await act(async () => button("common.save").click());
  expect(api.updateRelease).toHaveBeenCalledTimes(1);
  expect(api.updateRelease).toHaveBeenCalledWith("r1", { rollout: 25 });
  expect(host.querySelector("tbody")?.textContent).toContain("25%");
  expect(host.textContent).toContain(i18n.t("admin.releases.savedRefreshFailed"));
  api.listReleases.mockResolvedValue({ list: [{ ...release, rollout: 25 }], total: 1 });
  await act(async () => button("common.retry").click());
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.querySelector("tbody")?.textContent).toContain("25%");
});

it("灰度编辑可用 Esc 取消，组合输入期间的回车不会提交", async () => {
  await mount();
  const input = await editRollout("25");
  await act(async () => {
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }),
    );
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  expect(api.updateRelease).not.toHaveBeenCalled();
  expect(host.querySelector("tbody input")).toBeNull();
  expect(host.querySelector("tbody")?.textContent).toContain("100%");
});

it("输入零后连续提交只发一次更新", async () => {
  api.updateRelease.mockResolvedValue({ updated: true });
  api.listReleases
    .mockResolvedValueOnce({ list: [release], total: 1 })
    .mockResolvedValue({ list: [{ ...release, rollout: 0 }], total: 1 });
  await mount();
  const input = await editRollout("0");
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    button("common.save").click();
  });
  expect(api.updateRelease).toHaveBeenCalledTimes(1);
  expect(api.updateRelease).toHaveBeenCalledWith("r1", { rollout: 0 });
  expect(host.querySelector("tbody")?.textContent).toContain("0%");
});

it("新登记拒绝空白灰度值", async () => {
  await mount();
  await act(async () => button("admin.releases.create").click());
  await changeInput(host.querySelector('form input[inputmode="numeric"]')!, "");
  await act(async () =>
    host
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
  );
  expect(api.createRelease).not.toHaveBeenCalled();
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(
    i18n.t("admin.releases.rolloutInvalid"),
  );
});

it("Android 登记时可选择精确 ABI 并提交 APK 摘要与字节数", async () => {
  api.createRelease.mockResolvedValue(release);
  await mount();
  await act(async () => button("admin.releases.create").click());
  const form = host.querySelector("form")!;
  const platform = combobox("admin.releases.platform", form);
  const arch = combobox("admin.releases.arch", form);
  await act(async () => arch.click());
  expect(host.querySelector('[role="listbox"]')?.textContent).not.toContain("apk-x86_64");
  await act(async () => arch.click());
  await choose(platform, "android");
  expect(arch.textContent).toBe("aarch64");
  await act(async () => arch.click());
  expect(
    Array.from(host.querySelectorAll('[role="option"]')).map((option) => option.textContent),
  ).toEqual(expect.arrayContaining(["apk-arm64-v8a", "apk-armeabi-v7a", "apk-x86", "apk-x86_64"]));
  await choose(arch, "apk-x86_64");
  await choose(combobox("admin.releases.channel", form), "beta");
  await changeInput(form.querySelector('input[placeholder="0.8.0"]')!, "0.8.0");
  await changeInput(form.querySelector('input[placeholder^="releases/"]')!, "releases/x86_64.apk");
  const digest = "a".repeat(64);
  await changeInput(form.querySelector("input[pattern]")!, digest);
  await changeInput(form.querySelector('input[type="number"]')!, "24239367");
  expect(form.checkValidity()).toBe(true);
  await act(async () => form.requestSubmit());
  expect(api.createRelease).toHaveBeenCalledWith(
    expect.objectContaining({
      platform: "android",
      arch: "apk-x86_64",
      channel: "beta",
      sha256: digest,
      size: 24239367,
    }),
  );
});

it("平台和状态筛选可用键盘确认，Escape 放弃临时焦点", async () => {
  await mount();
  const platform = combobox("admin.releases.platform");
  const press = async (key: string) =>
    act(async () => platform.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })));
  platform.focus();
  await press("ArrowDown");
  await press("End");
  const activeId = platform.getAttribute("aria-activedescendant")!;
  expect(document.getElementById(activeId)?.textContent).toBe("android");
  await press("Escape");
  expect(platform.textContent).toBe(i18n.t("admin.releases.allPlatforms"));
  expect(document.activeElement).toBe(platform);
  await press("ArrowDown");
  await press("End");
  await press("Enter");
  await choose(combobox("admin.releases.status"), i18n.t("admin.releases.statusPublished"));
  await act(async () => vi.runOnlyPendingTimersAsync());
  expect(api.listReleases).toHaveBeenLastCalledWith(
    { platform: "android", status: "published" },
    1,
  );
  expect(host.querySelector("select")).toBeNull();
});

it("首屏读取失败显示重试，成功后才显示空结果", async () => {
  api.listReleases
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValue({ list: [], total: 0 });
  await act(async () => root.render(<ReleasesPage />));
  expect(host.querySelector('[aria-busy="true"]')).not.toBeNull();
  expect(host.querySelector("tbody")?.textContent).not.toContain(i18n.t("common.noData"));
  await act(async () => vi.runOnlyPendingTimersAsync());
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(i18n.t("admin.common.loadFailed"));
  expect(host.querySelector("tbody")?.textContent).not.toContain(i18n.t("common.noData"));
  await act(async () => button("common.retry").click());
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.querySelector("tbody")?.textContent).toContain(i18n.t("common.noData"));
});

it.each(["publish", "rollback"])("%s 失败保留版本状态并允许重新确认", async (action) => {
  if (action === "rollback")
    api.listReleases.mockResolvedValue({ list: [{ ...release, status: "published" }], total: 1 });
  const call = action === "publish" ? api.publishRelease : api.rollbackRelease;
  call.mockRejectedValueOnce(new Error("503 backend unavailable"));
  await mount();
  await act(async () => button(`admin.releases.${action}`).click());
  await act(async () =>
    button("common.confirm", document.body.querySelector('[role="dialog"]')!).click(),
  );
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(
    i18n.t("admin.releases.actionFailed"),
  );
  call.mockResolvedValue({ status: action === "publish" ? "published" : "rolled_back" });
  await act(async () => button(`admin.releases.${action}`).click());
  await act(async () =>
    button("common.confirm", document.body.querySelector('[role="dialog"]')!).click(),
  );
  expect(call).toHaveBeenCalledTimes(2);
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it("重复登记使用翻译提示，不展示后端原始异常", async () => {
  api.createRelease.mockRejectedValue(new ApiError(409, "raw backend duplicate"));
  await mount();
  await act(async () => button("admin.releases.create").click());
  await act(async () =>
    host
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
  );
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(
    i18n.t("admin.releases.duplicate"),
  );
  expect(host.querySelector("form")).not.toBeNull();
});
