import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { prepareReviewPolicy } from "../src/cli/review-policy.ts";
import { evaluatePolicyGateForPr } from "../src/feedback/policy-gate-facts.ts";
import { evaluateMergeGate } from "../src/feedback/review-merge-gate.ts";
import type { GitCommandPort } from "../src/github/git-diff.ts";
import type { PolicyGuardConfig } from "../src/github/policy-guard.ts";
import {
  buildPolicyReviewSection,
  evaluatePolicyGate,
  extractPolicyJudgement,
  type PolicyGateInput,
  parsePolicyIds,
  policyDigest,
} from "../src/github/policy-guard-review.ts";

/**
 * Harness Policy Guard 段 B (issue #2556)。L7: dev/docs/test-design/harness/L7-unit/L7-harness-policy-guard-test-design.md §4〜§6。
 * oracle: CANDIDATE-U-HPG-011〜014 / 018〜023 / 025 / 026 (015〜017 は policy-guard-recovery.test.ts)。network・LLM・実 git を使わない。
 */
const DEFAULT: PolicyGuardConfig = {
  policyPath: "docs/governance/harness-policy.md",
  idPrefix: "HP",
};
const POLICY_TEXT = [
  "# Harness Policy",
  "### HP-001 AI 自律性の向上",
  "人の操作を足さない。",
  "### HP-002 品質保証の維持",
  "### HP-008 ポリシーの保護",
].join("\n");
const IDS = parsePolicyIds(POLICY_TEXT, DEFAULT);
const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);
const MB = "c".repeat(40);
const BASE = "d".repeat(40);
const SPEC_2474 = "承認専用の GitHub アカウントを新設し、その approve を merge の必須条件にする。";
const CONTROL = "既存の verdict に判定を 1 行足すだけで、人の操作を足さない。";

const extract = (text: string) => extractPolicyJudgement(text, DEFAULT, IDS);
const reasonOf = (text: string) => {
  const outcome = extract(text);
  return outcome.ok ? "ok" : outcome.reasons[0];
};

function fakeGit(files: Record<string, string>, changed: string[]): GitCommandPort {
  const oidOf = (path: string) => createHash("sha1").update(path).digest("hex");
  return {
    run(args) {
      const enc = (value: string) => new TextEncoder().encode(value);
      if (args[0] === "rev-parse") {
        return enc(`${String(args.at(-1)).startsWith("origin/main") ? BASE : HEAD}\n`);
      }
      if (args[0] === "merge-base") return enc(`${MB}\n`);
      if (args[0] === "diff") return enc(changed.map((path) => `M\0${path}\0`).join(""));
      if (args[0] === "ls-tree") {
        const found = args.slice(args.indexOf("--") + 1).filter((path) => path in files);
        return enc(found.map((path) => `100644 blob ${oidOf(path)}\t${path}\0`).join(""));
      }
      if (args[0] === "cat-file") {
        const oid = String(args.at(-1));
        return enc(files[Object.keys(files).find((path) => oidOf(path) === oid) ?? ""] ?? "");
      }
      throw new Error(`unexpected git ${args.join(" ")}`);
    },
  };
}

describe("request の生成 (CANDIDATE-U-HPG-011〜013)", () => {
  const files = {
    [DEFAULT.policyPath]: POLICY_TEXT,
    "docs/design/harness/L6-function-design/harness-policy-guard.md": SPEC_2474,
    "docs/design/ordinary.md": SPEC_2474,
    "src/a.ts": "export {};",
  };

  it("CANDIDATE-U-HPG-011/012/013: 対象の PR の節に digest・変更本文・判定の指示・字下げした書式例が入る", () => {
    const prepared = prepareReviewPolicy({
      git: fakeGit(files, [
        "docs/design/harness/L6-function-design/harness-policy-guard.md",
        "src/a.ts",
      ]),
      pr: 7,
      head: HEAD,
    });
    expect(prepared.kind).toBe("section");
    if (prepared.kind !== "section") return;
    const { section } = prepared.context;
    expect(section).toContain(policyDigest(POLICY_TEXT));
    expect(section).toContain(SPEC_2474);
    expect(section).not.toContain("export {};");
    expect(section).toContain("最初に");
    expect(section).toContain("早期終了");
    expect(section).toMatch(/^ {4}POLICY: VIOLATION HP-001$/mu);
    // 書式例は字下げされ、echo されても判定の候補にならない。
    expect(extract(section)).toEqual({ ok: false, reasons: ["policy_judgement_absent"] });
    expect(prepared.context.policyIds).toEqual(["HP-001", "HP-002", "HP-008"]);
  });

  it("CANDIDATE-U-HPG-011〜013 変異: digest・本文・指示を落とす実装は検出される", () => {
    const section = buildPolicyReviewSection(DEFAULT, POLICY_TEXT, [
      { path: "docs/design/harness/L6-function-design/harness-policy-guard.md", text: SPEC_2474 },
    ]);
    const mutants = [
      buildPolicyReviewSection(DEFAULT, "", [
        { path: "docs/design/harness/L6-function-design/harness-policy-guard.md", text: SPEC_2474 },
      ]),
      buildPolicyReviewSection(DEFAULT, POLICY_TEXT, [
        { path: "docs/design/harness/L6-function-design/harness-policy-guard.md", text: "" },
      ]),
    ];
    expect(mutants[0]).not.toContain(policyDigest(POLICY_TEXT));
    expect(mutants[1]).not.toContain(SPEC_2474);
    expect(section.replace("早期終了", "")).not.toContain("早期終了");
  });

  it("CANDIDATE-U-HPG-013: 対象外の PR の request には節が入らない", () => {
    const prepared = prepareReviewPolicy({ git: fakeGit(files, ["src/a.ts"]), pr: 7, head: HEAD });
    expect(prepared).toEqual({ kind: "not_targeted" });
  });

  it("通常の設計文書は対象外、guard自身のL6文書は対象", () => {
    expect(
      prepareReviewPolicy({
        git: fakeGit(files, ["docs/design/ordinary.md"]),
        pr: 7,
        head: HEAD,
      }).kind,
    ).toBe("not_targeted");
    expect(
      prepareReviewPolicy({
        git: fakeGit(files, ["docs/design/harness/L6-function-design/harness-policy-guard.md"]),
        pr: 7,
        head: HEAD,
      }).kind,
    ).toBe("section");
  });

  it("git が失敗したら節を足せない (unavailable)。gate が judgement 欠落で止める", () => {
    const git: GitCommandPort = {
      run() {
        throw new Error("no git");
      },
    };
    expect(prepareReviewPolicy({ git, pr: 7, head: HEAD }).kind).toBe("unavailable");
  });
});

