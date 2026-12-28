import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runPrMerge } from "../src/feedback/run-pr-merge.ts";
import {
  DEFAULT_POLICY_GUARD_CONFIG,
  POLICY_STATUS_CONTEXT,
} from "../src/github/policy-guard-cli.ts";
import { dualRootDirs } from "../src/shared/dual-root-docs.ts";
import { head, now, ports, seedReview } from "./support/review-merge-gate-fixture.ts";
import { removeTestTree } from "./support/temp-tree.ts";

/**
 * `ut-tdd pr merge` が policy 文書を旧・新どちらの配置からも読む (#2868)。path は設定の値から組み、
 * 移動の書き換え (codemod) の対象になる文字列をこの file に置かない。
 */
const [OLD_POLICY, NEW_POLICY] = dualRootDirs(DEFAULT_POLICY_GUARD_CONFIG.policyPath);
const INPUT_FAILED = "policy_gate_input_failed";
/** 文書を読めた先の判定。status は success だが、裏付けの review 記録が無い。 */
const JUDGED = "policy_status_unbacked";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) removeTestTree(root);
});

/** policy 文書を `placements` にだけ置いた repo で、policy 対象の PR を merge しようとした結果。 */
function mergeWith(placements: readonly string[], artifactProfile = "source") {
  const root = mkdtempSync(join(tmpdir(), "ut-prmerge-policy-"));
  roots.push(root);
  execFileSync("git", ["-C", root, "init", "-q"], { stdio: "ignore", windowsHide: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ utTdd: { artifactProfile } }));
  for (const path of placements) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), "# Harness Policy\n### HP-001 x\n");
  }
  seedReview(root, "PASS");
  let merges = 0;
  const result = runPrMerge({
    repoRoot: root,
    pr: 465,
    now: () => now,
    ports: {
      ...ports({
        merge: () => {
          merges += 1;
        },
      }),
      readPolicyFacts: () => ({
        changedPaths: [OLD_POLICY],
        statuses: [{ sha: head, context: POLICY_STATUS_CONTEXT, state: "success" }],
      }),
    },
  });
  return { ok: result.ok, reason: result.reason, merges };
}

describe("pr merge の policy 文書の置き場 (#2868)", () => {
  it("新配置にだけあるとき、入力失敗にせず policy の判定まで進む", () => {
    expect(mergeWith([NEW_POLICY])).toEqual({ ok: false, reason: JUDGED, merges: 0 });
  });

  it("旧配置にだけあるときの判定は変わらない (本体)", () => {
    expect(mergeWith([OLD_POLICY])).toEqual({ ok: false, reason: JUDGED, merges: 0 });
  });

  it("導入先は policy guard の対象外で、文書の有無や置き場に関係なく合流できる (#2556)", () => {
    const expected = { ok: true, reason: "merge_ready", merges: 1 };
    expect(mergeWith([OLD_POLICY], "consumer")).toEqual(expected);
    expect(mergeWith([], "consumer")).toEqual(expected);
  });

  it("どちらにも無いとき・両方にあるときは、入力失敗として拒否する", () => {
    const expected = { ok: false, reason: INPUT_FAILED, merges: 0 };
    expect(mergeWith([])).toEqual(expected);
    expect(mergeWith([OLD_POLICY, NEW_POLICY])).toEqual(expected);
  });
});
