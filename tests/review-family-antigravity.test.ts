import { afterEach, describe, expect, it, vi } from "vitest";
import { deriveEvidenceTier } from "../src/feedback/merge-evidence-tier.ts";
import { reviewerAdmissionDenial } from "../src/feedback/review-admission-check.ts";
import {
  canonicalReviewRevision,
  reviewIdentityObject,
} from "../src/feedback/review-identity.ts";
import { loadReviewInputs, runPrMerge } from "../src/feedback/review-merge-gate.ts";
import { readReviewCustodyAudit } from "../src/feedback/review-verdict-custody.ts";
import { resolveReviewerSession } from "../src/runtime/reviewer-session.ts";
import {
  isIndependentReviewer,
  isReviewAuthorship,
  parseReviewAuthorship,
  type ReviewFamily,
  reviewerCandidates,
  sameReviewAuthorship,
} from "../src/shared/review-family.ts";
import { authorModelDenial } from "../src/team/author-model.ts";
import {
  ANTIGRAVITY_ID,
  cleanupGuiReviewRoots,
  dispatch,
  expectUntouched,
  gate,
  HEAD,
  home,
  issue,
  openSession,
  PASS,
  PR,
  prepareGuiReviewRoot,
  submit,
  writeAntigravitySession,
} from "./support/gui-review-fixture.ts";
import { ensureTrackedProjectIdentity } from "./support/project-identity-fixture.ts";
import { facts, ports as mergePorts } from "./support/review-merge-gate-fixture.ts";

// Issue #2274

const NEON = "gemini-4-neon-high";

afterEach(cleanupGuiReviewRoots);

/** Antigravity の会話の記録がある home と、委譲の記録が無い repo。 */
function fixture(models: readonly (string | undefined)[] = [NEON]): string {
  const root = prepareGuiReviewRoot((dir) =>
    ensureTrackedProjectIdentity(dir, "fixture/ag-family"),
  );
  writeAntigravitySession(models);
  openSession("antigravity");
  return root;
}