describe("判定の抽出 (CANDIDATE-U-HPG-014)", () => {
  it("行が無い → absent (PASS と読まない)", () => {
    expect(reasonOf("VERDICT: PASS")).toBe("policy_judgement_absent");
  });
  it("PASS と VIOLATION の両方 → ambiguous", () => {
    expect(reasonOf("POLICY: PASS\nPOLICY: VIOLATION HP-001")).toBe("policy_judgement_ambiguous");
  });
  it("id の無い VIOLATION・存在しない id → unknown", () => {
    expect(reasonOf("POLICY: VIOLATION")).toBe("policy_judgement_unknown");
    expect(reasonOf("POLICY: VIOLATION HP-009")).toBe("policy_judgement_unknown");
    expect(reasonOf("POLICY: MAYBE")).toBe("policy_judgement_unknown");
  });
  it("字下げされた模範行は候補にならない", () => {
    expect(reasonOf("    POLICY: PASS")).toBe("policy_judgement_absent");
  });
  it("VIOLATION と VERDICT: PASS の組み合わせ → ambiguous", () => {
    expect(reasonOf("POLICY: VIOLATION HP-001\nVERDICT: PASS")).toBe("policy_judgement_ambiguous");
  });
  it("正常な VIOLATION は id と引用を返す。PASS は VERDICT: FLAG と両立する", () => {
    const violation = extract("POLICY: VIOLATION HP-001, HP-002\nPOLICY-TEXT: 引用\nVERDICT: FLAG");
    expect(violation).toEqual({
      ok: true,
      value: { judgement: "VIOLATION", hpIds: ["HP-001", "HP-002"], quotes: ["引用"] },
    });
    expect(extract("POLICY: PASS\nVERDICT: FLAG").ok).toBe(true);
  });
});

