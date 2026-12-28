import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { executeAdapterPlanForCli } from "../src/cli/delegation.ts";
import { beginRuntimeRecord } from "../src/cli/delegation-support.ts";
import { buildAdapterPlan } from "../src/runtime/adapter.ts";
import {
  DELEGATION_CHILD_TIMEOUT_MS,
  delegationRecordDir,
} from "../src/team/delegation-record.ts";
import { removeTestTree } from "./support/temp-tree.ts";

// 契約: dev/docs/design/harness/L6-function-design/author-model-delegation-record.md §3.1
// 「`deadlineAt` は子プロセスの最大実行時間 (spawn の `timeout`) を `startedAt` に足した時刻で、実装は子をこの時間で必ず止める」
// oracle: L7 に子の timeout を直接の対象にする oracle は無い。最も近いのは CANDIDATE-U-AMREC-020
// (期限後かつ owner 不在の予約だけを回収する。子が deadline までに必ず止まる前提) と CANDIDATE-U-AMREC-012 (終了時の確定)。

const H1 = "1".repeat(40);
const fakeDir = mkdtempSync(join(tmpdir(), "ut-amrec-timeout-codex-"));
const fakeBin = join(fakeDir, "codex");
writeFileSync(fakeBin, "");
beforeEach(() => {
  process.env.UT_TDD_CODEX_BIN = fakeBin;
});
afterAll(() => removeTestTree(fakeDir));

function run(spawnSync: (c: string, a: readonly string[], o: Record<string, unknown>) => unknown) {
  const root = mkdtempSync(join(tmpdir(), "ut-amrec-timeout-"));
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
  const plan = buildAdapterPlan(
    {
      provider: "codex",
      role: "se",
      task: "probe",
      model: "gpt-6.1-sol",
      resolvedModel: "gpt-6.1-sol",
      execute: true,
    },
    "codex-only",
  );
  try {
    const result = executeAdapterPlanForCli(
      plan,
      {
        sessionPrefix: "amrec-timeout",
        toolName: "codex",
        runtime: beginRuntimeRecord({
          provider: "codex",
          role: "se",
          routing: { model: "gpt-6.1-sol" },
          deps: { gitHead: () => H1 },
        }),
      },
      {
        gitHead: () => H1,
        runSessionStartSideEffects: () => {},
        writeHandoverWarnings: () => {},
        spawnSync: spawnSync as never,
      },
    );
    return { root, result };
  } finally {
    cwd.mockRestore();
  }
}

describe("delegation child bound equals the reservation deadline (#2522)", () => {
  it("子の timeout は予約の deadlineAt の窓と同じ定数で、kill される (L6 §3.1)", () => {
    let seen: Record<string, unknown> | undefined;
    let window = Number.NaN;
    const { root } = run((_c, _a, options) => {
      seen = options;
      const dir = delegationRecordDir(process.cwd());
      const name = readdirSync(dir).find((n) => n.endsWith(".reserved")) ?? "";
      const reserved = JSON.parse(readFileSync(join(dir, name), "utf8")) as {
        startedAt: string;
        deadlineAt: string;
      };
      window = Date.parse(reserved.deadlineAt) - Date.parse(reserved.startedAt);
      return { status: 0, signal: null, pid: 4242 };
    });
    expect(seen?.timeout).toBe(DELEGATION_CHILD_TIMEOUT_MS);
    expect(seen?.killSignal).toBe("SIGKILL");
    expect(window).toBe(DELEGATION_CHILD_TIMEOUT_MS);
    removeTestTree(root);
  });

  it("timeout で止まった子も record を確定し、予約は残らない", () => {
    const { root, result } = run(() => ({
      status: null,
      signal: "SIGKILL",
      error: Object.assign(new Error("spawnSync codex ETIMEDOUT"), { code: "ETIMEDOUT" }),
      pid: 4242,
    }));
    const names = readdirSync(delegationRecordDir(root));
    const json = names.filter((n) => n.endsWith(".json"));
    expect(json).toHaveLength(1);
    expect(names.filter((n) => n.endsWith(".reserved"))).toHaveLength(0);
    const record = JSON.parse(readFileSync(join(delegationRecordDir(root), json[0] ?? ""), "utf8"));
    expect(record.exitCode).toBeNull();
    expect(result.exit_code).toBeNull();
    removeTestTree(root);
  });
});
