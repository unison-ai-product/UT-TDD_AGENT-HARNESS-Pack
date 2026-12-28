import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { reviewAdmissionDenial } from "../src/cli/review-admission.ts";
import { buildBlindReviewPacket } from "../src/feedback/blind-review-packet.ts";
import { reviewerAdmissionDenial } from "../src/feedback/review-admission-check.ts";
import { projectReviewVerdict } from "../src/feedback/review-attestation.ts";
import {
  applyAttackDemotion,
  extractAttackTrials,
  extractRoleVerdict,
  extractVerdict,
  reviewOutputContract,
  reviewOutputContractExample,
  type VerdictExtraction,
} from "../src/feedback/review-verdict-contract.ts";
import {
  type ReviewReceiptSource,
  validCrossReviewSource,
} from "../src/kernel/github-closure-receipt.ts";
import { MODEL_IDS } from "../src/team/model-policy.ts";
import { reviewerTierAtLeastAuthor } from "../src/team/reviewer-tier.ts";
import { okAttestation } from "./support/review-attestation-namespaces.ts";
import { headSnapshotRoot } from "./support/workspace-roots.ts";

// 契約: dev/docs/design/harness/L6-function-design/blind-review-packet.md (Issue #2480)
// oracle: dev/docs/test-design/harness/L7-unit/L7-blind-review-packet-test-design.md

const HEAD = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
const pass = (): VerdictExtraction => ({ verdict: "PASS", blockingFindings: [] });

function attestRequest() {
  return {
    memoryId: "memory-blpkt",
    pr: 2480,
    exactHead: HEAD,
    reviewRevision: "review-blpkt-1",
    authorFamily: "claude" as const,
    requestedAt: "2026-12-17T01:00:00.000Z",
  };
}

function attestAs(role: string) {
  return {
    provider: "codex" as const,
    model: MODEL_IDS.codex.frontier,
    pr: 2480,
    head: HEAD,
    reviewRevision: "review-blpkt-1",
    startedAt: "2026-12-17T01:00:00.000Z",
    completedAt: "2026-12-17T01:05:00.000Z",
    ...okAttestation(0, role),
  };
}

function receiptSource(verdict: string, attackTrials: number): ReviewReceiptSource {
  return {
    planId: "plan",
    planRevision: "r1",
    headSha: HEAD,
    reviewKind: "cross_agent",
    verdict,
    reviewedAt: "2026-12-10T01:00:00.000Z",
    testsGreenAt: "2026-12-10T00:00:00.000Z",
    workerModel: MODEL_IDS.codex.frontier,
    reviewerModel: MODEL_IDS.claude.opus,
    source: "receipt",
    lane: "claim-blind",
    attackTrials,
    citations: ["c"],
  };
}

