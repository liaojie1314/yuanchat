import { create } from "zustand";
import { ApiError } from "../api/client";
import { fetchDraft, putDraft, type DraftSnapshot, type DraftVersion } from "../api/drafts";
import { isE2EEEnabled, loadSession } from "../crypto/keyStore";
import { getConversation } from "../localdb/conversations";
import { listProtectedEntries } from "../localdb/db";
import {
  activeDraftEdit,
  COMPOSER_DRAFT_PREFIX,
  draftText,
  draftVersion,
  matchesSentDraft,
  mergeDraftSnapshot,
  newDraftMutationId,
  readComposerDraft,
  sameDraftVersion,
  updateComposerDraft,
  type ComposerDraft,
  type DraftEdit,
  type DraftSend,
  type DraftSendToken,
} from "../localdb/composerDrafts";
import { isMessageTextTooLong } from "../utils";
import { assertVaultCurrent, getVaultSnapshot } from "../vault/runtime";
import type { VaultContext } from "../vault/types";
import { reportVaultFailure } from "./localStoreLifecycle";

interface DraftView {
  text: string;
  conflict: boolean;
  localOnly: boolean;
  failed: boolean;
}

/** 会话列表与输入框共享的当前账号草稿投影。 */
export const useDraftStore = create<{ byConversation: Record<string, DraftView> }>(() => ({
  byConversation: {},
}));

interface DraftLane {
  context: VaultContext;
  owner: string;
  row?: ComposerDraft;
  overlay?: DraftEdit;
  lastSaved?: { base?: DraftVersion; snapshot: DraftSnapshot };
  disk: Promise<void>;
  cloud: Promise<void>;
  timer?: ReturnType<typeof setTimeout>;
  localOnly?: boolean;
  revokedMemberId?: string;
  failed?: boolean;
}

const lanes = new Map<string, DraftLane>();
const SYNC_DELAY = 600;

function laneFor(context: VaultContext, id: string): DraftLane {
  const previous = lanes.get(id);
  if (previous?.context === context) return previous;
  const lane = {
    context,
    owner: newDraftMutationId(),
    disk: Promise.resolve(),
    cloud: Promise.resolve(),
  };
  lanes.set(id, lane);
  return lane;
}

function isConflict(edit: DraftEdit | undefined, snapshot: DraftSnapshot | undefined): boolean {
  return (
    !!edit &&
    !!snapshot?.cloudAllowed &&
    !sameDraftVersion(edit.base, snapshot) &&
    (!!edit.base || snapshot.revision !== 0 || snapshot.text !== "")
  );
}

function project(id: string, lane: DraftLane, row: ComposerDraft) {
  assertVaultCurrent(lane.context);
  if (lanes.get(id) !== lane) return;
  lane.row = row;
  const edit = lane.overlay ?? activeDraftEdit(row, lane.owner);
  const text = lane.overlay?.text ?? draftText(row, lane.owner);
  const entry = {
    text,
    conflict: !lane.localOnly && isConflict(edit, row.snapshot),
    localOnly: !!lane.localOnly || row.snapshot?.cloudAllowed === false,
    failed: !!lane.failed,
  };
  useDraftStore.setState((state) => ({ byConversation: { ...state.byConversation, [id]: entry } }));
}

function handleFailure(id: string, lane: DraftLane, error: unknown) {
  try {
    assertVaultCurrent(lane.context);
    lane.failed = true;
    if (lane.row) project(id, lane, lane.row);
    reportVaultFailure(error, lane.context);
  } catch {
    // 锁库或换号后的异步结果不得修改界面。
  }
}

function projection(id: string, text: string) {
  useDraftStore.setState((state) => ({
    byConversation: {
      ...state.byConversation,
      [id]: { text, conflict: false, localOnly: false, failed: false },
    },
  }));
}

/** 立即更新输入投影，并排队写本地保护行。只延迟远端请求。 */
export function changeComposerDraft(id: string, text: string): void {
  const { context, phase } = getVaultSnapshot();
  if (!context) {
    if (phase === "unconfigured") projection(id, text);
    return;
  }
  const lane = laneFor(context, id);
  const previous = lane.overlay ?? (lane.row && activeDraftEdit(lane.row, lane.owner));
  const edit: DraftEdit = {
    owner: lane.owner,
    id: newDraftMutationId(),
    text,
    base: previous ? previous.base : draftVersion(lane.row?.snapshot),
  };
  lane.overlay = edit;
  project(id, lane, lane.row ?? { edits: [], sends: [] });
  lane.disk = lane.disk
    .catch(() => undefined)
    .then(async () => {
      const row = await updateComposerDraft(context, id, (current) => {
        const saved = lane.lastSaved;
        // 击键可先于界面看到本机确认，租约内只承接确实已经落盘的本机新版。
        if (
          saved &&
          sameDraftVersion(current.snapshot, saved.snapshot) &&
          (sameDraftVersion(edit.base, saved.base) || (!edit.base && !saved.base))
        ) {
          edit.base = draftVersion(current.snapshot);
        }
        return {
          ...current,
          // 保留其他标签的独立输入。续写恢复的旧候选时只替换参与本次编辑的那一版。
          edits: [
            ...current.edits.filter(
              (item) => item.owner !== lane.owner && item.id !== previous?.id,
            ),
            edit,
          ],
        };
      });
      if (lane.overlay === edit) lane.overlay = undefined;
      project(id, lane, row);
      schedule(id, lane);
    });
  void lane.disk.catch((error) => handleFailure(id, lane, error));
}

