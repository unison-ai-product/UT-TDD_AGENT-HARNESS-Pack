/**
 * issue #2470: 台帳の不在と取得失敗の区別 (L6 poc-merge-admission.md §3 / §6 / §8、#2868 c7909675046)。
 * oracle: `CANDIDATE-U-POCADM-025`〜`029`。
 */
import { describe, expect, it } from "vitest";
import { runPrMerge } from "../src/feedback/review-merge-gate.ts";
import { evaluateGithubOpsGuard } from "../src/github/ops-guard.ts";
import { dualRootDirs } from "../src/shared/dual-root-docs.ts";
import {
  ADOPTED,
  gate,
  ghFake,
  issueJson,
  LEDGER_PATH,
  load,
  type Mod,
} from "./support/poc-admission-fixture.ts";
import { now, seedReview } from "./support/review-merge-gate-fixture.ts";

// ---- 台帳の不在と取得失敗の区別 (L6 §3 / §6 / §8): 025〜029 ----
function expectUnavailable(m: Mod, gh: ReturnType<typeof ghFake>, label: string) {
  expect(() => m.readPocAdmissionFacts(465, gh.runGh), label).toThrow();
  const g = gate(() => m.readPocAdmissionFacts(465, gh.runGh));
  try {
    seedReview(g.root, "PASS");
    const r = runPrMerge({ repoRoot: g.root, pr: 465, now: () => now, ports: g.port });
    expect(r.decision, label).toBe("deny");
    expect(r.reason, label).toContain("poc_admission_unavailable:");
    expect(g.merges, label).toEqual([]);
  } finally {
    g.cleanup();
  }
}

const PRESENT = {
  body: "Refs #10",
  issues: { 10: issueJson(10, "closed", ["poc"], "") },
  ledgerByRef: { "origin/main": ADOPTED },
};

describe("PoC 台帳の不在と取得失敗の区別 (UTV4-AC-027 (a)(b))", () => {
  it("CANDIDATE-U-POCADM-025: ls-tree が出力空なら ledgerAbsent の対象外となり、Issue も台帳本文も読まず MERGED", async () => {
    const m = await load();
    const gh = ghFake({ body: "Refs #10", lsTree: { out: "" } });
    const f = m.readPocAdmissionFacts(465, gh.runGh);
    expect(f).toEqual({
      headRef: "feat/x",
      baseRef: "main",
      ledgerText: "",
      ledgerAbsent: true,
      linkedIssues: [],
    });
    expect(gh.calls.filter((c) => c[1] === "cat-file" || c[1] === "issue")).toEqual([]);
    const listed = gh.calls.filter((c) => c[1] === "ls-tree");
    expect(listed).toHaveLength(1);
    expect(listed[0]?.slice(0, 6)).toEqual([
      "git",
      "ls-tree",
      "-z",
      "--full-tree",
      "origin/main",
      "--",
    ]);
    // 旧・新の 2 つをちょうど 1 回ずつ渡す。順は定数の今の形で変わり、ls-tree の結果に影響しない。
    expect(listed[0]?.slice(6).sort()).toEqual([...dualRootDirs(LEDGER_PATH)].sort());
    expect(m.evaluatePocMergeAdmission(f)).toEqual({ target: false, ok: true, reasons: [] });
    const g = gate(() => m.readPocAdmissionFacts(465, gh.runGh));
    try {
      seedReview(g.root, "PASS");
      const r = runPrMerge({ repoRoot: g.root, pr: 465, now: () => now, ports: g.port });
      expect(r.ok).toBe(true);
      expect(g.merges).toHaveLength(1);
    } finally {
      g.cleanup();
    }
  });

  it("CANDIDATE-U-POCADM-026: 台帳があり JSON でない・配列でないときは、PoC 参照の有無に依らず DENY", async () => {
    const m = await load();
    for (const text of ["not json", "{}"]) {
      for (const body of ["Refs #10", ""]) {
        const gh = ghFake({ ...PRESENT, body, ledgerByRef: { "origin/main": text } });
        expectUnavailable(m, gh, `${text} / ${body}`);
      }
    }
  });

  it("CANDIDATE-U-POCADM-027: ls-tree の失敗、台帳ありでの git cat-file の失敗・timeout・空文字は不在扱いにせず DENY", async () => {
    const m = await load();
    const cases = {
      lsTreeError: { lsTree: { error: "fatal: Not a valid object name origin/main" } },
      showError: { ledgerError: "fatal: bad object" },
      showTimeout: { ledgerError: "spawnSync git ETIMEDOUT" },
      showEmpty: { ledgerByRef: { "origin/main": "" } },
    };
    for (const [label, over] of Object.entries(cases)) {
      expectUnavailable(m, ghFake({ ...PRESENT, ...over }), label);
    }
  });

  it("CANDIDATE-U-POCADM-028: 台帳が読めても gh pr view / gh issue view の失敗は DENY", async () => {
    const m = await load();
    expectUnavailable(m, ghFake({ ...PRESENT, prError: "HTTP 502" }), "pr view");
    expectUnavailable(m, ghFake({ ...PRESENT, issueError: { 10: "HTTP 502" } }), "issue view");
    // 例外 message の `,` で reason が 2 つに割れない。
    const prError = "Command failed: gh pr view 465 --json headRefName,baseRefName,body";
    const g = gate(() => m.readPocAdmissionFacts(465, ghFake({ ...PRESENT, prError }).runGh));
    try {
      seedReview(g.root, "PASS");
      const r = runPrMerge({ repoRoot: g.root, pr: 465, now: () => now, ports: g.port });
      expect(r.reason.split(",")).toEqual([
        "poc_admission_unavailable:Command failed: gh pr view 465 --json headRefName;baseRefName;body",
      ]);
    } finally {
      g.cleanup();
    }
  });

  it("CANDIDATE-U-POCADM-029: 台帳が不在の poc/x -> main は admission の対象外だが、poc-no-main-merge guard は拒否する", async () => {
    const m = await load();
    const gh = ghFake({ head: "poc/x", lsTree: { out: "" } });
    const f = m.readPocAdmissionFacts(465, gh.runGh);
    expect(m.evaluatePocMergeAdmission(f).target).toBe(false);
    const guard = evaluateGithubOpsGuard({ headRef: f.headRef, baseRef: f.baseRef });
    expect(guard.findings.map((x) => x.code)).toContain("poc-no-main-merge");
  });
});
