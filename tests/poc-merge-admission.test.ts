/**
 * issue #2470 (UTV4-FR-018 / UTV4-AC-027 (a)(b)) Red tests。
 * 契約: dev/docs/design/harness/L6-function-design/poc-merge-admission.md
 * test-design: dev/docs/test-design/harness/L7-unit/L7-poc-merge-admission-test-design.md の
 * `CANDIDATE-U-POCADM-001`〜`024` (AC-027 (c) は #2471 で撤回済みのため含めない。025〜029 は poc-merge-admission-ledger-absent.test.ts)。
 *
 * 実装 module は `src/github/poc-merge-admission.ts`、`runPrMerge` への組み込みは `src/feedback/run-pr-merge.ts`。
 * Red の `it.fails` は Green で `it` に戻した。fixture の健全性は末尾の通常テストで確かめる。
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runPrMerge } from "../src/feedback/review-merge-gate.ts";
import {
  ADOPTED,
  facts,
  gate,
  ghFake,
  issueJson,
  LEDGER_PATH,
  ledger,
  load,
  oidOf,
  poc,
  prod,
  row,
} from "./support/poc-admission-fixture.ts";
import { now, seedReview } from "./support/review-merge-gate-fixture.ts";

// ---- 採用の記録 (L6 §4): 001〜005 ----
describe("PoC 採用の記録 isPocAdopted (UTV4-AC-027 (a))", () => {
  it("CANDIDATE-U-POCADM-001: 既定の行は PoC #10 の採用として true", async () => {
    const m = await load();
    expect(m.isPocAdopted(ADOPTED, 10)).toBe(true);
  });

  it("CANDIDATE-U-POCADM-002: status が active でない行、verified が true でない行は採用に数えない", async () => {
    const m = await load();
    expect(m.isPocAdopted(ledger(row({ status: "superseded" })), 10)).toBe(false);
    expect(m.isPocAdopted(ledger(row({ verified: false })), 10)).toBe(false);
  });

  it("CANDIDATE-U-POCADM-003: 台帳が JSON でない・配列でない・poc_adoptions が配列でないとき throw せず false", async () => {
    const m = await load();
    for (const text of ["not json", "{}", ledger(row({ poc_adoptions: "10" }))]) {
      expect(() => m.isPocAdopted(text, 10)).not.toThrow();
      expect(m.isPocAdopted(text, 10)).toBe(false);
    }
  });

  it("CANDIDATE-U-POCADM-004: 行が別の PoC Issue (#99) だけを名指しするとき PoC #10 は採用されない", async () => {
    const m = await load();
    expect(m.isPocAdopted(ledger(row({ poc_adoptions: [{ poc_issue: 99 }] })), 10)).toBe(false);
  });

  it("CANDIDATE-U-POCADM-005: 台帳に行が無いとき false (Issue 本文は判定に渡らない)", async () => {
    const m = await load();
    expect(m.isPocAdopted("[]", 10)).toBe(false);
  });
});

// ---- 対象の判定と admission (L6 §2 / §5): 006〜014, 021〜022 ----
describe("PoC merge admission evaluatePocMergeAdmission (UTV4-AC-027 (a)(b))", () => {
  it("CANDIDATE-U-POCADM-006: poc ラベルも poc/* head も無い PR は対象外で ok", async () => {
    const m = await load();
    const r = m.evaluatePocMergeAdmission(
      facts({ linkedIssues: [{ number: 5, state: "open", labels: [], body: "" }] }),
    );
    expect(r).toEqual({ target: false, ok: true, reasons: [] });
  });

  it("CANDIDATE-U-POCADM-007: 既定値 (採用済みで production Issue あり) は対象かつ ok", async () => {
    const m = await load();
    expect(m.evaluatePocMergeAdmission(facts())).toEqual({ target: true, ok: true, reasons: [] });
  });

  it("CANDIDATE-U-POCADM-008: PoC Issue が open のまま、または台帳に行が無いと poc_adoption_missing (採用前の merge を通さない)", async () => {
    const m = await load();
    const open = m.evaluatePocMergeAdmission(facts({ linkedIssues: [poc(10, "open"), prod(11)] }));
    expect(open.reasons).toEqual(["poc_adoption_missing"]);
    const noRow = m.evaluatePocMergeAdmission(facts({ ledgerText: "[]" }));
    expect(noRow.reasons).toEqual(["poc_adoption_missing"]);
    expect(noRow.ok).toBe(false);
  });

  it("CANDIDATE-U-POCADM-009: production Issue が無いと poc_production_issue_missing (採用後でも別 Issue が要る)", async () => {
    const m = await load();
    const r = m.evaluatePocMergeAdmission(facts({ linkedIssues: [poc(10)] }));
    expect(r).toEqual({ target: true, ok: false, reasons: ["poc_production_issue_missing"] });
  });

  it("CANDIDATE-U-POCADM-010: production Issue の本文が別番号 (PoC: #99) か、行頭でない PoC: #10 のときは対応しない", async () => {
    const m = await load();
    const other = m.evaluatePocMergeAdmission(
      facts({ linkedIssues: [poc(10), prod(11, "PoC: #99")] }),
    );
    expect(other.reasons).toEqual(["poc_production_issue_missing"]);
    const midLine = m.evaluatePocMergeAdmission(
      facts({ linkedIssues: [poc(10), prod(11, "背景: 本件は PoC: #10 の続き")] }),
    );
    expect(midLine.reasons).toEqual(["poc_production_issue_missing"]);
  });

  it("CANDIDATE-U-POCADM-011: poc ラベルの 2 件目に production Issue が無いときは、並びを変えても検出する", async () => {
    const m = await load();
    const ledger2 = ledger(row(), row({ poc_adoptions: [{ poc_issue: 12 }] }));
    const first = [poc(10), prod(11), poc(12)];
    const second = [poc(12), poc(10), prod(11)];
    for (const linkedIssues of [first, second]) {
      const r = m.evaluatePocMergeAdmission(facts({ ledgerText: ledger2, linkedIssues }));
      expect(r.reasons).toEqual(["poc_production_issue_missing"]);
    }
  });

  it("CANDIDATE-U-POCADM-012: head が poc/* で base が main なら poc_head_to_main を含める", async () => {
    const m = await load();
    const r = m.evaluatePocMergeAdmission(facts({ headRef: "poc/x" }));
    expect(r.reasons).toContain("poc_head_to_main");
  });

  it("CANDIDATE-U-POCADM-013: 違反が複数あるとき 1 回の判定で全部を昇順に返す", async () => {
    const m = await load();
    const r = m.evaluatePocMergeAdmission(
      facts({ headRef: "poc/x", ledgerText: "[]", linkedIssues: [poc(10)] }),
    );
    expect(r).toEqual({
      target: true,
      ok: false,
      reasons: ["poc_adoption_missing", "poc_head_to_main", "poc_production_issue_missing"],
    });
  });

  it("CANDIDATE-U-POCADM-014: head の正規化 (refs/heads/ と origin/ の接頭辞) を外すと迂回できる。正規化後は poc_head_to_main", async () => {
    const m = await load();
    for (const headRef of ["refs/heads/poc/x", "origin/poc/x"]) {
      const r = m.evaluatePocMergeAdmission(facts({ headRef }));
      expect(r.reasons, headRef).toContain("poc_head_to_main");
    }
  });

  it("CANDIDATE-U-POCADM-021: 負例 (AI 記入): Issue 本文の 結論: 採用 と closed 状態は、台帳の行が無ければ採用の根拠にならない", async () => {
    const m = await load();
    const body = "## 判定\n結論: 採用\n根拠: 検証済み";
    const r = m.evaluatePocMergeAdmission(
      facts({ ledgerText: "[]", linkedIssues: [poc(10, "closed", body), prod(11)] }),
    );
    expect(r.reasons).toEqual(["poc_adoption_missing"]);
    expect(r.ok).toBe(false);
  });

  it("CANDIDATE-U-POCADM-022: 負例 (別対象): 台帳の行が PoC #99 だけを名指しするとき、PoC #10 の merge は通さない", async () => {
    const m = await load();
    const r = m.evaluatePocMergeAdmission(
      facts({ ledgerText: ledger(row({ poc_adoptions: [{ poc_issue: 99 }] })) }),
    );
    expect(r.reasons).toEqual(["poc_adoption_missing"]);
  });
});

// ---- adapter (L6 §3 / §8): 015〜017, 023〜024 ----
describe("PoC admission adapter readPocAdmissionFacts (UTV4-AC-027 (a)(b))", () => {
  it("CANDIDATE-U-POCADM-015: PR 本文の参照は重複を除き、Issue を 1 件ずつ読む (Closes #11 と Refs #10 の重複)", async () => {
    const m = await load();
    const gh = ghFake({
      body: "Closes #11\nRefs #10\nRefs #10",
      issues: {
        10: issueJson(10, "closed", ["poc"], ""),
        11: issueJson(11, "open", [], "PoC: #10"),
      },
      ledgerByRef: { "origin/main": ADOPTED },
    });
    const f = m.readPocAdmissionFacts(465, gh.runGh);
    const issueCalls = gh.calls.filter((c) => c[1] === "issue").map((c) => c[3]);
    expect(issueCalls.sort()).toEqual(["10", "11"]);
    expect(f.linkedIssues).toHaveLength(2);
  });

  it("CANDIDATE-U-POCADM-016: Issue の取得に失敗したら throw し、読めた分だけを返さない", async () => {
    const m = await load();
    const gh = ghFake({
      body: "Closes #11\nRefs #10",
      issues: { 11: issueJson(11, "open", [], "PoC: #10") },
      issueError: { 10: "HTTP 404" },
      ledgerByRef: { "origin/main": ADOPTED },
    });
    expect(() => m.readPocAdmissionFacts(465, gh.runGh)).toThrow();
  });

  it("CANDIDATE-U-POCADM-017: 応答の型が合わない (labels が配列でない / state が open・closed 以外) と invalid_response で throw", async () => {
    const m = await load();
    const badLabels = ghFake({
      body: "Refs #10",
      issues: { 10: { number: 10, state: "closed", labels: "poc", body: "" } },
      ledgerByRef: { "origin/main": ADOPTED },
    });
    expect(() => m.readPocAdmissionFacts(465, badLabels.runGh)).toThrow("invalid_response");
    const badState = ghFake({
      body: "Refs #10",
      issues: { 10: issueJson(10, "merged", ["poc"], "") },
      ledgerByRef: { "origin/main": ADOPTED },
    });
    expect(() => m.readPocAdmissionFacts(465, badState.runGh)).toThrow("invalid_response");
  });

  it("CANDIDATE-U-POCADM-023: 台帳の git cat-file が失敗・空文字なら throw する (採用なしとして通さない)", async () => {
    const m = await load();
    const failing = ghFake({
      body: "Refs #10",
      issues: { 10: issueJson(10, "closed", ["poc"], "") },
      ledgerError: "fatal: bad object",
    });
    expect(() => m.readPocAdmissionFacts(465, failing.runGh)).toThrow();
    const empty = ghFake({
      body: "Refs #10",
      issues: { 10: issueJson(10, "closed", ["poc"], "") },
      ledgerByRef: { "origin/main": "" },
    });
    expect(() => m.readPocAdmissionFacts(465, empty.runGh)).toThrow();
  });

  it("CANDIDATE-U-POCADM-024: 台帳は base 側 (origin/<baseRef>:) からだけ読む。PR 自身が足した行では採用にならない", async () => {
    const m = await load();
    const gh = ghFake({
      body: "Closes #11\nRefs #10",
      issues: {
        10: issueJson(10, "closed", ["poc"], ""),
        11: issueJson(11, "open", [], "PoC: #10"),
      },
      ledgerByRef: { "origin/main": "[]", "feat/x": ADOPTED },
    });
    const f = m.readPocAdmissionFacts(465, gh.runGh);
    const lists = gh.calls.filter((c) => c[1] === "ls-tree");
    expect(lists.map((c) => c[4])).toEqual(["origin/main"]);
    expect(lists[0]).toContain(LEDGER_PATH);
    const reads = gh.calls.filter((c) => c[1] === "cat-file").map((c) => c[3]);
    expect(reads).toEqual([oidOf("origin/main")]);
    expect(m.evaluatePocMergeAdmission(f).reasons).toContain("poc_adoption_missing");
  });
});

// ---- runPrMerge への組み込み (L6 §6): 018〜020 ----
// 全 receipt (merge_intent / merge_result) を読む。018 は intent の不在と result の decision / reason を直接検査する。
function allReceipts(root: string): Array<Record<string, unknown>> {
  const dir = join(root, ".ut-tdd", "logs");
  return readdirSync(dir)
    .filter((name) => name.endsWith(".jsonl"))
    .flatMap((name) => readFileSync(join(dir, name), "utf8").split("\n"))
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("PoC admission in runPrMerge (UTV4-AC-027 (a)(b))", () => {
  it("CANDIDATE-U-POCADM-018: review が merge_ready でも台帳に採用が無ければ DENY し、merge port を呼ばない", () => {
    const g = gate(() => facts({ ledgerText: "[]" }));
    try {
      seedReview(g.root, "PASS");
      const result = runPrMerge({ repoRoot: g.root, pr: 465, now: () => now, ports: g.port });
      expect(g.admissions).toEqual([465]);
      expect(result.ok).toBe(false);
      expect(result.decision).toBe("deny");
      expect(result.reason).toContain("poc_adoption_missing");
      expect(g.merges).toEqual([]);
      const receipts = allReceipts(g.root);
      expect(receipts.some((r) => r.receiptKind === "merge_intent")).toBe(false);
      const results = receipts.filter((r) => r.receiptKind === "merge_result");
      expect(results).toHaveLength(1);
      expect(results[0]?.decision).toBe("deny");
      expect(String(results[0]?.reason)).toContain("poc_adoption_missing");
    } finally {
      g.cleanup();
    }
  });

  it("CANDIDATE-U-POCADM-019: admission の取得が throw なら poc_admission_unavailable で DENY。既定値なら MERGED", () => {
    const failing = gate(() => {
      throw new Error("gh unavailable");
    });
    try {
      seedReview(failing.root, "PASS");
      const r = runPrMerge({
        repoRoot: failing.root,
        pr: 465,
        now: () => now,
        ports: failing.port,
      });
      expect(r.ok).toBe(false);
      expect(r.reason).toContain("poc_admission_unavailable:");
      expect(failing.merges).toEqual([]);
    } finally {
      failing.cleanup();
    }
    const adopted = gate(() => facts());
    try {
      seedReview(adopted.root, "PASS");
      const r = runPrMerge({
        repoRoot: adopted.root,
        pr: 465,
        now: () => now,
        ports: adopted.port,
      });
      expect(r.ok).toBe(true);
      expect(adopted.merges).toHaveLength(1);
    } finally {
      adopted.cleanup();
    }
  });

  it("CANDIDATE-U-POCADM-020: review が FLAG のときは admission の reason との和集合 (昇順、, 区切り) を返す", () => {
    const g = gate(() => facts({ ledgerText: "[]" }));
    try {
      seedReview(g.root, "FLAG");
      const r = runPrMerge({ repoRoot: g.root, pr: 465, now: () => now, ports: g.port });
      expect(g.admissions).toEqual([465]);
      // review の token (FLAG) と admission の reason の和集合、昇順、`,` 区切り。
      expect(r.reason.split(",")).toEqual([
        "blocking_finding:finding",
        "flagged",
        "poc_adoption_missing",
        "state:verdict",
      ]);
      expect(g.merges).toEqual([]);
    } finally {
      g.cleanup();
    }
  });
});

// fixture の健全性: 実装に依存せず、失敗が実装の欠陥以外の理由で起きないことを確かめる。
describe("PoC admission fixture", () => {
  it("fixture: 既定の facts は採用済みの台帳と PoC #10 / production #11 を持つ", () => {
    const f = facts();
    expect(JSON.parse(f.ledgerText)).toEqual([row()]);
    expect(f.linkedIssues.map((i) => i.number)).toEqual([10, 11]);
  });

  it("fixture: fake gh は PR 本文と Issue を記録し、台帳は base 側の ref でだけ返す", () => {
    const gh = ghFake({
      body: "Refs #10",
      issues: { 10: issueJson(10, "closed", ["poc"], "") },
      ledgerByRef: { "origin/main": ADOPTED },
    });
    gh.run("gh", ["pr", "view", "465"]);
    expect(gh.calls[0]).toEqual(["gh", "pr", "view", "465"]);
    const read = (ref: string) => {
      gh.run("git", ["ls-tree", "-z", "--full-tree", ref, "--", LEDGER_PATH]);
      return gh.run("git", ["cat-file", "blob", oidOf(ref)]);
    };
    expect(read("origin/main")).toBe(ADOPTED);
    expect(read("feat/x")).toBe("");
  });
});
