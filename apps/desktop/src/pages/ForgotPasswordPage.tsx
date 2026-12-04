import { useNavigate } from "react-router-dom";
import { isTauri } from "@tauri-apps/api/core";
import { platform } from "@tauri-apps/plugin-os";
import { ForgotPasswordScreen } from "@yuanchat/ui";
import { useIsDesktop } from "@yuanchat/shared";
import { TitleBar } from "../components/TitleBar";
import { useIsMobile } from "../hooks/useIsMobile";

/**
 * 忘记密码页 —— 桌面端注入自绘窗口顶栏与窗口级返回
 *
 * 该路由在桌面端是独立的无边框 WebviewWindow（由登录页开出），
 * 所以「返回登录」是关闭本窗口并把焦点交回主窗口，而不是路由跳转；
 * Android、iOS、非 Tauri 或主窗同页回退均使用普通路由跳转，不关闭主窗口。
 */
export function ForgotPasswordPage() {
  const navigate = useNavigate();
  const isDesktop = useIsDesktop();
  const isMobile = useIsMobile();

  const goBack = async () => {
    try {
      if (isTauri() && !["android", "ios"].includes(platform())) {
        const { getCurrentWindow } = await import("@tauri-apps/api/window");
        const authWindow = getCurrentWindow();
        if (authWindow.label !== "main") {
          const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
          const main = await WebviewWindow.getByLabel("main");
          if (main) {
            await main.setFocus();
            await main.center();
            await authWindow.close();
            return;
          }
        }
      }
    } catch {
      /* 平台或窗口 API 不可用时保留当前窗口，回退同页登录。 */
    }
    navigate("/login", { replace: true });
  };

  return (
    <ForgotPasswordScreen
      topSlot={isDesktop && !isMobile ? <TitleBar showMaximize={false} /> : undefined}
      onDone={() => void goBack()}
    />
  );
}
