/** 公钥分发和不透明备份的开发四态；只替代网络，不绕过保险库。 */
import { delay, http, HttpResponse } from "msw";
import type { RemoteKeyBackup, UploadKeysRequest } from "../api/e2ee";
import { toBase64 } from "../crypto/primitives";
import { buildPublicBundle, generateIdentityKeyPair, generateSignedPreKey } from "../crypto/x3dh";

let remaining = 100;
let backup: RemoteKeyBackup | null = null;
let peer: ReturnType<typeof buildPublicBundle> | undefined;
const base = "http://localhost:8085/api/v1/e2ee";
const ok = (data: unknown) => HttpResponse.json({ code: 0, message: "ok", data });
const missing = () =>
  HttpResponse.json({ code: 404, message: "not found", data: null }, { status: 404 });

/** 延迟发生在响应之前，错误不转成未开启或无备份。 */
async function scenario(request: Request): Promise<"empty" | Response | undefined> {
  const value = new URL(request.url).searchParams.get("scenario");
  await delay(value === "slow" ? 1500 : 80);
  if (value === "error")
    return HttpResponse.json({ code: 500, message: "mock error", data: null }, { status: 500 });
  return value === "empty" ? "empty" : undefined;
}

/** 沿正式 API 返回正常、空、失败和加载状态；示例公钥使用真实签名。 */
export const e2eeHandlers = [
  http.post(`${base}/keys`, async ({ request }) => {
    const state = await scenario(request);
    if (state instanceof HttpResponse) return state;
    const body = (await request.json()) as UploadKeysRequest;
    remaining = state === "empty" ? 0 : remaining + (body.one_time_prekeys?.length ?? 0);
    return ok({ uploaded: true, one_time_prekeys_remaining: remaining });
  }),
  http.get(`${base}/prekey-count`, async ({ request }) => {
    const state = await scenario(request);
    if (state instanceof HttpResponse) return state;
    return ok({ remaining: state === "empty" ? 0 : remaining });
  }),
  http.get(`${base}/prekey-bundle/:userId`, async ({ request }) => {
    const state = await scenario(request);
    if (state instanceof HttpResponse) return state;
    if (state === "empty") return missing();
    if (!peer) {
      const identity = generateIdentityKeyPair();
      peer = buildPublicBundle(identity, generateSignedPreKey(identity, 1));
    }
    return ok({
      identity_dh_public_key: toBase64(peer.identityDHPublicKey),
      identity_sign_public_key: toBase64(peer.identitySignPublicKey),
      signed_prekey_id: peer.signedPreKeyId,
      signed_prekey_public: toBase64(peer.signedPreKeyPublic),
      signed_prekey_signature: toBase64(peer.signedPreKeySignature),
    });
  }),
  http.post(`${base}/backup`, async ({ request }) => {
    const state = await scenario(request);
    if (state instanceof HttpResponse) return state;
    const body = (await request.json()) as Pick<
      RemoteKeyBackup,
      "cipher_blob" | "salt" | "version"
    >;
    if (state === "empty") return ok({ saved: false, version: body.version });
    backup = { ...body, updated_at: new Date().toISOString() };
    return ok({ saved: true, version: body.version });
  }),
  http.get(`${base}/backup`, async ({ request }) => {
    const state = await scenario(request);
    if (state instanceof HttpResponse) return state;
    return state === "empty" || !backup ? missing() : ok(backup);
  }),
];