describe("review family と Antigravity の GUI lane (Issue #2274)", () => {
  it("CANDIDATE-U-AGFAM-001: 審査者は著者のどの family とも違う", () => {
    const allowed = (author: string) =>
      reviewerCandidates(parseReviewAuthorship(author) ?? {}).join(",");
    expect(allowed("codex")).toBe("claude,gemini");
    expect(allowed("claude")).toBe("codex,gemini");
    expect(allowed("gemini")).toBe("claude,codex");
    expect(allowed("claude,codex")).toBe("gemini");
    expect(allowed("gemini,codex")).toBe("claude");
    expect(allowed("codex,claude,gemini")).toBe("");
    expect(isIndependentReviewer({ authorFamily: "claude" }, "mistral")).toBe(false);
    expect(isIndependentReviewer({ authorFamily: "mistral" }, "claude")).toBe(false);
  });

  it("CANDIDATE-U-AGFAM-002: 著者の宣言は正規形だけを受け、推測しない", () => {
    expect(parseReviewAuthorship("claude")).toEqual({ authorFamily: "claude" });
    expect(parseReviewAuthorship("claude,gemini,codex")).toEqual({
      authorFamily: "claude",
      coAuthorFamilies: ["codex", "gemini"],
    });
    for (const text of ["", "claude,", "claude,claude", "claude, codex", "antigravity"])
      expect(parseReviewAuthorship(text), text).toBeNull();
    for (const coAuthorFamilies of [[], ["claude"], ["gemini", "codex"], ["mistral"], "codex"])
      expect(isReviewAuthorship({ authorFamily: "claude", coAuthorFamilies })).toBe(false);
  });

  it("CANDIDATE-U-AGFAM-003: 共著の無い依頼の identity は変わらず、共著は identity に入る", () => {
    const base = {
      memoryId: "memory:ag",
      pr: 1,
      exactHead: "a".repeat(40),
      reviewRevision: "r1",
      authorFamily: "codex",
    } as const;
    expect(canonicalReviewRevision(base)).toBe(
      "rv1-79ba02e637a6c9d269fbc5976c934c651a3afd9d74505c26c2f960caa48f6661",
    );
    expect(reviewIdentityObject(base).schemaVersion).toBe("review-request/v1");
    expect(reviewIdentityObject({ ...base, authorModel: "sol" }).schemaVersion).toBe(
      "review-request/v2",
    );
    const mixed = { ...base, coAuthorFamilies: ["claude"] as const };
    expect(reviewIdentityObject(mixed)).toMatchObject({
      schemaVersion: "review-request/v3",
      coAuthorFamilies: ["claude"],
    });
    expect(canonicalReviewRevision(mixed)).not.toBe(canonicalReviewRevision(base));
  });

  it.each([
    [[NEON], { provider: "gemini", model: "gemini-4-neon" }],
    [[NEON, "gemini-helium-high"], { provider: "gemini", model: "gemini-helium" }],
    [["claude-opus-5-5-high"], { provider: "claude", model: "claude-opus-5-5" }],
    [["gpt-6.1-sol-high"], { provider: "codex", model: "gpt-6.1-sol" }],
    [["claude-opus-5-5-high", NEON], { provider: "gemini", model: "gemini-4-neon" }],
    [[NEON, "claude-opus-5-5-high"], { provider: "claude", model: "claude-opus-5-5" }],
    [[NEON, "mystery-1"], { reason: "reviewer_session_model_missing" }],
    [[NEON, undefined], { reason: "reviewer_session_model_missing" }],
    [[], { reason: "reviewer_session_model_missing" }],
  ] as const)("CANDIDATE-U-AGFAM-005: 会話の model %j から family を導く", (models, expected) => {
    fixture(models);
    expect(resolveReviewerSession({ env: process.env, homeDir: home() })).toEqual(
      "reason" in expected
        ? { ok: false, ...expected }
        : { ok: true, sessionId: ANTIGRAVITY_ID, ...expected },
    );
  });

  it("CANDIDATE-U-AGFAM-006: 会話を 1 つに決められなければ拒否する", () => {
    fixture();
    const resolve = (env: Record<string, string | undefined>) =>
      resolveReviewerSession({ env, homeDir: home() });
    const id = { ANTIGRAVITY_CONVERSATION_ID: ANTIGRAVITY_ID };
    for (const other of [{ CLAUDECODE: "1" }, { CODEX_THREAD_ID: "x" }])
      expect(resolve({ ...id, ...other })).toEqual({
        ok: false,
        reason: "reviewer_session_ambiguous",
      });
    for (const missing of ["00000000-0000-4000-8000-000000000000", `../brain/${ANTIGRAVITY_ID}`])
      expect(resolve({ ANTIGRAVITY_CONVERSATION_ID: missing })).toEqual({
        ok: false,
        reason: "reviewer_session_record_missing",
      });
  });

  it.each([
    "claude",
    "codex",
  ] as const)("CANDIDATE-U-AGFAM-007: %s 著の PR を Antigravity の会話が 1 回の審査で合流可能にする", async (author) => {
    const root = fixture(["gemini-helium-high"]);
    issue(root, author);
    const result = await submit(root, PASS);
    expect(result.code, result.stderr).toBe(0);
    expect(loadReviewInputs(root).receipts).toMatchObject([
      { reviewerFamily: "gemini", verdict: "PASS" },
    ]);
    expect(readReviewCustodyAudit(root)).toMatchObject([
      { kind: "attempt_completed", provider: "gemini", model: "gemini-helium" },
    ]);
    expect(gate(root)).toMatchObject({
      ok: true,
      authorizedEntry: { authorFamily: author, reviewerFamily: "gemini" },
    });
  });

  it.each([
    ["Claude", "claude", [NEON]],
    ["Codex", "codex", [NEON]],
    ["Antigravity の中の Claude", "claude", ["claude-opus-5-5-high"]],
  ] as const)("CANDIDATE-U-AGFAM-008: Gemini 著の PR を %s のセッションが審査できる", async (lane, reviewer, models) => {
    const root = fixture(models);
    issue(root, "gemini");
    if (!lane.startsWith("Antigravity")) openSession(reviewer);
    const result = await submit(root, PASS);
    expect(result.code, result.stderr).toBe(0);
    expect(gate(root)).toMatchObject({
      ok: true,
      authorizedEntry: { authorFamily: "gemini", reviewerFamily: reviewer },
    });
  });

  it.each([
    ["gemini", [NEON], "same_family_reviewer_denied"],
    ["claude", ["claude-opus-5-5-high"], "same_family_reviewer_denied"],
    ["codex", [undefined], "reviewer_session_model_missing"],
  ] as const)("CANDIDATE-U-AGFAM-009: %s 著を %j の会話は審査に数えない", async (author, models, reason) => {
    const root = fixture(models);
    issue(root, author);
    const result = await submit(root, PASS);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(reason);
    expectUntouched(root);
  });

  it("CANDIDATE-U-AGFAM-010: 共著の PR は、書いていない family だけが審査できる", async () => {
    const root = fixture();
    issue(root, "claude", { coAuthorFamilies: ["codex"] });
    for (const author of ["claude", "codex"] as const) {
      openSession(author);
      expect((await submit(root, PASS)).stderr).toContain("same_family_reviewer_denied");
    }
    expectUntouched(root);
    openSession("antigravity");
    const result = await submit(root, PASS);
    expect(result.code, result.stderr).toBe(0);
    expect(gate(root)).toMatchObject({ ok: true, authorizedEntry: { reviewerFamily: "gemini" } });
  });

  it("CANDIDATE-U-AGFAM-011: 止まった family 宛ての依頼を、作り直さずに Antigravity が引き取る", async () => {
    const root = fixture();
    const dispatched = await dispatch(root, "claude");
    expect(dispatched.stdout).toContain("run in the Codex session");
    expect((await submit(root, PASS)).code).toBe(0);
    expect(gate(root).ok).toBe(true);
  });

  it("CANDIDATE-U-AGFAM-012: 共著の依頼を出し、Antigravity の会話の提出で pr merge まで通る", async () => {
    const root = fixture();
    const dispatched = await dispatch(root, "claude,codex");
    expect(dispatched.code, dispatched.stderr).toBe(0);
    expect((await submit(root, PASS)).code).toBe(0);
    const mergePullRequest = vi.fn();
    const merged = runPrMerge({
      repoRoot: root,
      pr: PR,
      now: () => new Date(Date.now() + 1_000).toISOString(),
      ports: mergePorts({
        getFacts: () => facts({ pr: PR, headSha: HEAD, evaluatedHeadSha: HEAD }),
        merge: mergePullRequest,
      }),
    });
    expect(merged).toMatchObject({ ok: true, decision: "merge", headSha: HEAD });
    expect(mergePullRequest).toHaveBeenCalledTimes(1);
    expect(dispatched.stdout).toMatch(/run in the Antigravity session: ut-tdd review submit /);
    expect((await dispatch(root, "claude,bogus")).stderr).toContain("unknown_author_family");
  });

  it("CANDIDATE-U-AGFAM-013: 入口と tier の family が同じ 3 値を使う", () => {
    const denial = (authorFamily: ReviewFamily, provider: ReviewFamily, model: string) =>
      reviewerAdmissionDenial({ authorFamily, provider, model });
    expect(denial("claude", "gemini", "gemini-4-neon")).toBeUndefined();
    expect(denial("gemini", "claude", "opus")).toBeUndefined();
    expect(denial("gemini", "gemini", "gemini-4-neon")).toBe("same_family_reviewer_denied");
    expect(deriveEvidenceTier({ authorFamily: "claude", reviewerFamily: "gemini" })).toBe(
      "cross_agent",
    );
    const mixed = { authorFamily: "claude", coAuthorFamilies: ["codex"] };
    expect(deriveEvidenceTier({ ...mixed, reviewerFamily: "codex" })).toBe(
      "intra_runtime_subagent",
    );
    expect(deriveEvidenceTier({ ...mixed, reviewerFamily: "gemini" })).toBe("cross_agent");
    expect(sameReviewAuthorship({ authorFamily: "claude" }, mixed)).toBe(false);
    expect(sameReviewAuthorship(mixed, { ...mixed })).toBe(true);
    expect(authorModelDenial("gemini", "gemini-4-neon")).toBeUndefined();
    expect(authorModelDenial("gemini", "opus")).toBe("review_author_model_family_mismatch");
  });
});
