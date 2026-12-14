import { describe, expect, it } from "vitest";
import { reviewAdmissionDenial } from "../src/cli/review-admission.ts";
import { buildBlindReviewPacket } from "../src/feedback/blind-review-packet.ts";
import { reviewerAdmissionDenial } from "../src/feedback/review-admission-check.ts";
import {
  applyAttackDemotion,
  extractAttackTrials,
  extractVerdict,
  type VerdictExtraction,
} from "../src/feedback/review-verdict-contract.ts";
import {
  type ReviewReceiptSource,
  validCrossReviewSource,
} from "../src/kernel/github-closure-receipt.ts";
import { MODEL_IDS } from "../src/team/model-policy.ts";
import { reviewerTierAtLeastAuthor } from "../src/team/reviewer-tier.ts";

// 契約: docs/design/harness/L6-function-design/blind-review-packet.md (Issue #2480)
// oracle: docs/test-design/harness/L7-blind-review-packet-test-design.md

const HEAD = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
const pass = (): VerdictExtraction => ({ verdict: "PASS", blockingFindings: [] });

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
