import { Lock, ShieldQuestion } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useAuthStore, useVaultStore } from "@yuanchat/shared";

/**
 * 按已解锁的 E2EE 快照显示会话状态，锁定或未加载状态不冒充关闭。
 * @param selfId - 当前聊天界面对应的本人用户 ID。
 * @param peerId - 单聊对端 ID，群聊不提供。
 * @param onClick - 打开安全指纹的回调。
 * @returns 已加密或待建立指示；不适用、锁定或旧会话时不渲染。
 */
export function E2EEIndicator({
  selfId,
  peerId,
  onClick,
}: {
  selfId?: string;
  peerId?: string;
  onClick?: () => void;
}) {
  const { t } = useTranslation();
  const { snapshot, e2eeEnabled, sessionPeers } = useVaultStore();
  const { user, sessionId, accessToken, isAuthenticated } = useAuthStore();
  if (
    !isAuthenticated ||
    snapshot.phase !== "ready" ||
    !snapshot.context ||
    snapshot.context.userId !== user?.id ||
    snapshot.context.sessionId !== (sessionId ?? accessToken) ||
    !selfId ||
    snapshot.context.userId !== selfId ||
    !peerId ||
    e2eeEnabled !== true
  )
    return null;
  const secured = sessionPeers.includes(peerId);
  return (
    <button
      onClick={onClick}
      title={secured ? t("e2ee.securedHint") : t("e2ee.pendingHint")}
      aria-label={secured ? t("e2ee.secured") : t("e2ee.pending")}
      className="md3-icon-btn text-on-surface-variant"
    >
      {secured ? <Lock size={17} className="text-primary" /> : <ShieldQuestion size={17} />}
    </button>
  );
}
