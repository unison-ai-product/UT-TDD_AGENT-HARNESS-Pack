import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { prepareReviewPolicy } from "../src/cli/review-policy.ts";
import type { GitCommandPort } from "../src/github/git-diff.ts";
import { runPolicyStageACommand } from "../src/github/policy-guard-cli.ts";
import { DECISION_LEDGER_PATH, sha256Hex } from "../src/github/policy-guard-provenance.ts";
import {
  evaluatePolicyGate,
  extractPolicyJudgement,
  policyStatusUpdate,
} from "../src/github/policy-guard-review.ts";

/**
 * 段 A が採用した台帳の行と、変更する対象の対応を段 B で確かめる配線 (#2868、L6 §12)。
 * oracle: CANDIDATE-U-HPG-053 (行と確認の指示が request に入る)、CANDIDATE-U-HPG-054 (再編一般の決定だけの行)。
 * reviewer が対応の無さを見抜くこと (意味) は live の CANDIDATE-ST-HPG-003 で見る。network・LLM・実 git を使わない。
 */
const OLD_POLICY = "docs/governance/harness-policy.md";
const NEW_POLICY = "dev/docs/governance/harness-policy.md";
const ENTRY = "CLAUDE.md";
const BASE = "1".repeat(40);
const MB = "2".repeat(40);
const HEAD = "4".repeat(40);
const PR = 2900;
const BASE_TEXT = "# policy\n### HP-001 a\n### HP-008 b\n";
const HEAD_TEXT = `${BASE_TEXT}参照: dev/docs\n`;
const GENERAL_QUOTE = "自己導入したら、すぐに再編する (fixture の発話)";
const CONTEXT_TEXT = "再編の順序をどうするか (fixture の直前の発言)";

const generalRow = {
  decision_id: "V4D-901",
  status: "active",
  verified: true,
  source: {
    kind: "po_chat",
    quotes: [{ uuid: "fixture-uuid", text: GENERAL_QUOTE }],
    context: { text: CONTEXT_TEXT },
  },
  summary_ja: "再編の実施と順序",
  policy_changes: [OLD_POLICY, NEW_POLICY, ENTRY].map((path) => ({
    path,
    pr: PR,
    target_digest: sha256Hex(HEAD_TEXT),
  })),
};

const blobs: Record<string, string> = {
  [`${MB}:${DECISION_LEDGER_PATH}`]: JSON.stringify([generalRow]),
  [`${MB}:${OLD_POLICY}`]: BASE_TEXT,
  [`${MB}:${ENTRY}`]: "docs\n",
  [`${HEAD}:${NEW_POLICY}`]: HEAD_TEXT,
  [`${HEAD}:${ENTRY}`]: "dev/docs\n",
};

/** 実 git と同じく、一覧は 40 桁の object id を返し、本文は object id と `<commit>:<path>` のどちらでも引ける。 */
const oidOf = (spec: string): string => createHash("sha1").update(spec).digest("hex");
const objects = new Map(
  Object.entries(blobs).flatMap(([spec, text]): [string, string][] => [
    [spec, text],
    [oidOf(spec), text],
  ]),
);

const git = (diff: string): GitCommandPort => {
  const enc = (value: string) => new TextEncoder().encode(value);
  return {
    run(args) {
      const last = String(args.at(-1));
      if (args[0] === "rev-parse")
        return enc(`${last.replace(/\^\{commit\}$/u, "").replace("origin/main", BASE)}\n`);
      if (args[0] === "merge-base") return enc(`${MB}\n`);
      if (args[0] === "diff") return enc(diff);
      if (args[0] === "ls-tree") {
        const commit = String(args[3]);
        const found = args.slice(args.indexOf("--") + 1).filter((p) => `${commit}:${p}` in blobs);
        return enc(found.map((p) => `100644 blob ${oidOf(`${commit}:${p}`)}\t${p}\0`).join(""));
      }
      const text = args[0] === "cat-file" ? objects.get(last) : undefined;
      if (text !== undefined) return enc(text);
      throw new Error(`unexpected git ${args.join(" ")}`);
    },
  };
};
const MOVE_DIFF = `R090\0${OLD_POLICY}\0${NEW_POLICY}\0M\0${ENTRY}\0`;

