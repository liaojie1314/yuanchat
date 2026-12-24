/** 登录卡片内的入口需要完整的视口遮罩，并保持键盘操作在弹窗内。 */
import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it } from "vitest";
import { ServerSwitchLink } from "../settings/ServerEndpointEditor";

it("服务器弹窗独立于登录卡片，跳过禁用按钮并在关闭后归还焦点", () => {
  const { container } = render(<ServerSwitchLink />);
  const trigger = screen.getByRole("button", { name: /Server address/ });
  trigger.focus();
  fireEvent.click(trigger);

  const dialog = screen.getByRole("dialog", { name: "Server address" });
  expect(dialog.parentElement?.parentElement).toBe(document.body);
  expect(container).not.toContainElement(dialog);
  const close = within(dialog).getByRole("button", { name: "Close" });
  expect(close).toHaveFocus();
  fireEvent.keyDown(close, { key: "Tab", shiftKey: true });
  const ws = within(dialog).getByRole("textbox", { name: "WebSocket address" });
  expect(ws).toHaveFocus();
  fireEvent.change(ws, { target: { value: "ws://localhost:9001" } });
  const save = within(dialog).getByRole("button", { name: "Save and reload" });
  expect(save).toBeEnabled();
  save.focus();
  fireEvent.keyDown(save, { key: "Tab" });
  expect(close).toHaveFocus();

  fireEvent.keyDown(close, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(trigger).toHaveFocus();
});
