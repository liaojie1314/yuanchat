/** 桌面检查更新使用稳定匿名灰度桶，插件异常不直接暴露给用户。 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import i18n from "@yuanchat/design-system/i18n";
const check = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/plugin-updater", () => ({ check }));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: vi.fn() }));
import { UpdateChecker } from "../components/UpdateChecker";

beforeEach(() => {
  check.mockReset();
  localStorage.setItem("yuanchat-device-uid", "hello");
});
afterEach(() => cleanup());

it("多次检查均传递相同 FNV 灰度桶，不传唯一设备 ID", async () => {
  check.mockResolvedValue(null);
  render(
    <MemoryRouter>
      <UpdateChecker />
    </MemoryRouter>,
  );
  fireEvent.click(screen.getByRole("button", { name: i18n.t("update.check") }));
  await waitFor(() =>
    expect(check).toHaveBeenCalledWith({
      headers: { "X-YuanChat-Update-Cohort": "23" },
      timeout: 10_000,
    }),
  );
  await screen.findByText(i18n.t("update.upToDate"));
  fireEvent.click(screen.getByRole("button", { name: i18n.t("update.check") }));
  await waitFor(() => expect(check).toHaveBeenCalledTimes(2));
  expect(check.mock.calls[1]).toEqual([
    { headers: { "X-YuanChat-Update-Cohort": "23" }, timeout: 10_000 },
  ]);
});

it("插件检查失败展示翻译，不展示原始异常", async () => {
  check.mockRejectedValue(new Error("private-path: TLS failure"));
  render(
    <MemoryRouter>
      <UpdateChecker />
    </MemoryRouter>,
  );
  fireEvent.click(screen.getByRole("button", { name: i18n.t("update.check") }));
  await screen.findByText(i18n.t("update.failed"));
  expect(screen.queryByText(/private-path/)).toBeNull();
});

it("关于页深链自动检查更新，而不是只有一个未工作的按钮", async () => {
  check.mockResolvedValue(null);
  render(
    <MemoryRouter initialEntries={["/settings?section=about&checkUpdate=1"]}>
      <UpdateChecker />
    </MemoryRouter>,
  );
  await waitFor(() => expect(check).toHaveBeenCalledTimes(1));
  await screen.findByText(i18n.t("update.upToDate"));
});

it("有更新时展示插件正文中的标题与列表，安装操作仍可用", async () => {
  check.mockResolvedValue({
    version: "0.9.0",
    body: "## 更新内容\n\n- 修复下载\n- **优化**连接",
    downloadAndInstall: vi.fn(),
  });
  render(
    <MemoryRouter>
      <UpdateChecker />
    </MemoryRouter>,
  );
  fireEvent.click(screen.getByRole("button", { name: i18n.t("update.check") }));
  await screen.findByRole("heading", { name: "更新内容" });
  expect(screen.getAllByRole("listitem")).toHaveLength(2);
  expect(
    screen.getByRole("button", { name: i18n.t("update.install") }).hasAttribute("disabled"),
  ).toBe(false);
});

it("缺失正文显示空态，下载失败后隐藏已失效的说明并允许重查", async () => {
  check.mockResolvedValue({
    version: "0.9.0",
    downloadAndInstall: vi.fn().mockRejectedValue(new Error("network failure")),
  });
  render(
    <MemoryRouter>
      <UpdateChecker />
    </MemoryRouter>,
  );
  fireEvent.click(screen.getByRole("button", { name: i18n.t("update.check") }));
  await screen.findByText(i18n.t("update.notesEmpty"));
  fireEvent.click(screen.getByRole("button", { name: i18n.t("update.install") }));
  await screen.findByText(i18n.t("update.failed"));
  expect(screen.queryByRole("region", { name: i18n.t("update.notes") })).toBeNull();
  check.mockResolvedValue(null);
  fireEvent.click(screen.getByRole("button", { name: i18n.t("update.check") }));
  await screen.findByText(i18n.t("update.upToDate"));
});

it("检查完成前不提前显示说明，检查按钮保持禁用", async () => {
  let finish!: (value: null) => void;
  check.mockReturnValue(
    new Promise<null>((resolve) => {
      finish = resolve;
    }),
  );
  render(
    <MemoryRouter>
      <UpdateChecker />
    </MemoryRouter>,
  );
  fireEvent.click(screen.getByRole("button", { name: i18n.t("update.check") }));
  expect(
    screen.getByRole("button", { name: i18n.t("update.check") }).hasAttribute("disabled"),
  ).toBe(true);
  expect(screen.queryByRole("region", { name: i18n.t("update.notes") })).toBeNull();
  finish(null);
  await screen.findByText(i18n.t("update.upToDate"));
});