/** 捕获本次从输入框发出的草稿，较新的输入不能由它清除。 */
export function composerDraftToken(id: string): DraftSendToken | undefined {
  const lane = lanes.get(id);
  if (!lane) return undefined;
  const edit = lane.overlay ?? (lane.row && activeDraftEdit(lane.row, lane.owner));
  if (edit) return { editId: edit.id, owner: lane.owner, version: edit.base };
  const version = draftVersion(lane.row?.snapshot);
  return version && { version, owner: lane.owner };
}

/** 待发入队前等待当前输入的本地持久化，无需等待网络。 */
export async function waitComposerDraftWrite(context: VaultContext, id: string): Promise<void> {
  const lane = lanes.get(id);
  if (lane?.context === context) await lane.disk;
}

/** 在待发或确认事务结束后刷新同一会话的草稿界面。 */
export async function reloadComposerDraft(context: VaultContext, id: string): Promise<void> {
  const lane = lanes.get(id);
  if (lane?.context !== context) return;
  const row = await readComposerDraft(context, id);
  project(id, lane, row);
  if (row.sends.some((send) => send.acknowledged)) queueSync(id, lane, true);
}

async function mayUpload(context: VaultContext, id: string): Promise<boolean> {
  const dto = (await getConversation(context, id))?.dto as
    | { type?: string; peerId?: string }
    | undefined;
  if (dto?.type === "group") return true;
  return (
    dto?.type === "private" &&
    !!dto.peerId &&
    !(await isE2EEEnabled(context)) &&
    !(await loadSession(context, dto.peerId))
  );
}

async function saveSnapshot(
  id: string,
  lane: DraftLane,
  next: DraftSnapshot,
  accepted?: DraftEdit | DraftSend,
  clearedVersion?: DraftVersion,
): Promise<ComposerDraft> {
  const wroteDraft = accepted && "id" in accepted;
  const previous = wroteDraft ? accepted.base : clearedVersion;
  if (accepted?.owner === lane.owner) lane.lastSaved = { base: previous, snapshot: next };
  const row = await updateComposerDraft(lane.context, id, (current) => {
    const merged = mergeDraftSnapshot(current, next);
    if (!accepted || merged === current) return merged;
    const owner = accepted.owner;
    // 本机写入或确认清空产生的版本可以衔接同一编辑者随后输入，其他设备保留自己的基准。
    return {
      ...merged,
      edits: merged.edits.map((edit) =>
        edit.owner === owner && (sameDraftVersion(edit.base, previous) || (!edit.base && !previous))
          ? { ...edit, base: draftVersion(next) }
          : edit,
      ),
      sends: wroteDraft
        ? merged.sends
        : merged.sends.filter((send) => send.clientMsgId !== accepted.clientMsgId),
    };
  });
  project(id, lane, row);
  return row;
}

async function sync(id: string, lane: DraftLane, refresh: boolean) {
  const { context } = lane;
  let row = await readComposerDraft(context, id);
  project(id, lane, row);
  if (refresh || !row.snapshot) {
    row = await saveSnapshot(id, lane, await fetchDraft(id));
  }
  lane.localOnly =
    !row.snapshot?.cloudAllowed ||
    lane.revokedMemberId === row.snapshot.memberId ||
    !(await mayUpload(context, id));
  if (!lane.localOnly && row.snapshot?.cloudAllowed) {
    for (const send of row.sends.filter((entry) => entry.acknowledged)) {
      const snapshot = row.snapshot;
      if (snapshot?.cloudAllowed && snapshot.text && matchesSentDraft(send, snapshot)) {
        if (!(await mayUpload(context, id)) || lane.revokedMemberId === snapshot.memberId) break;
        assertVaultCurrent(context);
        row = await saveSnapshot(id, lane, await putDraft(id, snapshot, ""), send, snapshot);
      } else {
        row = await updateComposerDraft(context, id, (current) => ({
          ...current,
          sends: current.sends.filter((entry) => entry.clientMsgId !== send.clientMsgId),
        }));
      }
    }
    // 重新读本地，避免等待网络时通过本次旧读覆盖新输入。
    row = await readComposerDraft(context, id);
    const snapshot = row.snapshot;
    const edit = activeDraftEdit(row, lane.owner);
    if (
      snapshot?.cloudAllowed &&
      edit &&
      !isConflict(edit, snapshot) &&
      !isMessageTextTooLong(edit.text) &&
      (await mayUpload(context, id)) &&
      lane.revokedMemberId !== snapshot.memberId
    ) {
      assertVaultCurrent(context);
      row = await saveSnapshot(id, lane, await putDraft(id, snapshot, edit.text, edit.id), edit);
    }
  }
  lane.failed = false;
  project(id, lane, row);
}

