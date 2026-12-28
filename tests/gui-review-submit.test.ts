import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadReviewInputs } from "../src/feedback/review-merge-gate.ts";
import { readReviewCustodyAudit } from "../src/feedback/review-verdict-custody.ts";
import { resolveReviewerSession } from "../src/runtime/reviewer-session.ts";
import { prepareReviewFixtureRoot } from "./support/delegation-record-fixture.ts";
import {
  CLAUDE_ID,
  CODEX_ID,
  cleanupGuiReviewRoots,
  dispatch,
  expectUntouched,
  FLAG,
  files,
  gate,
  HEAD,
  home,
  issue,
  openSession,
  PASS,
  PR,
  prepareGuiReviewRoot,
  roots,
  runReview,
  submit,
  writeSession,
} from "./support/gui-review-fixture.ts";

// Issue #907

afterEach(cleanupGuiReviewRoots);

const fixture = () =>
  prepareGuiReviewRoot((root) => prepareReviewFixtureRoot(root, "fixture/gui-review"));

describe("GUI review submit (Issue #907)", () => {
  it("CANDIDATE-U-GUIRV-001: Codex 著の PR を Claude のセッションが 1 回の審査で合流可能にする", async () => {
    const root = fixture();
    issue(root, "codex");
    expect(gate(root).ok).toBe(false);
    openSession("claude");
    const result = await submit(root, PASS);
    expect(result.code, result.stderr).toBe(0);
    expect(loadReviewInputs(root).receipts).toMatchObject([
      { pr: PR, head: HEAD, reviewerFamily: "claude", verdict: "PASS" },
    ]);
    expect(gate(root)).toMatchObject({ ok: true, reasons: [] });
    expect(readReviewCustodyAudit(root)).toMatchObject([
      { kind: "attempt_completed", provider: "claude", model: "claude-opus-5-6" },
    ]);
    expect(result.publishReceipt).toHaveBeenCalledTimes(1);
    expect(runReview).not.toHaveBeenCalled();
  });

  it("CANDIDATE-U-GUIRV-002: Claude 著の PR を dispatch から Codex のセッションの提出まで通す", async () => {
    const root = fixture();
    const dispatched = await dispatch(root, "claude");
    expect(dispatched.code, dispatched.stderr).toBe(0);
    expect(dispatched.stdout).not.toContain("published");
    expect(dispatched.stdout).toMatch(
      new RegExp(`review submit --pr ${PR} --head ${HEAD} --request [0-9a-f]{64}\\b`),
    );
    const json = JSON.parse((await dispatch(root, "claude", ["--json"])).stdout);
    expect(json).toMatchObject({ ok: false, reason: "codex_review_wake_unavailable" });
    expect(files(root, "requests")).toHaveLength(1);

    openSession("codex");
    const result = await submit(root, PASS);
    expect(result.code, result.stderr).toBe(0);
    expect(loadReviewInputs(root).receipts).toMatchObject([
      { reviewerFamily: "codex", verdict: "PASS" },
    ]);
    expect(gate(root)).toMatchObject({ ok: true, reasons: [] });
    expect(runReview).not.toHaveBeenCalled();
  });

  it.each([
    "claude",
    "codex",
  ] as const)("CANDIDATE-U-GUIRV-003: %s 著の PR を同じ family のセッションは提出できない", async (family) => {
    const root = fixture();
    issue(root, family);
    openSession(family);
    const result = await submit(root, PASS);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("same_family_reviewer_denied");
    expectUntouched(root);
  });

  it("CANDIDATE-U-GUIRV-004: PR の head が進んだ後の古い head の判定は通らない", async () => {
    const root = fixture();
    issue(root, "codex");
    openSession("claude");
    const result = await submit(root, PASS, "b".repeat(40));
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("pull_request_head_mismatch");
    expectUntouched(root);
  });

  it("CANDIDATE-U-GUIRV-005: 依頼の無い判定は通らず、request も作らない", async () => {
    const root = fixture();
    openSession("claude");
    const result = await submit(root, PASS);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("review_request_not_found");
    expect(files(root, "requests")).toEqual([]);
    expectUntouched(root);
  });

  it("CANDIDATE-U-GUIRV-006: 同じ依頼への再送は receipt も request も変えない", async () => {
    const root = fixture();
    const issued = issue(root, "codex");
    openSession("claude");
    expect((await submit(root, PASS)).code).toBe(0);
    const receipt = join(root, ".ut-tdd", "review", "receipts", `${issued.digest}.json`);
    const before = [readFileSync(receipt, "utf8"), readFileSync(issued.path, "utf8")];
    for (const body of [PASS, FLAG]) {
      const again = await submit(root, body);
      expect(again.code).toBe(1);
      expect(again.stderr).toContain("review_receipt_already_exists");
    }
    expect([readFileSync(receipt, "utf8"), readFileSync(issued.path, "utf8")]).toEqual(before);
    expect(readReviewCustodyAudit(root)).toHaveLength(1);
  });

  it("CANDIDATE-U-GUIRV-007: 書式の誤りは attempt を消費せず、直して提出できる", async () => {
    const root = fixture();
    issue(root, "codex");
    openSession("claude");
    const copied = `PR #${PR} exact HEAD ${HEAD} のcanonical review receipt。\nverdict=PASS blocking=0\n`;
    expect((await submit(root, copied)).stderr).toContain("verdict_absent");
    expect((await submit(root, "VERDICT: FLAG\n")).stderr).toContain("flag_without_findings");
    expectUntouched(root);
    expect((await submit(root, PASS)).code).toBe(0);
    expect(readReviewCustodyAudit(root)).toMatchObject([{ attempt: 1 }]);
  });

  it("CANDIDATE-U-GUIRV-008: 審査者は環境変数と session 記録の両方から導く", () => {
    fixture();
    const resolveWith = (env: Record<string, string>) =>
      resolveReviewerSession({ env, homeDir: home() });
    const claude = { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: CLAUDE_ID };
    const codex = { CODEX_THREAD_ID: CODEX_ID };
    expect(resolveWith(claude)).toEqual({
      ok: true,
      provider: "claude",
      sessionId: CLAUDE_ID,
      model: "claude-opus-5-6",
    });
    expect(resolveWith(codex)).toEqual({
      ok: true,
      provider: "codex",
      sessionId: CODEX_ID,
      model: "gpt-6.1-sol",
    });
    const denied = (reason: string) => ({ ok: false, reason });
    expect(resolveWith({ ...claude, ...codex })).toEqual(denied("reviewer_session_ambiguous"));
    expect(resolveWith({})).toEqual(denied("reviewer_session_unresolved"));
    for (const id of ["00000000-0000-4000-8000-000000000000", `../opened-in-gui/${CLAUDE_ID}`])
      expect(resolveWith({ ...claude, CLAUDE_CODE_SESSION_ID: id })).toEqual(
        denied("reviewer_session_record_missing"),
      );
    writeSession("codex", []);
    expect(resolveWith(codex)).toEqual(denied("reviewer_session_model_missing"));
  });

  it("CANDIDATE-U-GUIRV-009: model の下限は保ち、著者との順位は比較しない", async () => {
    const root = fixture();
    issue(root, "codex", { authorModel: "gpt-6.1-sol" });
    openSession("claude");
    writeSession("claude", ["claude-opus-5-6", "claude-haiku-4-5"]);
    const low = await submit(root, PASS);
    expect(low.stderr).toContain("reviewer_model_below_floor");
    expectUntouched(root);
    writeSession("claude", ["claude-opus-5-6"]);
    expect((await submit(root, PASS)).code).toBe(0);
  });

  it("CANDIDATE-U-GUIRV-010: 判定 file が無ければ契約と提出の command を示し、何も書かない", async () => {
    const root = fixture();
    const { digest } = issue(root, "codex");
    openSession("claude");
    const result = await submit(root);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("FINDING[correctness]:");
    expect(result.stdout).toContain(
      `review submit --pr ${PR} --head ${HEAD} --request ${digest} --verdict-file`,
    );
    expectUntouched(root);
  });

  it("CANDIDATE-U-GUIRV-011: FLAG は記録され、合流を止める", async () => {
    const root = fixture();
    issue(root, "codex");
    openSession("claude");
    expect((await submit(root, FLAG)).code).toBe(0);
    expect(loadReviewInputs(root).receipts).toMatchObject([
      { verdict: "FLAG", blockingFindings: ["the guard fails open"] },
    ]);
    expect(gate(root).ok).toBe(false);
  });

  it("CANDIDATE-U-GUIRV-013: 著者 family を誤った依頼が残っていても、審査できる依頼を選ぶ", async () => {
    const root = fixture();
    issue(root, "claude", { requestedAt: "2026-12-24T00:00:00.000Z" });
    const correct = issue(root, "codex", { requestedAt: "2026-12-24T00:01:00.000Z" });
    openSession("claude");
    const result = await submit(root, PASS);
    expect(result.code, result.stderr).toBe(0);
    expect(files(root, "receipts")).toEqual([`${correct.digest}.json`]);
    expect(loadReviewInputs(root).receipts).toMatchObject([{ reviewerFamily: "claude" }]);
    // 残った誤りの依頼へ、再送の判定が流れない。
    expect((await submit(root, PASS)).stderr).toContain("review_receipt_already_exists");
    expect(files(root, "receipts")).toHaveLength(1);
  });

  it("CANDIDATE-U-GUIRV-014: 1 つに決まらなければ候補を示し、--request で選べる", async () => {
    const root = fixture();
    const first = issue(root, "codex", { memoryId: "memory:first" });
    const second = issue(root, "codex", { memoryId: "memory:second" });
    const sameFamily = issue(root, "claude", { memoryId: "memory:own" });
    openSession("claude");
    const choose = (digest: string) => ["--request", digest];
    const ambiguous = await submit(root, PASS);
    expect(ambiguous.code).toBe(1);
    expect(ambiguous.stderr).toContain("review_request_ambiguous");
    for (const { digest } of [first, second])
      expect(ambiguous.stderr).toContain(choose(digest).join(" "));
    expect(ambiguous.stderr).not.toContain(sameFamily.digest.slice(0, 12));
    expectUntouched(root);

    const denied = await submit(root, PASS, HEAD, choose(sameFamily.digest));
    expect(denied.stderr).toContain("same_family_reviewer_denied");
    expect((await submit(root, PASS, HEAD, ["--request", "*"])).stderr).toContain(
      "review_request_id_invalid",
    );
    expect((await submit(root, PASS, HEAD, ["--request", "0".repeat(64)])).stderr).toContain(
      "review_request_not_found",
    );
    expectUntouched(root);

    const guide = await submit(root, undefined, HEAD, choose(second.digest));
    expect(guide.stdout).toContain(`${choose(second.digest).join(" ")} --verdict-file`);
    const chosen = await submit(root, PASS, HEAD, choose(second.digest));
    expect(chosen.code, chosen.stderr).toBe(0);
    expect(files(root, "receipts")).toEqual([`${second.digest}.json`]);

    // 提出済みの依頼を指す再送は、残った依頼があっても見知らぬ値と区別し、何も変えない。
    const receipt = join(root, ".ut-tdd", "review", "receipts", `${second.digest}.json`);
    const bytes = () =>
      [receipt, first.path, second.path].map((path) => readFileSync(path, "utf8"));
    const before = bytes();
    for (const id of [second.digest.slice(0, 12), second.digest]) {
      const again = await submit(root, FLAG, HEAD, ["--request", id]);
      expect(again.code).toBe(1);
      expect(again.stderr).toContain("review_receipt_already_exists");
    }
    expect((await submit(root, FLAG, HEAD, ["--request", "0".repeat(64)])).stderr).toContain(
      "review_request_not_found",
    );
    expect(bytes()).toEqual(before);
    expect(files(root, "receipts")).toEqual([`${second.digest}.json`]);
    expect(readReviewCustodyAudit(root)).toHaveLength(1);
  });

  it("CANDIDATE-U-GUIRV-012: 別 worktree の request を見つけ、曖昧・読めない request は選ばない", async () => {
    const root = fixture();
    const linkedParent = mkdtempSync(join(tmpdir(), "ut-gui-review-linked-"));
    const linked = join(linkedParent, "wt");
    execFileSync("git", ["worktree", "add", "-q", "--detach", linked], { cwd: root });
    roots.unshift(linkedParent);
    issue(linked, "codex");
    openSession("claude");
    const result = await submit(root, PASS);
    expect(result.code, result.stderr).toBe(0);
    expect(files(linked, "receipts")).toHaveLength(1);
    expect(files(root, "receipts")).toEqual([]);
    expect(gate(root)).toMatchObject({ ok: true });

    issue(root, "codex", { memoryId: "memory:other-1" });
    issue(root, "codex", { memoryId: "memory:other-2" });
    expect((await submit(root, PASS)).stderr).toContain("review_request_ambiguous");
    writeFileSync(join(root, ".ut-tdd", "review", "requests", "broken.json"), "{");
    expect((await submit(root, PASS)).stderr).toContain("review_request_unreadable");
    expect(files(root, "receipts")).toEqual([]);
  });
});