function section(diff: string, idPrefix = "HP"): string {
  const prepared = prepareReviewPolicy({
    git: git(diff),
    pr: PR,
    head: HEAD,
    config: { policyPath: OLD_POLICY, idPrefix },
  });
  if (prepared.kind !== "section") throw new Error(JSON.stringify(prepared));
  return prepared.context.section;
}

const CONFIRM = "行の原文と、変更する対象の対応を確かめること";

describe("request に行と、対応を確かめる指示が入る (CANDIDATE-U-HPG-053)", () => {
  it("採用した行の source (quotes と context) と、確かめられないときの判定の指示が入る", () => {
    const text = section(MOVE_DIFF);
    for (const part of ["V4D-901", GENERAL_QUOTE, CONTEXT_TEXT, CONFIRM])
      expect(text).toContain(part);
    expect(text).toContain("確かめられなければ `POLICY: VIOLATION HP-008` と書くこと");
    expect(text).toContain("summary_ja は要約であり、原文に数えない");
  });

  it("指示の行は判定として抽出されず、id の接頭辞は設定に従う", () => {
    expect(
      extractPolicyJudgement(section(MOVE_DIFF), { policyPath: OLD_POLICY, idPrefix: "HP" }, [
        "HP-008",
      ]),
    ).toEqual({ ok: false, reasons: ["policy_judgement_absent"] });
    expect(section(MOVE_DIFF, "PP")).toContain("`POLICY: VIOLATION PP-008`");
  });

  it("ポリシー文書を変えない PR には入らない", () => {
    expect(section(`M\0${ENTRY}\0`)).not.toContain(CONFIRM);
  });
});

describe("再編一般の決定だけの行は、段 A を通っても success にならない (CANDIDATE-U-HPG-054)", () => {
  const config = { policyPath: OLD_POLICY, idPrefix: "HP" };
  const policyIds = ["HP-001", "HP-008"];
  const merge = (verdictText: string | null) => {
    const state =
      verdictText === null
        ? "pending"
        : policyStatusUpdate(extractPolicyJudgement(verdictText, config, policyIds), verdictText)
            .state;
    const gate = evaluatePolicyGate({
      config,
      policyIds,
      headSha: HEAD,
      targeted: true,
      statuses: [{ sha: HEAD, context: "harness-policy", state }],
      custody: verdictText === null ? [] : [{ exactHead: HEAD, independent: true, verdictText }],
    });
    return { state, ok: gate.ok };
  };

  it("段 A の機械の照合はすべて通る (一覧・PR 番号・digest が正しい)", async () => {
    const lines: string[] = [];
    const code = await runPolicyStageACommand(
      ["--base", BASE, "--head", HEAD, "--pr", String(PR), "--pr-head-sha", HEAD],
      { git: git(MOVE_DIFF), write: (line) => lines.push(line), status: null },
    );
    expect(code, lines.join("\n")).toBe(0);
  });

  it.each([
    [
      "VIOLATION HP-008",
      "POLICY: VIOLATION HP-008\nPOLICY-TEXT: 原文に対象が無い\nVERDICT: FLAG\n",
    ],
    ["判定の行が無い", "VERDICT: PASS\n"],
    ["review がまだ無い", null],
  ])("段 B が %s → status は success にならず、merge は拒否", (_name, verdict) => {
    const result = merge(verdict);
    expect(result.state).not.toBe("success");
    expect(result.ok).toBe(false);
  });

  it("対照: 段 B の POLICY: PASS があれば通る", () => {
    expect(merge("POLICY: PASS\nVERDICT: PASS\n")).toEqual({ state: "success", ok: true });
  });
});
