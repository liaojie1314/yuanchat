import { getCurrentWindow } from "@tauri-apps/api/window";
import { setSessionRetirementHandler } from "@yuanchat/shared";
import { NativeRTCPeerConnection } from "../nativeRtc";

/** 注册旧承载退出动作；子窗口关闭，不能重载 URL 重播原账号的拨号或搜索参数。 */
export function installSessionRetirement(): void {
  setSessionRetirementHandler(async () => {
    try {
      const win = getCurrentWindow();
      if (win.label === "main") {
        window.location.reload();
        return;
      }
      // 硬导航不保证执行 React cleanup；原生媒体在另一个进程，关窗前显式释放。
      if (win.label === "call") await NativeRTCPeerConnection.closeAll();
      await win.close();
    } catch (error) {
      // 保持退役状态，不能因关窗失败重新启用旧凭据或重载旧通话参数。
      console.error("[auth] 旧会话窗口关闭失败:", error);
    }
  });
}
