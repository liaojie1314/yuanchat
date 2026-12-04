import { reqDone, txDone } from "../localdb/db";
import { openVaultDb, storageError } from "./db";
import { VaultError, type VaultFileRef, type VaultFileStorage, type VaultRef } from "./types";

function prefix(file: VaultFileRef): string {
  if (!/^[a-f0-9]{32}$/.test(file.fileId) || !/^[a-f0-9]{32}$/.test(file.generation))
    throw new VaultError("corrupt");
  return `${file.fileId}:${file.generation}:`;
}
async function transaction<T>(
  ref: VaultRef,
  write: boolean,
  work: (store: IDBObjectStore) => Promise<T>,
): Promise<T> {
  const db = await openVaultDb(ref);
  const tx = db.transaction("vaultChunks", write ? "readwrite" : "readonly");
  const done = txDone(tx);
  void done.catch(() => undefined);
  try {
    const result = await work(tx.objectStore("vaultChunks"));
    await done;
    return result;
  } catch (error) {
    try {
      tx.abort();
    } catch {
      /* 已结束。 */
    }
    await done.catch(() => undefined);
    throw storageError(error);
  } finally {
    db.close();
  }
}
async function header(s: IDBObjectStore, file: VaultFileRef) {
  const h = await reqDone(s.get(prefix(file) + "state"));
  if (!h || !Number.isSafeInteger(h.count) || h.count < 0) throw new VaultError("corrupt");
  return h as { key: string; count: number; manifest?: Uint8Array };
}
/** Web 与迁移大材料复用认证分块格式；IDB 只保存密文、块序号和完成标识。 */
export const idbVaultFiles: VaultFileStorage = {
  create: (ref, file) =>
    transaction(ref, true, async (s) => {
      await reqDone(s.add({ key: prefix(file) + "state", count: 0 }));
    }),
  write: (ref, file, index, sealed) =>
    transaction(ref, true, async (s) => {
      const h = await header(s, file);
      if (h.manifest || index !== h.count || sealed.length < 29 || sealed.length > 512 * 1024 + 29)
        throw new VaultError("conflict");
      await reqDone(s.add({ key: prefix(file) + index, sealed }));
      await reqDone(s.put({ ...h, count: h.count + 1 }));
    }),
  read: (ref, file, index) =>
    transaction(ref, false, async (s) => {
      const h = await header(s, file);
      if (!h.manifest || !Number.isSafeInteger(index) || index < 0 || index >= h.count)
        throw new VaultError("corrupt");
      const row = await reqDone(s.get(prefix(file) + index));
      if (!(row?.sealed instanceof Uint8Array)) throw new VaultError("corrupt");
      return row.sealed;
    }),
  readManifest: (ref, file) =>
    transaction(ref, false, async (s) => {
      const h = await header(s, file);
      const p = prefix(file);
      if (
        !(h.manifest instanceof Uint8Array) ||
        (await reqDone(s.count(IDBKeyRange.bound(p, p + "\uffff")))) !== h.count + 1
      )
        throw new VaultError("corrupt");
      for (let i = 0; i < h.count; i++)
        if (!(await reqDone(s.get(p + i)))) throw new VaultError("corrupt");
      return h.manifest;
    }),
  finish: (ref, file, manifest) =>
    transaction(ref, true, async (s) => {
      const h = await header(s, file);
      if (h.manifest || manifest.length < 29 || manifest.length > 1024 + 29)
        throw new VaultError("conflict");
      await reqDone(s.put({ ...h, manifest }));
    }),
  remove: (ref, file) =>
    transaction(ref, true, async (s) => {
      const p = prefix(file);
      await reqDone(s.delete(IDBKeyRange.bound(p, p + "\uffff")));
    }),
};
