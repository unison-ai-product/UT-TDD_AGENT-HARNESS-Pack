import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";

/**
 * canary の consumer に、author (codex) の委譲の記録を 1 件置く (L7 CANDIDATE-U-AMREC-010 の前提)。
 * schema は `ut-tdd.delegation-record/v1` (L6 §3.1)。reviewLane は false、head は consumer の HEAD。
 */
export function seedCanaryDelegationRecord(
  consumerRoot: string,
  head: string,
  model: string,
): void {
  const directory = join(consumerRoot, ".ut-tdd", "delegation", "records");
  mkdirSync(directory, { recursive: true });
  const recordId = "codex-20261214T000000Z-canary000";
  const now = new Date().toISOString();
  writeFileSync(
    join(directory, `${recordId}.json`),
    `${JSON.stringify({
      schemaVersion: "ut-tdd.delegation-record/v1",
      recordId,
      provider: "codex",
      role: "implementer",
      model,
      reviewLane: false,
      headAtStart: head,
      headAtEnd: head,
      startedAt: now,
      completedAt: now,
      exitCode: 0,
    })}\n`,
  );
}

type Run = { status: number | null; stdout: string; stderr: string };

/**
 * L7 CANDIDATE-U-AMREC-004: 記録の無い consumer の `live-dispatch` は拒否され、request を書かない。
 * その後 CANDIDATE-U-AMREC-010 の前提として記録を置き、同じ dispatch が request を書いたうえで
 * Claude 不在でも lane 宛てに wake を発行する (`published`、#454) ことを確かめる。実行結果を返す。
 */
export function gatedDispatch(
  run: (args: string[]) => Run,
  consumerRoot: string,
  head: string,
  args: string[],
): Run {
  const requestDir = join(consumerRoot, ".ut-tdd", "review", "requests");
  const refused = run(args);
  expect(refused.status).toBe(1);
  expect(refused.stderr.trim()).toBe("review live-dispatch: review_author_model_record_missing");
  expect(refused.stdout.trim()).toBe("");
  expect(existsSync(requestDir) ? readdirSync(requestDir) : []).toEqual([]);
  seedCanaryDelegationRecord(consumerRoot, head, "gpt-6-luna");
  const result = run(args);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout.trim()).toBe("review live-dispatch: published");
  return result;
}
