import { useCallback } from "react";
import { useNavigate } from "react-router-dom";
import { isTauri } from "@tauri-apps/api/core";
import { platform } from "@tauri-apps/plugin-os";

/**
 * 按原生平台管理认证导航，不以屏幕宽度判断是否开窗。
 *
 * 在 Tauri 开发模式下使用完整 dev URL，生产构建使用相对路径。
 * 如果窗口已存在则置顶居中，否则创建新窗口。
 * Android、iOS、Web 及开窗失败时均使用当前 React 路由。
 */
export function useOpenAuthWindow() {
  const navigate = useNavigate();
  return useCallback(
    async (route: string, title: string, width = 540, height = 760) => {
      try {
        if (!isTauri() || ["android", "ios"].includes(platform())) {
          navigate(route);
          return;
        }
        const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
        const label = route.replace(/\//g, "");

        // 检查窗口是否已存在，存在则同步尺寸后置顶居中（尺寸参数可能已更新）
        const existing = await WebviewWindow.getByLabel(label);
        if (existing) {
          const { LogicalSize } = await import("@tauri-apps/api/window");
          await existing.setSize(new LogicalSize(width, height));
          await existing.setFocus();
          await existing.center();
          return;
        }

        // 窗口不存在，创建新窗口
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const isDev = !!(window as any).__TAURI_DEV__;
        const url = isDev ? `http://localhost:1420${route}` : route;

        const authWindow = new WebviewWindow(label, {
          url,
          title,
          width,
          height,
          center: true,
          resizable: false,
          decorations: false,
        });
        await authWindow.once("tauri://error", (event) => {
          console.error("Failed to open auth window:", event.payload);
          navigate(route);
        });
      } catch (e) {
        console.error("Failed to open auth window:", e);
        navigate(route);
      }
    },
    [navigate],
  );
}

/**
 * 认证成功后仅桌面子窗通知主窗口并关闭；同页认证由 App 的登录态路由处理。
 */
export function useCloseAuthWindow() {
  return useCallback(async () => {
    try {
      if (!isTauri() || ["android", "ios"].includes(platform())) return;
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      const authWindow = getCurrentWindow();
      if (authWindow.label === "main") return;
      const { emit } = await import("@tauri-apps/api/event");
      await emit("auth-success", {});
      await authWindow.close();
    } catch (e) {
      console.error("Failed to close auth window:", e);
    }
  }, []);
}
