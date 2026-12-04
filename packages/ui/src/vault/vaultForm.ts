/** 只返回本地化 key，不把原始异常内容展示给用户。 */
const errorKeys = {
  locked: "vault.error.locked",
  unavailable: "vault.error.unavailable",
  corrupt: "vault.error.corrupt",
  "unsupported-version": "vault.error.unsupportedVersion",
  quota: "vault.error.quota",
  busy: "vault.error.busy",
  stale: "vault.error.stale",
  "source-unclaimed": "vault.error.sourceUnclaimed",
  conflict: "vault.error.conflict",
} as const;

/**
 * 将受保护存储的错误类别映射到界面文案，未知异常使用通用失败提示。
 * @param error - 错误类别或带 code 的异常。
 * @returns 本地化 key，不包含敏感异常正文。
 */
export function vaultErrorKey(error: unknown): string {
  const code =
    typeof error === "string"
      ? error
      : error && typeof error === "object" && "code" in error
        ? error.code
        : undefined;
  return typeof code === "string" && Object.prototype.hasOwnProperty.call(errorKeys, code)
    ? errorKeys[code as keyof typeof errorKeys]
    : "common.opFailed";
}

/**
 * 检查新本地密码，保留原字符，按 Unicode 码点和 UTF-8 字节限制长度。
 * @param password - 用户输入的原始密码。
 * @param confirmation - 再次输入的原始密码。
 * @returns 错误文案 key；合法时不返回错误。
 */
export function newLocalPasswordError(password: string, confirmation: string): string | undefined {
  if (password.length > 1024 || new TextEncoder().encode(password).length > 1024)
    return "vault.passwordTooLong";
  if (Array.from(password).length < 12) return "vault.passwordRule";
  if (password !== confirmation) return "vault.passwordMismatch";
  return undefined;
}
