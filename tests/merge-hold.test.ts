import type { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { evaluateHold, extractIssueRefs, type HoldFacts } from "../src/feedback/merge-hold.ts";
import {
  createGhPrMergePorts,
  type GhPrMergePorts,
  runPrMerge,
} from "../src/feedback/review-merge-gate.ts";
import {
  type BackflowIssueSnapshot,
  findBackflowDuplicates,
} from "../src/github/backflow-duplicates.ts";
import { lintIssueForm } from "../src/github/issue-form-lint.ts";
import { noPocFacts } from "./fixtures/merge-ports.ts";

const head = "a".repeat(40);
const now = "2026-08-07T01:00:00.000Z";

function seedMergeReady(root: string): void {
  const requests = join(root, ".ut-tdd", "review", "requests");
  const receipts = join(root, ".ut-tdd", "review", "receipts");
  mkdirSync(requests, { recursive: true });
  mkdirSync(receipts, { recursive: true });
  writeFileSync(
    join(requests, "request.json"),
    JSON.stringify({
      memoryId: "review:465:head:1",
      pr: 465,
      exactHead: head,
      reviewRevision: "review-r1",
      authorFamily: "claude",
      requestedAt: "2026-08-07T00:30:00.000Z",
    }),
  );
  writeFileSync(
    join(receipts, "receipt.json"),
    JSON.stringify({
      memoryId: "review:465:head:1",
      pr: 465,
      head,
      reviewRevision: "review-r1",
      reviewerFamily: "codex",
      kind: "verdict",
      verdict: "PASS",
      blockingFindings: [],
      at: "2026-08-07T00:45:00.000Z",
    }),
  );
}

const clean: HoldFacts = { prLabels: [], issues: [], unreadable: [], labelsReadable: true };

function runMerge(readHoldFacts: GhPrMergePorts["readHoldFacts"] | undefined): {
  reason: string;
  ok: boolean;
  merges: number;
} {
  const root = mkdtempSync(join(tmpdir(), "ut-tdd-hold-"));
  let merges = 0;
  try {
    seedMergeReady(root);
    const ports: GhPrMergePorts = {
      readAdmission: () => ({ author: "alice", admitter: "bob" }),
      getPullRequest: () => ({
        pr: 465,
        headSha: head,
        evaluatedHeadSha: head,
        state: "OPEN",
        checksGreen: true,
        isDraft: false,
        mergeable: "MERGEABLE",
      }),
      getPullRequestChanges: () => [],
      mergePullRequest: () => {
        merges += 1;
      },
      checkBaselineConflict: () => null,
      readHoldFacts: readHoldFacts as GhPrMergePorts["readHoldFacts"],
      readPolicyFacts: () => ({ changedPaths: [], statuses: [] }),
      readPocAdmissionFacts: noPocFacts,
    };
    const result = runPrMerge({ repoRoot: root, pr: 465, now: () => now, ports });
    return { reason: result.reason, ok: result.ok, merges };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const holdIssue = (number: number, state: "OPEN" | "CLOSED" = "OPEN", labels = ["hold"]) => ({
  number,
  state,
  labels,
});

describe("hold による pr merge の deny (#2477 AC-049 b)", () => {
  it("CANDIDATE-U-LBLCTL-001: PR 自身・Closes・Refs の hold で deny し merge を呼ばない", () => {
    const cases: [HoldFacts, string][] = [
      [{ ...clean, prLabels: ["hold"] }, "hold_pr_label"],
      [{ ...clean, issues: [holdIssue(10)] }, "hold_issue:#10"],
      [{ ...clean, issues: [holdIssue(11)] }, "hold_issue:#11"],
    ];
    for (const [facts, reason] of cases) {
      const result = runMerge(() => facts);
      expect(result).toEqual({ ok: false, reason, merges: 0 });
    }
  });

  it("CANDIDATE-U-LBLCTL-002: hold の無い incident Issue を Closes する修正 PR は通る (hotfix 例外なし)", () => {
    const result = runMerge(() => ({ ...clean, issues: [holdIssue(12, "OPEN", ["incident"])] }));
    expect(result.ok).toBe(true);
    expect(result.merges).toBe(1);
  });

  it("CANDIDATE-U-LBLCTL-003: 閉じた Issue の hold は無視する", () => {
    const result = runMerge(() => ({ ...clean, issues: [holdIssue(10, "CLOSED")] }));
    expect(result.ok).toBe(true);
    expect(result.merges).toBe(1);
  });

  it("CANDIDATE-U-LBLCTL-004: ラベルを読めなければ deny (fail-close)", () => {
    const readers: HoldFacts[] = [
      { ...clean, issues: [holdIssue(5, "OPEN", [])], unreadable: [6] },
      { ...clean, labelsReadable: false },
    ];
    for (const facts of readers) {
      expect(runMerge(() => facts)).toEqual({
        ok: false,
        reason: "hold_labels_unreadable",
        merges: 0,
      });
    }
    const thrown = runMerge(() => {
      throw new Error("gh down");
    });
    expect(thrown).toEqual({ ok: false, reason: "hold_labels_unreadable", merges: 0 });
  });

  it("CANDIDATE-U-LBLCTL-016: readHoldFacts が無い注入は deny する (fail-open にしない)", () => {
    expect(runMerge(undefined)).toEqual({ ok: false, reason: "hold_labels_unreadable", merges: 0 });
  });

  it("CANDIDATE-U-LBLCTL-015: closingIssuesReferences だけが参照する hold の Issue で deny する", () => {
    const exec = ((_cmd: string, args: readonly string[]) =>
      args[0] === "pr"
        ? JSON.stringify({ labels: [], body: "", closingIssuesReferences: [{ number: 10 }] })
        : JSON.stringify({
            state: "OPEN",
            labels: [{ name: "hold" }],
          })) as unknown as typeof execFileSync;
    const ports = createGhPrMergePorts({ execFileSync: exec });
    expect(runMerge(ports.readHoldFacts)).toEqual({
      ok: false,
      reason: "hold_issue:#10",
      merges: 0,
    });
  });

  it("CANDIDATE-U-LBLCTL-010: backflow を参照する PR は hold が無ければ通り、下流 PR は同じ判定で止まる", () => {
    const backflowFix = runMerge(() => ({
      ...clean,
      issues: [holdIssue(30, "OPEN", ["backflow"])],
    }));
    const downstream = runMerge(() => ({ ...clean, prLabels: ["hold"] }));
    expect(backflowFix.ok).toBe(true);
    expect(downstream).toEqual({ ok: false, reason: "hold_pr_label", merges: 0 });
  });

  it("CANDIDATE-U-LBLCTL-011: extractIssueRefs はキーワード直後の同一 repo の番号だけを拾う", () => {
    expect(extractIssueRefs("Closes #5, #6 and #7")).toEqual([5, 6, 7]);
    expect(extractIssueRefs("refs #8\nFIXES #9")).toEqual([8, 9]);
    expect(extractIssueRefs("see #30")).toEqual([]);
    expect(extractIssueRefs("Refs acme/other#31")).toEqual([]);
    expect(extractIssueRefs("```\nCloses #32\n```")).toEqual([]);
  });

  it("CANDIDATE-U-LBLCTL-012: hold は完全一致だけ", () => {
    const facts: HoldFacts = {
      ...clean,
      prLabels: ["Hold", "on-hold", "hold "],
      issues: [holdIssue(1, "OPEN", ["HOLD", "holdx"])],
    };
    expect(evaluateHold(facts)).toEqual({ deny: false, reasons: [] });
  });

  it("CANDIDATE-U-LBLCTL-013: 理由を打ち切らず固定の並びで全部返す", () => {
    const facts: HoldFacts = {
      ...clean,
      prLabels: ["hold"],
      issues: [holdIssue(10), holdIssue(3)],
    };
    expect(evaluateHold(facts).reasons).toEqual([
      "hold_issue:#3",
      "hold_issue:#10",
      "hold_pr_label",
    ]);
  });

  it("参照番号が merged PR (state MERGED) のとき unreadable にせず、hold にもしない", () => {
    const exec = ((_cmd: string, args: readonly string[]) => {
      if (args[0] === "pr") {
        return JSON.stringify({ labels: [], body: "Refs #50, #51", closingIssuesReferences: [] });
      }
      if (args[2] === "50") return JSON.stringify({ state: "MERGED", labels: [{ name: "hold" }] });
      return JSON.stringify({ state: "WEIRD", labels: [] });
    }) as unknown as typeof execFileSync;
    const facts = createGhPrMergePorts({ execFileSync: exec }).readHoldFacts?.(465);
    expect(facts).toEqual({
      prLabels: [],
      issues: [{ number: 50, state: "CLOSED", labels: ["hold"] }],
      unreadable: [51],
      labelsReadable: true,
    });
  });

  it("CANDIDATE-U-LBLCTL-014: gh の応答を HoldFacts に変換し、不正は unreadable にする", () => {
    const exec = ((_cmd: string, args: readonly string[]) => {
      if (args[0] === "pr") {
        return JSON.stringify({
          labels: [{ name: "hold" }],
          body: "Refs #40, #41",
          closingIssuesReferences: [{ number: 42 }],
        });
      }
      if (args[2] === "40") return JSON.stringify({ state: "OPEN", labels: [{ name: "hold" }] });
      if (args[2] === "41") return "not json";
      return JSON.stringify({ state: "CLOSED", labels: "bad" });
    }) as unknown as typeof execFileSync;
    const facts = createGhPrMergePorts({ execFileSync: exec }).readHoldFacts?.(465);
    expect(facts).toEqual({
      prLabels: ["hold"],
      issues: [{ number: 40, state: "OPEN", labels: ["hold"] }],
      unreadable: [41, 42],
      labelsReadable: true,
    });
    const broken = (() => "[]") as unknown as typeof execFileSync;
    expect(
      createGhPrMergePorts({ execFileSync: broken }).readHoldFacts?.(465)?.labelsReadable,
    ).toBe(false);
  });
});

function loadForm(name: string): Record<string, unknown> {
  return parseYaml(
    readFileSync(join(process.cwd(), ".github/ISSUE_TEMPLATE", name), "utf8"),
  ) as Record<string, unknown>;
}

function mutateInput(
  form: Record<string, unknown>,
  id: string,
  change: (entry: Record<string, unknown>) => void,
): Record<string, unknown> {
  const copy = structuredClone(form) as { body: Record<string, unknown>[] };
  const entry = copy.body.find((candidate) => candidate.id === id);
  if (entry) change(entry);
  return copy;
}

describe("Issue Form の lint (#2477 AC-060 a / AC-046 c)", () => {
  it("CANDIDATE-U-LBLCTL-005: backflow.yml は design_path を必須にし、hold を付けない", () => {
    const form = loadForm("backflow.yml");
    const rule = { labels: ["backflow"], requiredInputs: ["design_path"] };
    expect(lintIssueForm(form, rule)).toEqual([]);
    expect(form.labels).not.toContain("hold");
    expect(
      lintIssueForm(
        mutateInput(form, "design_path", (e) => {
          e.validations = { required: false };
        }),
        rule,
      ),
    ).toEqual(["form_input_not_required:design_path"]);
    expect(
      lintIssueForm(
        mutateInput(form, "design_path", (e) => {
          e.id = "other";
        }),
        rule,
      ),
    ).toEqual(["form_input_missing:design_path"]);
    expect(lintIssueForm({ ...form, labels: ["ut-tdd"] }, rule)).toEqual([
      "form_label_missing:backflow",
    ]);
  });

  it("CANDIDATE-U-LBLCTL-006: forward.yml は起草元 (upstream_design) を必須にする", () => {
    const form = loadForm("forward.yml");
    const rule = { labels: ["forward"], requiredInputs: ["upstream_design"] };
    expect(lintIssueForm(form, rule)).toEqual([]);
    expect(
      lintIssueForm(
        mutateInput(form, "upstream_design", (e) => {
          e.validations = { required: false };
        }),
        rule,
      ),
    ).toEqual(["form_input_not_required:upstream_design"]);
  });
});

function backflow(
  number: number,
  path: string | null,
  overrides: Partial<BackflowIssueSnapshot> = {},
): BackflowIssueSnapshot {
  return {
    number,
    state: "OPEN",
    labels: ["backflow"],
    body: path === null ? "no section" : `### Design path\n\n${path}\n\n### Observed state\n\nx`,
    ...overrides,
  };
}

describe("backflow の重複検査 (#2477 AC-060 a)", () => {
  const path = "docs/design/harness/L6-function-design/a.md";

  it("CANDIDATE-U-LBLCTL-007: 書き方が違っても正規化した path で重複を見つける", () => {
    const result = findBackflowDuplicates([
      backflow(21, `./${path.replaceAll("/", "\\")}`),
      backflow(20, path),
    ]);
    expect(result).toEqual({ duplicates: [{ path, canonical: 20, duplicate: 21 }], invalid: [] });
  });

  it("CANDIDATE-U-LBLCTL-008: closed・別 path・非 backflow は重複に数えない", () => {
    const base = backflow(20, path);
    expect(
      findBackflowDuplicates([base, backflow(21, path, { state: "CLOSED" })]).duplicates,
    ).toEqual([]);
    expect(findBackflowDuplicates([base, backflow(22, "docs/other.md")]).duplicates).toEqual([]);
    expect(
      findBackflowDuplicates([base, backflow(21, path, { labels: ["forward"] })]).duplicates,
    ).toEqual([]);
  });

  it("CANDIDATE-U-LBLCTL-009: design_path が読めない backflow は invalid として返す", () => {
    const result = findBackflowDuplicates([
      backflow(23, null),
      backflow(24, "../x.md"),
      backflow(25, "/abs.md"),
      backflow(26, ""),
    ]);
    expect(result.duplicates).toEqual([]);
    expect(result.invalid).toEqual([
      "backflow_design_path_invalid:#23",
      "backflow_design_path_invalid:#24",
      "backflow_design_path_invalid:#25",
      "backflow_design_path_invalid:#26",
    ]);
  });
});
