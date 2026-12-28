/**
 * UTV4-AC-111 (a) / U-FCR-017: 記録に載せる操作者の不透明な識別子 `deriveOperatorId` (純関数)。
 * 契約: dev/docs/design/harness/L6-function-design/forward-compat-reservation.md §3。
 * 値は `op_` + HMAC-SHA256 (key = operator_salt の 32 byte、msg = "ut-tdd-operator\0" + repository_identity + "\0" + principal)
 * の先頭 16 桁 (hex)。salt が無い・空・32 byte でないときは `actor_unresolved` を返し、値を作らない。
 * salt の生成と保存は本関数の外 (範囲外) で、ここでは受け取った salt だけを使う。
 */
import { createHmac } from "node:crypto";

export interface DeriveOperatorIdInput {
  /** PC ごとの秘密。hex 64 文字 (32 byte)。 */
  salt: unknown;
  repository_identity: string;
  principal: string;
}

export type DeriveOperatorIdResult =
  | { ok: true; operator_id: string }
  | { ok: false; code: "actor_unresolved" };

const SALT_HEX = /^[0-9a-fA-F]{64}$/;

export function deriveOperatorId(input: DeriveOperatorIdInput): DeriveOperatorIdResult {
  const { salt, repository_identity: repository, principal } = input;
  if (typeof salt !== "string" || !SALT_HEX.test(salt) || repository === "" || principal === "") {
    return { ok: false, code: "actor_unresolved" };
  }
  const mac = createHmac("sha256", Buffer.from(salt, "hex"))
    .update(`ut-tdd-operator\0${repository}\0${principal}`, "utf8")
    .digest("hex");
  return { ok: true, operator_id: `op_${mac.slice(0, 16)}` };
}