describe("blind review packet (CANDIDATE-U-BLPKT)", () => {
  it("CANDIDATE-U-BLPKT-001: 自由欄の鍵を持つ入力と鍵が足りない入力を拒否し、値を reason に出さない", () => {
    const extra = buildBlindReviewPacket({
      diff: "d",
      oracle: "o",
      exactHead: HEAD,
      claim: "secret-claim-text",
    });
    expect(extra.ok).toBe(false);
    if (!extra.ok) {
      expect(extra.reasons[0]).toBe("blind_packet_free_field");
      expect(extra.reasons).toContain("unexpected_key:claim");
      expect(extra.reasons.join(" ")).not.toContain("secret-claim-text");
    }
    const missing = buildBlindReviewPacket({ diff: "d", oracle: "o" });
    expect(missing).toEqual({
      ok: false,
      reasons: ["blind_packet_free_field", "missing_key:exactHead"],
    });
  });

  it("CANDIDATE-U-BLPKT-002: 本文は 3 項目を含み、空入力と不正な head を拒否し、行頭に ATTACK: / VERDICT: を持たない", () => {
    const built = buildBlindReviewPacket({
      diff: "DIFF-BODY",
      oracle: "ORACLE-BODY",
      exactHead: HEAD,
    });
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.value).toContain("DIFF-BODY");
      expect(built.value).toContain("ORACLE-BODY");
      expect(built.value).toContain(HEAD);
      expect(built.value).not.toMatch(/^(ATTACK|VERDICT):/m);
    }
    expect(buildBlindReviewPacket({ diff: "  ", oracle: "o", exactHead: HEAD })).toEqual({
      ok: false,
      reasons: ["blind_packet_input_empty"],
    });
    expect(buildBlindReviewPacket({ diff: "d", oracle: "o", exactHead: "zzzz" })).toEqual({
      ok: false,
      reasons: ["blind_packet_head_invalid"],
    });
  });

  it("CANDIDATE-U-BLPKT-003: 行頭 ATTACK: の非空行だけを数える", () => {
    const log = "ATTACK: a\nATTACK:\n    ATTACK: b\nATTACK: c\nVERDICT: PASS\n";
    expect(extractAttackTrials(log)).toBe(2);
  });

  it("CANDIDATE-U-BLPKT-004: 反証 0 件の PASS を PASS-WEAK に降格し、入力を変えない", () => {
    const input = pass();
    expect(applyAttackDemotion(input, 0)).toEqual({ verdict: "PASS-WEAK", blockingFindings: [] });
    expect(input.verdict).toBe("PASS");
  });

  it("CANDIDATE-U-BLPKT-005: 反証ありの PASS、PASS-WEAK、FLAG は降格で変わらない", () => {
    expect(applyAttackDemotion(pass(), 1).verdict).toBe("PASS");
    expect(applyAttackDemotion({ verdict: "PASS-WEAK", blockingFindings: [] }, 0).verdict).toBe(
      "PASS-WEAK",
    );
    expect(applyAttackDemotion({ verdict: "FLAG", blockingFindings: ["f"] }, 0).verdict).toBe(
      "FLAG",
    );
  });

  it("CANDIDATE-U-BLPKT-006: tier は author 以上だけを通し、未知の model は通さない", () => {
    const { fable, opus } = MODEL_IDS.claude;
    const { frontier, luna } = MODEL_IDS.codex;
    expect(reviewerTierAtLeastAuthor(fable, fable)).toBe(true);
    expect(reviewerTierAtLeastAuthor(fable, opus)).toBe(false);
    expect(reviewerTierAtLeastAuthor(luna, frontier)).toBe(true);
    expect(reviewerTierAtLeastAuthor(frontier, luna)).toBe(false);
    expect(reviewerTierAtLeastAuthor(opus, "unknown-model")).toBe(false);
    // 継承キーは rank ではない (author 側・reviewer 側の両方)
    expect(reviewerTierAtLeastAuthor("toString", "toString")).toBe(false);
    expect(reviewerTierAtLeastAuthor("__proto__", "__proto__")).toBe(false);
    expect(reviewerTierAtLeastAuthor("toString", opus)).toBe(false);
    expect(reviewerTierAtLeastAuthor(opus, "constructor")).toBe(false);
  });

  it("CANDIDATE-U-BLPKT-007: authorModel 指定で下位 reviewer を拒否し、未指定は従来どおり", () => {
    const base = {
      authorFamily: "codex" as const,
      provider: "claude" as const,
      model: MODEL_IDS.claude.opus,
    };
    expect(reviewerAdmissionDenial({ ...base, authorModel: MODEL_IDS.codex.frontier })).toBe(
      "reviewer_tier_below_author",
    );
    expect(reviewerAdmissionDenial({ ...base, authorModel: MODEL_IDS.codex.luna })).toBeUndefined();
    expect(reviewerAdmissionDenial(base)).toBeUndefined();
  });

  it("CANDIDATE-U-BLPKT-007: blind-review の入口は authorModel の不在と未知の authorModel を拒否する", () => {
    const entry = {
      revision: "rv1-x",
      extraArgs: [],
      authorFamily: "codex" as const,
      provider: "claude" as const,
      model: MODEL_IDS.claude.opus,
      lane: "blind-review",
    };
    expect(
      reviewAdmissionDenial({
        ...entry,
        model: MODEL_IDS.claude.sonnet,
        authorModel: MODEL_IDS.codex.frontier,
      }),
    ).toBe("reviewer_model_below_floor");
    expect(
      reviewAdmissionDenial({
        ...entry,
        model: MODEL_IDS.claude.fable,
        authorModel: MODEL_IDS.codex.frontier,
      }),
    ).toBeUndefined();
    expect(reviewAdmissionDenial(entry)).toContain("review_author_model_required");
    // 未知・継承キーは tier の比較へ進まず、author model の検査 (live-review-author-model.md) が先に拒否する
    expect(reviewAdmissionDenial({ ...entry, authorModel: "toString" })).toBe(
      "review_author_model_unknown",
    );
    expect(reviewAdmissionDenial({ ...entry, authorModel: MODEL_IDS.codex.frontier })).toBe(
      "reviewer_tier_below_author",
    );
    expect(reviewAdmissionDenial({ ...entry, authorModel: MODEL_IDS.codex.luna })).toBeUndefined();
  });

  it("CANDIDATE-U-BLPKT-008: 降格した PASS-WEAK の attackTrials は closure の検査を通らず、反証ありの PASS は通る", () => {
    const demoted = applyAttackDemotion(pass(), extractAttackTrials("VERDICT: PASS\n"));
    expect(demoted.verdict).toBe("PASS-WEAK");
    expect(validCrossReviewSource(receiptSource(demoted.verdict, 0))).toBe(false);
    const log = "ATTACK: 境界を試した\nVERDICT: PASS\n";
    const attacked = applyAttackDemotion(pass(), extractAttackTrials(log));
    expect(attacked.verdict).toBe("PASS");
    expect(validCrossReviewSource(receiptSource(attacked.verdict, extractAttackTrials(log)))).toBe(
      true,
    );
  });

  it("CANDIDATE-U-BLPKT-009: ATTACK: 行があっても既存の拒否 reason は変わらない", () => {
    expect(extractVerdict("VERDICT: FLAG\nATTACK: x\n")).toEqual({
      ok: false,
      reasons: ["flag_without_findings"],
    });
    expect(extractVerdict("VERDICT: PASS\nFINDING[correctness]: f\nATTACK: x\n")).toEqual({
      ok: false,
      reasons: ["findings_on_pass"],
    });
  });
});

