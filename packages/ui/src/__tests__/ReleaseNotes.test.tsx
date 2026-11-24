/** 更新说明的内容边界：HTML、图片与危险协议不能成为可执行或自动加载内容。 */
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import i18n from "@yuanchat/design-system/i18n";
import { __resetUrlOpener, setUrlOpener, useToastStore } from "@yuanchat/shared";
import { ReleaseNotes } from "../settings/ReleaseNotes";

afterEach(() => {
  __resetUrlOpener();
  useToastStore.setState({ toasts: [] });
});

it.each([undefined, "", "  \n\t"])("空正文 %j 展示本地化空态", (notes) => {
  render(<ReleaseNotes notes={notes} />);
  expect(screen.getByText(i18n.t("update.notesEmpty"))).toBeInTheDocument();
  expect(screen.queryByRole("link")).toBeNull();
});

it("标题、嵌套列表和代码保留语义，HTTP(S) 外链交给平台入口", async () => {
  const open = vi.fn();
  setUrlOpener(open);
  render(
    <ReleaseNotes
      notes={
        "## 更新\n\n1. 修复连接\n   - **稳定**\n\n```text\n<安全文本>\n```\n\n[详情](HTTPS://example.test/release?a=1&b=2)"
      }
    />,
  );
  expect(screen.getByRole("heading", { name: "更新" })).toBeInTheDocument();
  expect(screen.getAllByRole("listitem")).toHaveLength(2);
  expect(screen.getByText("<安全文本>").tagName).toBe("CODE");
  const link = screen.getByRole("link", { name: "详情" });
  expect(link).toHaveAttribute("href", "https://example.test/release?a=1&b=2");
  expect(fireEvent.click(link)).toBe(false);
  await waitFor(() => expect(open).toHaveBeenCalledWith("https://example.test/release?a=1&b=2"));
});

it("不渲染 HTML、远程图片或危险协议链接", () => {
  const { container } = render(
    <ReleaseNotes
      notes={
        '<script>alert(1)</script>\n\n<img src="https://tracker.test/pixel" onerror="alert(1)">\n\n![跟踪](https://tracker.test/pixel)\n\n[脚本](javascript:alert%281%29) [文件](file:///private) [数据](data:text/html,evil) [原生](intent://app) [相对](/settings)'
      }
    />,
  );
  expect(container.querySelector("script, img, iframe, a")).toBeNull();
  expect(screen.getByText("脚本")).toBeInTheDocument();
  expect(screen.getByText("相对")).toBeInTheDocument();
});

it("缺少 Object.hasOwn 的旧 WebView 复用入口补丁后仍渲染实际 Markdown", async () => {
  const objectCtor = Object as ObjectConstructor & {
    hasOwn?: (target: object, key: PropertyKey) => boolean;
  };
  const original = objectCtor.hasOwn;
  const classes = document.documentElement.className;
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    objectCtor.hasOwn = undefined;
    expect(() => render(<ReleaseNotes notes="## 兼容说明" />)).toThrow(/hasOwn/);
    cleanup();
    vi.resetModules();
    await import("../../../shared/src/polyfills");
    render(<ReleaseNotes notes={"## 兼容说明\n\n[详情](https://example.test/release)"} />);
    expect(screen.getByRole("heading", { name: "兼容说明" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "详情" })).toHaveAttribute(
      "href",
      "https://example.test/release",
    );
  } finally {
    objectCtor.hasOwn = original;
    document.documentElement.className = classes;
    consoleError.mockRestore();
  }
});

it("外链打开失败给出翻译提示，不展示原始异常", async () => {
  setUrlOpener(async () => {
    throw new Error("private native details");
  });
  render(<ReleaseNotes notes="[详情](https://example.test/release)" />);
  fireEvent.click(screen.getByRole("link", { name: "详情" }));
  await waitFor(() =>
    expect(useToastStore.getState().toasts).toEqual([
      expect.objectContaining({ kind: "error", text: i18n.t("update.openLinkFailed") }),
    ]),
  );
});