function queueSync(id: string, lane: DraftLane, refresh: boolean): Promise<void> {
  const request = lane.cloud.then(async () => {
    await lane.disk;
    assertVaultCurrent(lane.context);
    try {
      await sync(id, lane, refresh);
    } catch (error) {
      if (!(error instanceof ApiError) || (error.code !== 409 && error.code !== 403)) throw error;
      // CAS 失败只接收新版本，不直接用较新的游标再次覆盖他端。ACK 清空会在下次对账重试。
      const row = await saveSnapshot(id, lane, await fetchDraft(id));
      lane.failed = false;
      project(id, lane, row);
    }
  });
  lane.cloud = request.catch((error) => handleFailure(id, lane, error));
  return lane.cloud;
}

function schedule(id: string, lane: DraftLane) {
  if (lane.timer !== undefined) clearTimeout(lane.timer);
  lane.timer = setTimeout(() => {
    lane.timer = undefined;
    void queueSync(id, lane, false);
  }, SYNC_DELAY);
}

/** 进入会话时先恢复本机草稿，再读自己的服务端快照。 */
export async function openComposerDraft(id: string): Promise<void> {
  const context = getVaultSnapshot().context;
  if (!context) return;
  const lane = laneFor(context, id);
  try {
    await lane.disk;
    project(id, lane, await readComposerDraft(context, id));
    await queueSync(id, lane, true);
  } catch (error) {
    handleFailure(id, lane, error);
  }
}

/** 新连接补齐已知草稿和未完成的发送确认，按会话串行对账。 */
export async function reconcileComposerDrafts(
  context: VaultContext,
  activeId?: string,
): Promise<void> {
  try {
    const stored = await listProtectedEntries<ComposerDraft>(
      context,
      "meta",
      COMPOSER_DRAFT_PREFIX,
    );
    assertVaultCurrent(context);
    const ids = new Set(stored.map(({ key }) => key.slice(COMPOSER_DRAFT_PREFIX.length)));
    if (activeId) ids.add(activeId);
    for (const id of ids) {
      assertVaultCurrent(context);
      await queueSync(id, laneFor(context, id), true);
    }
  } catch (error) {
    reportVaultFailure(error, context);
  }
}

/** 本人另一端更新只携带版本，正文通过单独鉴权的 REST 恢复。 */
export function applyComposerDraftUpdate(
  id: string,
  memberId: string,
  revision: number,
  allowed: boolean,
): void {
  const context = getVaultSnapshot().context;
  if (!context) return;
  const lane = laneFor(context, id);
  const current = lane.row?.snapshot;
  if (current?.memberId === memberId && current.revision >= revision) return;
  // 加密身份生效通知一到就阻断下一次上行，服务器亦在事务内重验身份。
  if (!allowed) {
    lane.revokedMemberId = memberId;
    lane.localOnly = true;
  }
  void queueSync(id, lane, true);
}

/** 明确选用云端内容，或以已看见的云版本保存保留的本机内容。 */
export async function resolveComposerDraft(id: string, keepLocal: boolean): Promise<void> {
  const lane = lanes.get(id);
  if (!lane) return;
  const selected = lane.overlay ?? (lane.row && activeDraftEdit(lane.row, lane.owner));
  if (!selected) return;
  const seenVersion = draftVersion(lane.row?.snapshot);
  try {
    await lane.disk;
    const row = await updateComposerDraft(lane.context, id, (current) => {
      const edit = current.edits.find((item) => item.id === selected.id);
      // 确认期间入库的他端新版需要用户再次选择，不能用迟到的版本覆盖。
      if (!edit || (keepLocal && !sameDraftVersion(seenVersion, current.snapshot))) return current;
      const edits = current.edits.filter((item) => item.id !== edit.id);
      if (keepLocal) edits.push({ ...edit, base: seenVersion });
      return { ...current, edits };
    });
    project(id, lane, row);
    if (keepLocal) await queueSync(id, lane, false);
  } catch (error) {
    handleFailure(id, lane, error);
  }
}

/** 关闭当前账号投影；锁库保留磁盘，退出由保险库生命周期清理。 */
export function clearComposerDraftMemory(): void {
  for (const lane of lanes.values()) {
    if (lane.timer !== undefined) clearTimeout(lane.timer);
  }
  lanes.clear();
  useDraftStore.setState({ byConversation: {} });
}