describe("実 verdict の経路での降格 (projectReviewVerdict)", () => {
  function project(role: string, body: string) {
    const root = mkdtempSync(join(tmpdir(), "ut-tdd-blpkt-demote-"));
    const verdictFile = join(root, "reviewer.verdict");
    try {
      writeFileSync(verdictFile, body, "utf8");
      return projectReviewVerdict({
        repoRoot: root,
        request: attestRequest(),
        attestation: attestAs(role),
        verdictFile,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  it("CANDIDATE-U-BLPKT-016: blind role の反証 0 件の PASS は PASS-WEAK、反証 1 件以上は PASS で、receipt の鍵は変わらない", () => {
    const weak = project("blind-reviewer", "VERDICT: PASS\n");
    const strong = project("blind-reviewer", "ATTACK: 境界を試した\nVERDICT: PASS\n");
    expect(weak).toMatchObject({ ok: true, receipt: { verdict: "PASS-WEAK" } });
    expect(strong).toMatchObject({ ok: true, receipt: { verdict: "PASS" } });
    if (!weak.ok || !strong.ok) throw new Error("expected projection to succeed");
    expect(Object.keys(weak.receipt).sort()).toEqual(Object.keys(strong.receipt).sort());
    expect(Object.hasOwn(weak.receipt, "attackTrials")).toBe(false);
  });

  it("CANDIDATE-U-BLPKT-017: blind 以外の role では降格せず、blind でも FLAG は不変", () => {
    expect(project("reviewer", "VERDICT: PASS\n")).toMatchObject({
      ok: true,
      receipt: { verdict: "PASS" },
    });
    expect(project("blind-reviewer", "VERDICT: FLAG\nFINDING[correctness]: 欠陥\n")).toMatchObject({
      ok: true,
      receipt: { verdict: "FLAG" },
    });
  });
  it("CANDIDATE-U-BLPKT-018: blind role の出力契約だけが ATTACK 行を求め、他の role の契約は byte 単位で不変", () => {
    const blind = reviewOutputContract("/tmp/verdict.txt", undefined, "blind-reviewer");
    const other = reviewOutputContract("/tmp/verdict.txt", undefined, "reviewer");
    expect(blind).toContain("行頭に `ATTACK:`");
    expect(blind).toContain("反証を試みなかった場合、PASS は PASS-WEAK");
    expect(blind).toContain("    ATTACK: ");
    // 比較先は変更前の契約を固定した fixture。変更後の同じ関数の出力とは比べない。
    const fixture = readFileSync(
      join(headSnapshotRoot(), "dev/tests/fixtures/review-output-contract-non-blind.txt"),
      "utf8",
    );
    expect(Buffer.from(`${other}\n`).equals(Buffer.from(fixture))).toBe(true);
    expect(
      Buffer.from(`${reviewOutputContract("/tmp/verdict.txt")}\n`).equals(Buffer.from(fixture)),
    ).toBe(true);
    expect(other).not.toContain("ATTACK");
  });

  it("CANDIDATE-U-BLPKT-019: 契約を echo しただけの verdict file は反証 0 件で、PASS は PASS-WEAK になる", () => {
    const contract = reviewOutputContract("/tmp/verdict.txt", undefined, "blind-reviewer");
    expect(extractAttackTrials(contract)).toBe(0);
    expect(project("blind-reviewer", `${contract}\nVERDICT: PASS\n`)).toMatchObject({
      ok: true,
      receipt: { verdict: "PASS-WEAK" },
    });
  });

  it("CANDIDATE-U-BLPKT-020: 契約の例を dedent した ATTACK 行は blind の抽出で数えられ、PASS は PASS のまま", () => {
    const example = reviewOutputContractExample("blind-reviewer");
    const attacks = example.split("\n").filter((line) => line.startsWith("ATTACK:"));
    expect(attacks).toHaveLength(1);
    expect(extractRoleVerdict(example, "blind-reviewer")).toEqual({
      ok: true,
      value: { verdict: "FLAG", blockingFindings: ["blocking finding summary"] },
    });
    expect(extractRoleVerdict(`${attacks.join("\n")}\nVERDICT: PASS\n`, "blind-reviewer")).toEqual({
      ok: true,
      value: { verdict: "PASS", blockingFindings: [] },
    });
  });
});
