import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CameraDevicePicker } from "../pages/CameraDevicePicker";

const native = vi.hoisted(() => ({
  listNativeCameras: vi.fn(),
  readNativeCameraPreference: vi.fn(),
  selectNativeCamera: vi.fn(),
}));
vi.mock("../nativeRtc", () => native);
vi.mock("react-i18next", async (original) => ({
  ...(await original<typeof import("react-i18next")>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe("CameraDevicePicker", () => {
  it("保留失联偏好提示，显式选择可用摄像头后关闭弹窗", async () => {
    native.readNativeCameraPreference.mockReturnValue("/dev/video2");
    native.listNativeCameras.mockResolvedValue([{ id: "/dev/video0", name: "Fixture" }]);
    native.selectNativeCamera.mockResolvedValue(undefined);
    render(<CameraDevicePicker />);
    fireEvent.click(screen.getByRole("button", { name: "call.cameraDevice" }));
    const select = await screen.findByRole("combobox", { name: "call.cameraDevice" });
    const save = screen.getByRole<HTMLButtonElement>("button", { name: "common.save" });
    expect(select.textContent).toContain("call.cameraUnavailable");
    expect(save.disabled).toBe(true);
    act(() => select.focus());
    fireEvent.keyDown(select, { key: "ArrowDown" });
    const option = screen.getByRole("option", { name: "Fixture" });
    expect(select.getAttribute("aria-activedescendant")).toBe(option.id);
    fireEvent.keyDown(select, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(screen.getByRole("dialog")).not.toBeNull();
    fireEvent.keyDown(select, { key: "ArrowDown" });
    fireEvent.keyDown(select, { key: "Tab" });
    expect(screen.queryByRole("listbox")).toBeNull();
    fireEvent.keyDown(select, { key: "ArrowDown" });
    fireEvent.keyDown(select, { key: "Enter" });
    expect(save.disabled).toBe(false);
    act(() => save.focus());
    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(select);
    fireEvent.click(save);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(native.selectNativeCamera).toHaveBeenCalledWith("/dev/video0");
  });

  it("无设备时不能保存，枚举错误可见", async () => {
    native.listNativeCameras.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error("offline"));
    render(<CameraDevicePicker />);
    const launch = screen.getByRole("button", { name: "call.cameraDevice" });
    fireEvent.click(launch);
    await screen.findByText("call.cameraNone");
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "common.save" }).disabled).toBe(
      true,
    );
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.click(launch);
    expect((await screen.findByRole("alert")).textContent).toBe("call.cameraSelectionFailed");
    expect(native.selectNativeCamera).not.toHaveBeenCalled();
  });

  it("设备在确认前失联时保留弹窗并提示选择失败", async () => {
    native.listNativeCameras.mockResolvedValue([{ id: "/dev/video0", name: "Fixture" }]);
    native.selectNativeCamera.mockRejectedValue(new Error("gone"));
    render(<CameraDevicePicker />);
    fireEvent.click(screen.getByRole("button", { name: "call.cameraDevice" }));
    await screen.findByRole("combobox");
    fireEvent.click(screen.getByRole("button", { name: "common.save" }));
    expect((await screen.findByRole("alert")).textContent).toBe("call.cameraSelectionFailed");
    expect(screen.queryByRole("dialog")).not.toBeNull();
  });
});
