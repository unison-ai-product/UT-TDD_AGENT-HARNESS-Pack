/**
 * issue #2319 (UTV4-AC-111 (a)) Red: 操作者の不透明な識別子 `deriveOperatorId` (U-FCR-017)。
 * 契約: dev/docs/design/harness/L6-function-design/forward-compat-reservation.md §3
 * test-design: dev/docs/test-design/harness/L7-unit/L7-forward-compat-reservation-test-design.md の
 * CANDIDATE-U-FCR-017。
 *
 * 期待値は literal で持つ。salt の生成・保存は本 slice の範囲外 (L6 §3 の保存先の詳細が未決)。
 * 実装 (Green) の PR で `it.fails` を `it` に戻す。
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

type OperatorIdResult = { ok: true; operator_id: string } | { ok: false; code: string };
type DeriveInput = { salt: unknown; repository_identity: string; principal: string };
type Lint = { deriveOperatorId?: (input: DeriveInput) => OperatorIdResult };

const REPO = "unison-ai-product/UT-TDD_AGENT-HARNESS";
const OTHER_REPO = "other-owner/other-repo";
// 合成の login。実在の利用者の値ではない。
const PRINCIPAL = "github:operator-example";
// 合成の 32 byte の salt (hex)。
const SALT_A = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";
const SALT_B = "ffeeddccbbaa99887766554433221100ffeeddccbbaa99887766554433221100";
// L6 §3 の式で計算した既知ベクトル: HMAC-SHA256(key = SALT_A の 32 byte, msg = "ut-tdd-operator\0" + REPO + "\0" + PRINCIPAL) の先頭 16 桁。
const KNOWN_VECTOR = "op_b804bf25da3c88aa";

async function derive(input: DeriveInput): Promise<OperatorIdResult> {
  const lint = (await import("../src/lint/forward-compat-operator-id.ts")) as Lint;
  expect(lint.deriveOperatorId).toBeTypeOf("function");
  return (lint.deriveOperatorId as (i: DeriveInput) => OperatorIdResult)(input);
}

function okValue(result: OperatorIdResult): string {
  if (!result.ok) throw new Error(`expected ok, got ${result.code}`);
  return result.operator_id;
}

describe("CANDIDATE-U-FCR-017 deriveOperatorId (AC-111 (a))", () => {
  it("CANDIDATE-U-FCR-017 (a): 同じ repo と principal でも salt が違えば値が違う", async () => {
    const a = okValue(
      await derive({ salt: SALT_A, repository_identity: REPO, principal: PRINCIPAL }),
    );
    const b = okValue(
      await derive({ salt: SALT_B, repository_identity: REPO, principal: PRINCIPAL }),
    );
    expect(a).not.toBe(b);
  });

  it("CANDIDATE-U-FCR-017 (b): 同じ salt でも repository_identity が違えば値が違う", async () => {
    const a = okValue(
      await derive({ salt: SALT_A, repository_identity: REPO, principal: PRINCIPAL }),
    );
    const b = okValue(
      await derive({ salt: SALT_A, repository_identity: OTHER_REPO, principal: PRINCIPAL }),
    );
    expect(a).not.toBe(b);
  });

  it("CANDIDATE-U-FCR-017 (c): 固定の salt と入力で既知ベクトル (HMAC-SHA256 の先頭 16 桁) と一致する", async () => {
    const value = okValue(
      await derive({ salt: SALT_A, repository_identity: REPO, principal: PRINCIPAL }),
    );
    expect(value).toBe(KNOWN_VECTOR);
    expect(value).toMatch(/^op_[0-9a-f]{16}$/);
  });

  it("CANDIDATE-U-FCR-017 (d): salt を使わない旧式 sha256 の先頭 16 桁とは一致しない", async () => {
    const legacy = `op_${createHash("sha256")
      .update(`ut-tdd-operator\0${REPO}\0${PRINCIPAL}`, "utf8")
      .digest("hex")
      .slice(0, 16)}`;
    const value = okValue(
      await derive({ salt: SALT_A, repository_identity: REPO, principal: PRINCIPAL }),
    );
    expect(value).not.toBe(legacy);
  });

  it("CANDIDATE-U-FCR-017 (e): salt が無い・空・32 byte でなければ actor_unresolved で止める", async () => {
    const inputs: unknown[] = [undefined, "", "00".repeat(31), "00".repeat(33)];
    for (const salt of inputs) {
      const result = await derive({ salt, repository_identity: REPO, principal: PRINCIPAL });
      expect(result).toEqual({ ok: false, code: "actor_unresolved" });
    }
  });

  it("CANDIDATE-U-FCR-017 (e): 出力に operator_salt の値を含めない", async () => {
    const result = await derive({ salt: SALT_A, repository_identity: REPO, principal: PRINCIPAL });
    expect(JSON.stringify(result)).not.toContain(SALT_A);
  });
});
