import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkPolicyStageA, type PolicyStageAInput } from "../src/github/policy-guard.ts";
import {
  DECISION_LEDGER_PATH,
  ledgerProvenancePort,
  sha256Hex,
} from "../src/github/policy-guard-provenance.ts";

/**
 * 出どころの検査 (UTV4-FR-001)。L7: dev/docs/test-design/harness/L7-unit/L7-harness-policy-guard-test-design.md。
 * oracle: CANDIDATE-U-HPG-001〜004 / 028〜030。純粋関数。実 git・network・LLM を使わない。
 */
const POLICY = "dev/docs/governance/harness-policy.md";
const POLICY_BODY = "# policy v2 (head)\n";
const DIGEST = sha256Hex(POLICY_BODY);
const PR = 2700;

const change = (path: string) => ({ path, pr: PR, target_digest: DIGEST });
const row = (overrides: Record<string, unknown> = {}) => ({
  decision_id: "V4D-900",
  status: "active",
  verified: true,
  policy_changes: [change(POLICY)],
  ...overrides,
});
const run = (
  rows: unknown,
  overrides: { changes?: string[]; pr?: number; digest?: string | null } = {},
) => {
  const input: PolicyStageAInput = {
    config: { policyPath: POLICY, idPrefix: "HP" },
    changes: (overrides.changes ?? [POLICY]).map((path) => ({ kind: "modified" as const, path })),
    prNumber: overrides.pr ?? PR,
    ledger: {
      ledgerText: rows === null ? null : JSON.stringify(rows),
      policyHeadDigest: overrides.digest === undefined ? DIGEST : overrides.digest,
    },
    provenance: ledgerProvenancePort,
    baselines: [],
  };
  return checkPolicyStageA(input);
};

describe("台帳の行による出どころの検査 (L6 §12)", () => {
  it("CANDIDATE-U-HPG-001: この PR・policyPath を名指しする行が base の台帳に無ければ HP-008", () => {
    for (const rows of [[], [row({ policy_changes: undefined })], [row({ policy_changes: [] })]]) {
      const result = run(rows);
      expect(result.state).toBe("failure");
      expect(result.findings.map((f) => f.id)).toEqual(["HP-008"]);
    }
    expect(run(null).state).toBe("failure");
    expect(run("not-an-array").state).toBe("failure");
  });

  it("CANDIDATE-U-HPG-002: active かつ verified で、PR・path・digest が一致する行は受理される", () => {
    const result = run([row({ decision_id: "V4D-001", policy_changes: [change("x")] }), row()]);
    expect(result.findings).toEqual([]);
    expect(result.state).toBe("pending");
  });

  it("CANDIDATE-U-HPG-003: unverified・superseded の行は拒否 (行の順序に依らない)", () => {
    for (const bad of [{ verified: false }, { status: "superseded" }, { verified: "true" }]) {
      expect(run([row(bad)]).state).toBe("failure");
      const unrelated = row({
        decision_id: "V4D-901",
        policy_changes: [{ ...change(POLICY), pr: PR + 1 }],
      });
      expect(run([row(bad), unrelated]).state).toBe("failure");
      expect(run([unrelated, row(bad)]).state).toBe("failure");
      // 受理される行が 1 つでもあれば、不正な行の前後どちらにあっても通る
      expect(run([row(bad), row({ decision_id: "V4D-902" })]).state).toBe("pending");
      expect(run([row({ decision_id: "V4D-902" }), row(bad)]).state).toBe("pending");
    }
  });

  it("CANDIDATE-U-HPG-004: 別の PR、または head 側の digest と異なる行の流用は拒否", () => {
    expect(run([row()], { pr: PR + 1 }).state).toBe("failure");
    expect(
      run([row()], { digest: sha256Hex("# policy v3 (edited after instruction)\n") }).state,
    ).toBe("failure");
    expect(run([row()], { digest: null }).state).toBe("failure");
    expect(run([row({ policy_changes: [{ ...change(POLICY), pr: PR + 1 }] })]).state).toBe(
      "failure",
    );
  });

  it("CANDIDATE-U-HPG-038: 指示の後に head の policyPath の本文が変わった (digest 不一致) 行は拒否、一致するときだけ通る", () => {
    const edited = sha256Hex("# policy v3 (edited after instruction)\n");
    expect(run([row()], { digest: edited }).state).toBe("failure");
    expect(
      run([row({ policy_changes: [{ ...change(POLICY), target_digest: edited }] })], {
        digest: edited,
      }).state,
    ).toBe("pending");
  });

  it("CANDIDATE-U-HPG-028: 変更する対象 path が行に名指しされた path の範囲外を含めば拒否", () => {
    const other = "docs/governance/other-rule.md";
    expect(run([row()], { changes: [POLICY, other] }).state).toBe("failure");
    expect(
      run([row({ policy_changes: [change(POLICY), change(other)] })], { changes: [other, POLICY] })
        .state,
    ).toBe("pending");
    // 別の行が other を名指ししても、policyPath の行とは合算しない
    expect(
      run([row(), row({ policy_changes: [change(other)] })], { changes: [POLICY, other] }).state,
    ).toBe("failure");
  });

  it("CANDIDATE-U-HPG-029: 同じ入力は同じ結果。入力に自己申告の項目を持たず、本体は network・LLM・書き込みを使わない", () => {
    expect(run([row()])).toEqual(run([row()]));
    const source = readFileSync("src/github/policy-guard-provenance.ts", "utf8");
    expect(source).not.toMatch(
      /fetch\(|https?:|child_process|writeFile|process\.env|origin|quote/u,
    );
  });

  it("CANDIDATE-U-HPG-030: port の入力型に承認・ack・label・別アカウント・新しい台帳の項目が無く、読む台帳は既存の 1 本だけ", () => {
    const source = readFileSync("src/github/policy-guard.ts", "utf8");
    const iface = source.slice(
      source.indexOf("export interface PoLedgerEvidence"),
      source.indexOf("export interface BaselineSnapshot"),
    );
    expect(iface).not.toMatch(/approv|ack|label|account|signature/iu);
    expect(DECISION_LEDGER_PATH).toBe("dev/docs/governance/candidates/v4-decision-ledger.json");
  });
});
