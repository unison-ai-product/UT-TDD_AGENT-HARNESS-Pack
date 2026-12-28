/**
 * 受入の証跡 (test のみ。src は変えていない):
 * - UTV4-AC-023: legacy 負債 (許容 allowlist の Bun 発火) の green と current の新規発火の failure を
 *   `analyzeRuntimePortability` が path で区別し、`buildDoctorResult` の集計が両順序で failure を返すことを確かめる。
 * - UTV4-AC-056 (a): 選好軸の項目をポリシー文書の deny 条件へ昇格する変更は、
 *   出どころが PO の指示の台帳の行 (FR-001 の検証) なしには拒否される。
 *   依拠する oracle: CANDIDATE-U-HPG-001 / 002 / 004 (dev/tests/policy-guard-stage-a.test.ts)。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildDoctorResult } from "../src/doctor/result.ts";
import type { GitChange } from "../src/github/git-diff.ts";
import {
  checkPolicyStageA,
  type PoLedgerEvidence,
  type PolicyGuardConfig,
  type ProvenancePort,
} from "../src/github/policy-guard.ts";
import { analyzeRuntimePortability } from "../src/lint/runtime-portability.ts";
import { runtimePortabilityMessages } from "../src/lint/runtime-portability-messages.ts";

describe("UTV4-AC-023: legacy の green は current の failure を相殺しない", () => {
  // 検出語彙をこの test 自身に直書きしない (runtime-portability lint は dev/tests/ も走査する)。
  const spawnLine = `spawnSync("${"bu"}${"n"}", ["x"]);`;
  const legacyDebtDoc = {
    path: "src/cli/distribution.ts",
    text: `${spawnLine}\n${spawnLine}\n`,
  };
  const currentDoc = { path: "src/new-current-module.ts", text: `${spawnLine}\n` };
  // package.json / tsconfig.json は実物を土台にし、検出面の違いだけを残す。
  const base = ["package.json", "tsconfig.json"].map((path) => ({
    path,
    text: readFileSync(join(process.cwd(), path), "utf8"),
  }));
  const analyze = (docs: { path: string; text: string }[]) =>
    analyzeRuntimePortability([...base, ...docs]);
  const ok = (docs: { path: string; text: string }[]) => {
    const r = analyze(docs);
    return { r, check: { ok: r.ok, messages: runtimePortabilityMessages(r) } };
  };

  it("legacy の許容 debt は green、同じ検出面の current の新規発火は failure として分離され、集計は両順序で failure", () => {
    const legacy = ok([legacyDebtDoc]);
    const current = ok([currentDoc]);
    expect(legacy.r.ok).toBe(true);
    expect(current.r.ok).toBe(false);
    expect(current.r.violations.map((v) => v.path)).toEqual([currentDoc.path]);

    // 同じ入力を 1 回で渡しても、failure は current の path だけに残り legacy の green で消えない。
    const both = analyze([legacyDebtDoc, currentDoc]);
    expect(both.ok).toBe(false);
    expect(both.violations.map((v) => v.path)).toEqual([currentDoc.path]);

    for (const checks of [
      [legacy.check, current.check],
      [current.check, legacy.check],
    ]) {
      const result = buildDoctorResult({ leadingMessages: [], checks });
      expect(result.ok).toBe(false);
      expect(result.messages.some((m) => m.includes(currentDoc.path))).toBe(true);
    }
  });

  it("legacy の許容 pin を超える行は current の failure として扱われる (green の流用を許さない)", () => {
    const over = analyze([
      { path: legacyDebtDoc.path, text: `${legacyDebtDoc.text}${spawnLine}\n` },
    ]);
    expect(over.ok).toBe(false);
  });
});

describe("UTV4-AC-056 (a): 選好の項目は PO の台帳の行なしに deny 条件へ昇格できない", () => {
  const CONFIG: PolicyGuardConfig = { policyPath: "docs/design/policy.md", idPrefix: "PP" };
  const changes: GitChange[] = [{ kind: "modified", path: CONFIG.policyPath }];
  const ledger: PoLedgerEvidence = { ledgerText: "[]", policyHeadDigest: "0".repeat(64) };
  let portCalls = 0;
  const portReturning = (ok: boolean): ProvenancePort => ({
    verify: () => {
      portCalls += 1;
      return ok ? { ok: true } : { ok: false, reason: "no ledger row" };
    },
  });
  const stage = (evidence: PoLedgerEvidence | null, provenance: ProvenancePort) =>
    checkPolicyStageA({
      config: CONFIG,
      changes,
      prNumber: 7,
      ledger: evidence,
      provenance,
      baselines: [],
    });

  it("台帳の証拠が無い、または台帳に対応する行が無い昇格は failure (出どころが示せない)", () => {
    portCalls = 0;
    const missing = stage(null, portReturning(true));
    expect(missing.state).toBe("failure");
    expect(missing.findings[0]?.code).toBe("po_record_missing");
    expect(portCalls).toBe(0);

    const unmatched = stage(ledger, portReturning(false));
    expect(unmatched.state).toBe("failure");
    expect(unmatched.findings[0]?.code).toBe("provenance_rejected");
    expect(portCalls).toBe(1);
  });

  it("台帳の行を port が受理するなら検査は進む (拒否は出どころの欠落が原因と切り分ける)", () => {
    const accepted = stage(ledger, portReturning(true));
    expect(accepted.findings).toEqual([]);
    expect(accepted.state).toBe("pending");
  });
});
