/**
 * issue #2159 (FR-080 / AC-096 (a)): CANDIDATE-U-DERIVE-025 (d)。
 * 実 repo の workflow に `analyzeRegenerateCiWiring` を適用して違反 0 (L6 derived-regeneration §6.1、
 * 2026-12-04 改訂)。評価可能な step は集約 job の `require derived regenerate check (FR-080)` だけで、
 * その script を `harness-check-static` の結果 `failure` で実行して 0 以外、`success` で実行して 0 になる。
 * 025 (a)〜(c) は本 file の範囲外 (L7 §4 の 025)。
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { analyzeRegenerateCiWiring } from "../src/derive/regenerate.ts";
import { bashRunScript } from "./support/derived-regeneration-fixture.ts";
import { headSnapshotRoot } from "./support/workspace-roots.ts";

const workflowDir = join(headSnapshotRoot(), ".github/workflows");
const workflows = readdirSync(workflowDir)
  .filter((name) => name.endsWith(".yml"))
  .sort()
  .map((name) => ({ name, text: readFileSync(join(workflowDir, name), "utf8") }));

describe("issue #2159: CANDIDATE-U-DERIVE-025 (d) real repository CI wiring", () => {
  it("the real workflows have no CI wiring violation and the aggregate fails on a failed check", () => {
    const calls: { script: string; env: Record<string, string>; status: number }[] = [];
    const findings = analyzeRegenerateCiWiring(workflows, (script, env) => {
      const status = bashRunScript(script, env);
      calls.push({ script, env, status });
      return status;
    });
    expect(findings).toEqual([]);
    expect(calls).toEqual([
      {
        script: 'test "$REGEN_CHECK_RESULT" = "success"',
        env: { REGEN_CHECK_RESULT: "failure" },
        status: 1,
      },
      {
        script: 'test "$REGEN_CHECK_RESULT" = "success"',
        env: { REGEN_CHECK_RESULT: "success" },
        status: 0,
      },
    ]);
  });
});
