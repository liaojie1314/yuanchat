/** 默认录音容器与最终 Blob MIME 必须一致，避免正确字节被错误标记为 WebM。 */
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useVoiceRecorder } from "@yuanchat/shared/hooks/useVoiceRecorder";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each(["audio/webm", "audio/mp4", "audio/ogg"])("保留实际录音容器 %s", async (mime) => {
  class Recorder {
    static isTypeSupported = () => mime === "audio/webm";
    mimeType = mime;
    state = "inactive";
    ondataavailable?: (event: { data: Blob }) => void;
    onstop?: () => void;
    start() {
      this.state = "recording";
    }
    stop() {
      this.state = "inactive";
      this.ondataavailable?.({ data: new Blob(["recorded bytes"], { type: mime }) });
      this.onstop?.();
    }
  }
  vi.stubGlobal("MediaRecorder", Recorder);
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("navigator", {
    mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop: vi.fn() }] }) },
  });
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const { result } = renderHook(() => useVoiceRecorder());
  await act(async () => {
    await result.current.start();
  });
  act(() => {
    vi.advanceTimersByTime(1000);
  });
  let recorded: Awaited<ReturnType<typeof result.current.stop>>;
  await act(async () => {
    recorded = await result.current.stop();
  });
  expect(recorded!).toMatchObject({ duration: 1 });
  expect(recorded!.blob.type).toBe(mime);
});
