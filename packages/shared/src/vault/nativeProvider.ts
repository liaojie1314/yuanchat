import { assertVaultRef } from "./codec";
import { VaultError, type NativeVaultProvider, type NativeWrapper, type VaultRef } from "./types";

let provider: NativeVaultProvider | null = null;

/** 原生宿主在渲染前注入；不提供凭据服务时不能自动替换成 Web 密码方案。 */
export function setNativeVaultProvider(value: NativeVaultProvider | null): void {
  provider = value;
}

/** 运行时在开始解锁时捕获能力，不向界面暴露主密钥。 */
export function getNativeVaultProvider(): NativeVaultProvider | null {
  return provider;
}

/** 只接受已知系统包裹格式，先检查长度再交给平台解包。 */
function checkedWrapper(value: unknown): NativeWrapper {
  if (!value || typeof value !== "object") throw new VaultError("corrupt");
  const data = value as Record<string, unknown>;
  if (Number.isSafeInteger(data.format) && (data.format as number) > 1)
    throw new VaultError("unsupported-version");
  if (data.kind !== "native" || data.format !== 1) throw new VaultError("corrupt");
  const keys = Object.keys(data).sort().join(",");
  if (data.provider === "keyring" && keys === "format,kind,provider")
    return { kind: "native", provider: "keyring", format: 1 };
  if (
    data.provider === "android-keystore" &&
    keys === "ciphertext,format,kind,nonce,provider" &&
    data.nonce instanceof Uint8Array &&
    data.nonce.length === 12 &&
    data.ciphertext instanceof Uint8Array &&
    data.ciphertext.length === 48
  )
    return {
      kind: "native",
      provider: "android-keystore",
      format: 1,
      nonce: data.nonce.slice(),
      ciphertext: data.ciphertext.slice(),
    };
  throw new VaultError("corrupt");
}

/** 接收原生返回值的所有权；无效的字节数组也尽力清零。 */
function checkedMaster(value: unknown): Uint8Array {
  if (!(value instanceof Uint8Array) || value.length !== 32) {
    if (value instanceof Uint8Array) value.fill(0);
    throw new VaultError("corrupt");
  }
  return value;
}

/** 首次创建仍需由运行时读回认证，不能直接把 provider 成功当作初始化完成。 */
export async function createNativeMaster(
  native: NativeVaultProvider,
  ref: VaultRef,
): Promise<{ master: Uint8Array; wrapper: NativeWrapper }> {
  assertVaultRef(ref);
  const created = await native.create({ ...ref });
  let master: Uint8Array | undefined;
  try {
    master = checkedMaster(created?.master);
    return { master, wrapper: checkedWrapper(created.wrapper) };
  } catch (error) {
    master?.fill(0);
    throw error;
  }
}

/** 只解锁已有系统引用，失败不会调用 create 或更换保护方式。 */
export async function unwrapNativeMaster(
  native: NativeVaultProvider,
  ref: VaultRef,
  value: unknown,
): Promise<Uint8Array> {
  assertVaultRef(ref);
  return checkedMaster(await native.unlock({ ...ref }, checkedWrapper(value)));
}