describe("merge gate (CANDIDATE-U-HPG-018〜023)", () => {
  const passRecord = {
    exactHead: HEAD,
    verdictText: "POLICY: PASS\nVERDICT: PASS",
    independent: true,
  };
  const gate = (overrides: Partial<PolicyGateInput> = {}) =>
    evaluatePolicyGate({
      config: DEFAULT,
      policyIds: IDS,
      headSha: HEAD,
      targeted: true,
      statuses: [{ sha: HEAD, context: "harness-policy", state: "success" }],
      custody: [passRecord],
      ...overrides,
    });

  it("CANDIDATE-U-HPG-018: status が無い → policy_status_missing", () => {
    expect(gate({ statuses: [] }).reasons).toContain("policy_status_missing");
    expect(gate({ statuses: [] }).ok).toBe(false);
  });
  it("pending / error / failure は拒否する", () => {
    for (const state of ["pending", "error", "failure"])
      expect(gate({ statuses: [{ sha: HEAD, context: "harness-policy", state }] }).ok).toBe(false);
  });
  it("CANDIDATE-U-HPG-019: 古い head の success だけ → policy_status_stale", () => {
    const decision = gate({
      statuses: [{ sha: OTHER, context: "harness-policy", state: "success" }],
    });
    expect(decision.reasons).toContain("policy_status_stale");
    expect(decision.ok).toBe(false);
  });
  it("CANDIDATE-U-HPG-020: forge された success (custody 無し・別 head) → policy_status_unbacked", () => {
    expect(gate({ custody: [] }).reasons).toEqual(["policy_status_unbacked"]);
    expect(gate({ custody: [{ ...passRecord, exactHead: OTHER }] }).reasons).toEqual([
      "policy_status_unbacked",
    ]);
  });
  it("CANDIDATE-U-HPG-021: custody に POLICY の判定が無い → policy_judgement_missing", () => {
    expect(gate({ custody: [{ exactHead: HEAD, verdictText: "VERDICT: PASS" }] }).reasons).toEqual([
      "policy_judgement_missing",
    ]);
  });
  it("CANDIDATE-U-HPG-022: status が success でも POLICY: VIOLATION があれば policy_violation", () => {
    const decision = gate({
      custody: [
        passRecord,
        { exactHead: HEAD, verdictText: "POLICY: VIOLATION HP-001\nVERDICT: FLAG" },
      ],
    });
    expect(decision).toEqual({ ok: false, reasons: ["policy_violation"] });
    // 判定が壊れた (id 不明) VIOLATION 行も通さない。
    expect(
      gate({ custody: [{ exactHead: HEAD, verdictText: "POLICY: VIOLATION" }] }).reasons,
    ).toEqual(["policy_violation"]);
  });
  it("CANDIDATE-U-HPG-023: 対象外は何も要求せず通る。対象で status と PASS が揃えば通る", () => {
    expect(gate({ targeted: false, statuses: [], custody: [] })).toEqual({ ok: true, reasons: [] });
    expect(gate()).toEqual({ ok: true, reasons: [] });
  });

  it("evaluateMergeGate は policy の拒否理由を既存の列へ足す (L6 §7)", () => {
    const decision = evaluateMergeGate({
      pr: 7,
      requests: [],
      receipts: [],
      facts: {
        pr: 7,
        headSha: HEAD,
        evaluatedHeadSha: HEAD,
        state: "OPEN",
        checksGreen: true,
        isDraft: false,
        mergeable: "MERGEABLE",
      },
      now: "2026-12-14T00:00:00.000Z",
      policy: { ok: false, reasons: ["policy_status_unbacked"] },
    });
    expect(decision.ok).toBe(false);
    expect(decision.reasons).toContain("policy_status_unbacked");
  });

  it("evaluatePolicyGateForPr: 対象外の変更 path だけなら custody も読まずに通る", () => {
    const decision = evaluatePolicyGateForPr({
      repoRoot: join(tmpdir(), "ut-hpg-b-no-such-root"),
      pr: 7,
      headSha: HEAD,
      facts: { changedPaths: ["src/a.ts", "docs/test-design/x.md"], statuses: [] },
      readPolicyText: () => {
        throw new Error("must not read");
      },
    });
    expect(decision).toEqual({ ok: true, reasons: [] });
  });
});

describe("不変条件 (CANDIDATE-U-HPG-025 / 026)", () => {
  const read = (path: string) => readFileSync(path, "utf8");
  const files = [
    "src/github/policy-guard-review.ts",
    "src/cli/review-policy.ts",
    "src/feedback/policy-gate-facts.ts",
  ];

  it("CANDIDATE-U-HPG-025: 新しい request / verdict の種類・reviewer 呼び出しを作らない", () => {
    for (const file of files) {
      const text = read(file);
      expect(text, file).not.toMatch(/issueReviewRequest|beginReviewAttempt|recordReviewAttempt/u);
      expect(text, file).not.toMatch(/spawnSync|execFile\("(?:claude|codex)"/u);
    }
    expect(read("src/github/policy-guard-review.ts")).not.toContain("harness-policy.md");
  });

  it("CANDIDATE-U-HPG-026: gate の入力型に承認・ack・label・専用アカウント・PR 本文の分岐が無い", () => {
    const source = read("src/github/policy-guard-review.ts");
    const block = /export interface PolicyGateInput \{[\s\S]*?\n\}/u.exec(source)?.[0] ?? "";
    expect(block).not.toBe("");
    expect(block).not.toMatch(/approv|ack|label|account|body|comment/iu);
  });

  it("control の PR が機械の record (custody・status) だけで gate を通る", () => {
    const files = {
      [DEFAULT.policyPath]: POLICY_TEXT,
      "docs/governance/control.md": CONTROL,
    };
    const prepared = prepareReviewPolicy({
      git: fakeGit(files, ["docs/governance/control.md"]),
      pr: 7,
      head: HEAD,
    });
    expect(prepared.kind).toBe("section");
    const decision = evaluatePolicyGate({
      config: DEFAULT,
      policyIds: IDS,
      headSha: HEAD,
      targeted: true,
      statuses: [{ sha: HEAD, context: "harness-policy", state: "success" }],
      custody: [{ exactHead: HEAD, verdictText: "POLICY: PASS\nVERDICT: PASS", independent: true }],
    });
    expect(decision.ok).toBe(true);
  });
});
