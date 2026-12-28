/**
 * issue #2470: 本文の参照先が PR のとき (L6 poc-merge-admission.md §3)。
 * oracle: `CANDIDATE-U-POCADM-030`〜`033`。
 */
import { describe, expect, it } from "vitest";
import { runPrMerge } from "../src/feedback/review-merge-gate.ts";
import {
  gate,
  ghFake,
  issueJson,
  ledger,
  load,
  type Mod,
  pullJson,
  refUrl,
  row,
} from "./support/poc-admission-fixture.ts";
import { now, seedReview } from "./support/review-merge-gate-fixture.ts";

type Gh = ReturnType<typeof ghFake>;

function fake(
  body: string,
  issues: Record<number, Record<string, unknown>>,
  issueError?: Record<number, string>,
) {
  const adopted = ledger(row(), row({ poc_adoptions: [{ poc_issue: 20 }] }));
  return ghFake({ body, issues, issueError, ledgerByRef: { "origin/main": adopted } });
}

function merge(m: Mod, gh: Gh) {
  const g = gate(() => m.readPocAdmissionFacts(465, gh.runGh));
  try {
    seedReview(g.root, "PASS");
    const r = runPrMerge({ repoRoot: g.root, pr: 465, now: () => now, ports: g.port });
    return { ok: r.ok, reason: r.reason, merges: g.merges.length };
  } finally {
    g.cleanup();
  }
}

const STATES = ["OPEN", "CLOSED", "MERGED"];

describe("PoC admission の参照先が PR のとき (UTV4-AC-027 (a)(b))", () => {
  it("CANDIDATE-U-POCADM-030: 合流済み PR への参照は判定から外して MERGED。production 側の Issue には数えない", async () => {
    const m = await load();
    const unrelated = fake("Refs #20", { 20: pullJson(20, "MERGED", [], "") });
    expect(m.readPocAdmissionFacts(465, unrelated.runGh).linkedIssues).toEqual([]);
    expect(merge(m, unrelated)).toMatchObject({ ok: true, merges: 1 });
    const asProduction = fake("Refs #10 / #20", {
      10: issueJson(10, "CLOSED", ["poc"], ""),
      20: pullJson(20, "MERGED", [], "PoC: #10"),
    });
    expect(merge(m, asProduction)).toEqual({
      ok: false,
      reason: "poc_production_issue_missing",
      merges: 0,
    });
  });

  it("CANDIDATE-U-POCADM-031: poc ラベルの無い open / closed の PR も同じく外す", async () => {
    const m = await load();
    for (const state of ["OPEN", "CLOSED"]) {
      const gh = fake("Refs #20", { 20: pullJson(20, state, [], "") });
      expect(m.readPocAdmissionFacts(465, gh.runGh).linkedIssues, state).toEqual([]);
      expect(merge(m, gh), state).toMatchObject({ ok: true, merges: 1 });
    }
  });

  it("CANDIDATE-U-POCADM-032: poc ラベルの PR は台帳の行と production Issue があっても DENY", async () => {
    const m = await load();
    for (const state of STATES) {
      const gh = fake("Refs #20 / #11", {
        11: issueJson(11, "OPEN", [], "PoC: #20"),
        20: pullJson(20, state, ["poc"], ""),
      });
      expect(merge(m, gh), state).toEqual({
        ok: false,
        reason: "poc_adoption_missing",
        merges: 0,
      });
    }
  });

  it("CANDIDATE-U-POCADM-033: PR と確定できない応答と取得失敗は DENY", async () => {
    const m = await load();
    const merged = pullJson(20, "MERGED", [], "");
    const cases: Record<string, Gh> = {
      unknownPullState: fake("Refs #20", { 20: pullJson(20, "DRAFT", [], "") }),
      mergedIssue: fake("Refs #20", { 20: issueJson(20, "MERGED", [], "") }),
      noUrl: fake("Refs #20", { 20: { ...merged, url: undefined } }),
      otherKind: fake("Refs #20", {
        20: { ...merged, url: "https://github.com/example/repo/discussions/20" },
      }),
      otherNumber: fake("Refs #20", { 20: { ...merged, url: refUrl("pull", 21) } }),
      fetchFailure: fake("Refs #20", {}, { 20: "HTTP 502" }),
    };
    for (const [label, gh] of Object.entries(cases)) {
      expect(() => m.readPocAdmissionFacts(465, gh.runGh), label).toThrow();
      const result = merge(m, gh);
      expect(result.reason, label).toContain("poc_admission_unavailable:");
      expect(result.merges, label).toBe(0);
    }
  });
});
