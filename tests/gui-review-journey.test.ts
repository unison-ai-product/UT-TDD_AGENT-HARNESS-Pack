import { afterEach, describe, expect, it } from "vitest";
import { loadReviewInputs } from "../src/feedback/review-merge-gate.ts";
import {
  cleanupGuiReviewRoots,
  dispatch,
  type Family,
  gate,
  HEAD,
  openSession,
  PASS,
  PR,
  prepareGuiReviewRoot,
  runReview,
  submit,
} from "./support/gui-review-fixture.ts";
import { ensureTrackedProjectIdentity } from "./support/project-identity-fixture.ts";

// 導入先の利用者の手順 (Pack #48) を、依頼から合流の判定まで通す。
// Issue #907
// 誤った依頼を後の PASS が置き換える変更 (#3088) はまだ入っていないので、誤った依頼が残る head は合流できない。

afterEach(cleanupGuiReviewRoots);

/** GUI で直接書いた PR と同じく、委譲の記録を置かない。 */
const fixture = () =>
  prepareGuiReviewRoot((root) => ensureTrackedProjectIdentity(root, "fixture/gui-journey"));

const DIRECTIONS: readonly (readonly [author: Family, reviewer: Family])[] = [
  ["codex", "claude"],
  ["claude", "codex"],
];

describe("GUI review journey (Pack #48)", () => {
  it.each(
    DIRECTIONS,
  )("CANDIDATE-U-GUIRV-015: 委譲の記録が無い %s 著の PR を、%s の GUI の 1 回の審査で合流可能にする", async (author, reviewer) => {
    const root = fixture();
    const dispatched = await dispatch(root, author);
    expect(dispatched.code, dispatched.stderr).toBe(0);
    expect(loadReviewInputs(root).requests).toHaveLength(1);
    expect(gate(root).ok).toBe(false);

    openSession(reviewer);
    const guide = await submit(root);
    expect(guide.code, guide.stderr).toBe(0);
    expect(guide.stdout).toContain(`review submit --pr ${PR} --head ${HEAD}`);
    const result = await submit(root, PASS);
    expect(result.code, result.stderr).toBe(0);
    expect(gate(root)).toMatchObject({ ok: true, reasons: [], verdict: "PASS" });
    expect(runReview).not.toHaveBeenCalled();
  });

  it.each(
    DIRECTIONS,
  )("CANDIDATE-U-GUIRV-016: 著者 family を誤った依頼の後に %s 著で出し直すと、%s の GUI から正しい依頼へ提出できる", async (author, reviewer) => {
    const root = fixture();
    expect((await dispatch(root, reviewer)).code).toBe(0);
    expect((await dispatch(root, author)).code).toBe(0);
    openSession(reviewer);
    const result = await submit(root, PASS);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain(`reviewer=${reviewer}`);
    const decision = gate(root);
    expect(decision.ok).toBe(false);
    expect(decision.reasons).toContain("pending_request_for_head");
  });
});
