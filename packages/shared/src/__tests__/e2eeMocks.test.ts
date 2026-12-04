/** E2EE 开发网络四态与失败语义；正式保险库逻辑没有测试旁路。 */
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { setupServer } from "msw/node";
import { handlers } from "../mocks/handlers";
import { apiGet, apiPost } from "../api/client";
import { fetchKeyBackup, fetchPreKeyBundle } from "../api/e2ee";

const server = setupServer(...handlers);
beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterAll(() => server.close());
afterEach(() => {
  server.resetHandlers();
  vi.restoreAllMocks();
});

const keyRequest = {
  identity_dh_public_key: "public-dh",
  identity_sign_public_key: "public-sign",
  signed_prekey_id: 1,
  signed_prekey_public: "public-prekey",
  signed_prekey_signature: "signature",
};
const backupRequest = { cipher_blob: "opaque-ciphertext", salt: "opaque-salt", version: 1 };
const endpoints = ["keys", "prekey-count", "prekey-bundle/peer", "backup"];

/** 同一正式客户端调用只改变开发场景参数，响应仍经过实际 ApiError 解析。 */
function call(path: string, state?: string): Promise<unknown> {
  const url = `/api/v1/e2ee/${path}${state ? `?scenario=${state}` : ""}`;
  return path === "keys" ? apiPost(url, keyRequest) : apiGet(url);
}

it.each(endpoints)("%s 覆盖正常、空、错误和响应前加载", async (path) => {
  await apiPost("/api/v1/e2ee/backup", backupRequest);
  expect(await call(path)).toBeTruthy();
  if (path === "prekey-bundle/peer" || path === "backup")
    await expect(call(path, "empty")).rejects.toMatchObject({ code: 404 });
  else
    expect(await call(path, "empty")).toMatchObject(
      path === "keys" ? { one_time_prekeys_remaining: 0 } : { remaining: 0 },
    );
  await expect(call(path, "error")).rejects.toMatchObject({ code: 500 });
  const started = Date.now();
  expect(await call(path, "slow")).toBeTruthy();
  expect(Date.now() - started).toBeGreaterThanOrEqual(1000);
});

it("备份写入的空/错误/加载不改写已有成功结果", async () => {
  await apiPost("/api/v1/e2ee/backup", backupRequest);
  const other = { ...backupRequest, cipher_blob: "other-ciphertext" };
  expect(await apiPost("/api/v1/e2ee/backup?scenario=empty", other)).toMatchObject({
    saved: false,
  });
  await expect(apiPost("/api/v1/e2ee/backup?scenario=error", other)).rejects.toMatchObject({
    code: 500,
  });
  expect(await fetchKeyBackup()).toMatchObject(backupRequest);
  const started = Date.now();
  await apiPost("/api/v1/e2ee/backup?scenario=slow", other);
  expect(Date.now() - started).toBeGreaterThanOrEqual(1000);
  expect(await fetchKeyBackup()).toMatchObject(other);
});

it("bundle/backup 的 500 保留错误，只有 404 才返回 null", async () => {
  const fetch = globalThis.fetch;
  let state = "error";
  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const url = new URL(String(input));
    url.searchParams.set("scenario", state);
    return fetch(url.toString(), init);
  });
  await expect(fetchPreKeyBundle("peer")).rejects.toMatchObject({ code: 500 });
  await expect(fetchKeyBackup()).rejects.toMatchObject({ code: 500 });
  state = "empty";
  expect(await fetchPreKeyBundle("peer")).toBeNull();
  expect(await fetchKeyBackup()).toBeNull();
});
