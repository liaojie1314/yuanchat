import { apiGet, apiPut } from "./client";

/** 服务器颁发的成员代次与单调版本。 */
export interface DraftVersion {
  memberId: string;
  revision: number;
}

/** 只有当前会话成员本人可读的云草稿。 */
export interface DraftSnapshot extends DraftVersion {
  text: string;
  cloudAllowed: boolean;
  mutationId?: string;
}

interface DraftDTO {
  member_id: string;
  revision: number;
  text: string;
  cloud_allowed: boolean;
  mutation_id?: string;
}

function parseDraft(dto: DraftDTO): DraftSnapshot {
  if (
    !dto ||
    typeof dto.member_id !== "string" ||
    !dto.member_id ||
    !Number.isSafeInteger(dto.revision) ||
    dto.revision < 0 ||
    typeof dto.text !== "string" ||
    typeof dto.cloud_allowed !== "boolean" ||
    (dto.mutation_id !== undefined && typeof dto.mutation_id !== "string") ||
    (!dto.cloud_allowed && (dto.text !== "" || dto.mutation_id !== undefined))
  )
    throw new Error("invalid draft snapshot");
  return {
    memberId: dto.member_id,
    revision: dto.revision,
    text: dto.text,
    cloudAllowed: dto.cloud_allowed,
    mutationId: dto.mutation_id,
  };
}

/** 进入会话或收到版本通知时读取本人草稿和同步资格。 */
export async function fetchDraft(conversationId: string): Promise<DraftSnapshot> {
  return parseDraft(
    await apiGet<DraftDTO>(
      "/api/v1/conversations/" + encodeURIComponent(conversationId) + "/draft",
    ),
  );
}

/** 用已看到的版本保存或清空；操作 ID 标识响应丢失时可安全识别的本人写入。 */
export async function putDraft(
  conversationId: string,
  base: DraftVersion,
  text: string,
  mutationId?: string,
): Promise<DraftSnapshot> {
  return parseDraft(
    await apiPut<DraftDTO>(
      "/api/v1/conversations/" + encodeURIComponent(conversationId) + "/draft",
      {
        member_id: base.memberId,
        expected_revision: base.revision,
        text,
        mutation_id: mutationId,
      },
    ),
  );
}
