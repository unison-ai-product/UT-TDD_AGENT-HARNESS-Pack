import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executeAdapterPlanForCli } from "../src/cli/delegation.ts";
import { beginRuntimeRecord } from "../src/cli/delegation-support.ts";
import { buildAdapterPlan } from "../src/runtime/adapter.ts";
import {
  DELEGATION_RECORD_SCHEMA,
  delegationRecordDir,
  deriveAuthorModel,
} from "../src/team/delegation-record.ts";
import { removeTestTree } from "./support/temp-tree.ts";

// 契約: dev/docs/design/harness/L6-function-design/author-model-delegation-record.md §3.1 / §4.4 (Issue #2522)
// oracle: dev/docs/test-design/harness/L7-unit/L7-author-model-delegation-record-test-design.md (CANDIDATE-U-AMREC-011〜013)

// CI に codex が無いので、解決先として fake を置く (L6 provider-command-resolution §3)。
const fakeCodexDir = mkdtempSync(join(tmpdir(), "ut-amrec-codex-"));
const fakeCodexBin = join(fakeCodexDir, "codex");
writeFileSync(fakeCodexBin, "");
const previousCodexBin = process.env.UT_TDD_CODEX_BIN;
beforeEach(() => {
  process.env.UT_TDD_CODEX_BIN = fakeCodexBin;
});
afterAll(() => {
  removeTestTree(fakeCodexDir);
});

const H1 = "1".repeat(40);
const roots: string[] = [];

function newRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "ut-amrec-"));
  roots.push(root);
  return root;
}

function recordJson(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: DELEGATION_RECORD_SCHEMA,
    recordId: "codex-x",
    provider: "codex",
    role: "se",
    model: "gpt-6.1-sol",
    reviewLane: false,
    headAtStart: H1,
    headAtEnd: H1,
    startedAt: "2026-12-14T00:00:00.000Z",
    completedAt: "2026-12-14T00:00:05.000Z",
    exitCode: 0,
    ...overrides,
  };
}

function putRecord(root: string, name: string, body: unknown): void {
  const directory = delegationRecordDir(root);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, `${name}.json`), JSON.stringify(body), "utf8");
}

afterEach(() => {
  if (previousCodexBin === undefined) delete process.env.UT_TDD_CODEX_BIN;
  else process.env.UT_TDD_CODEX_BIN = previousCodexBin;
  for (const root of roots.splice(0)) removeTestTree(root);
  vi.restoreAllMocks();
});

describe("delegation record reserve and commit (#2522)", () => {
  it("CANDIDATE-U-AMREC-011: 起動前の確保に失敗したら起動せず、reason delegation_record_reserve_failed で止まる", () => {
    const root = newRoot();
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      // records dir の位置に file を置き、records dir を作れなくする。
      mkdirSync(join(root, ".ut-tdd", "delegation"), { recursive: true });
      writeFileSync(delegationRecordDir(root), "blocker", "utf8");
      const spawnSync = vi.fn(() => ({ status: 0, signal: null }));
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
      const result = executeAdapterPlanForCli(
        plan,
        {
          sessionPrefix: "amrec-011",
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
          spawnSync,
        },
      );
      expect(spawnSync).not.toHaveBeenCalled();
      expect(result.exit_code).toBe(1);
      expect(stderr).toHaveBeenCalledWith("delegation_record_reserve_failed\n");
      expect(existsSync(delegationRecordDir(root))).toBe(true);
      expect(
        readdirSync(join(root, ".ut-tdd", "delegation")).filter((n) => n.endsWith(".json")),
      ).toHaveLength(0);
    } finally {
      stderr.mockRestore();
      cwd.mockRestore();
    }
  });

  it("CANDIDATE-U-AMREC-012: 起動後の確定に失敗したら .json は残さず、.reserved を残して delegation_record_commit_failed で止まる", () => {
    const root = newRoot();
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const directory = delegationRecordDir(root);
    const moved = `${directory}-moved`;
    try {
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
      const spawnSync = vi.fn(() => {
        // 子プロセスの実行中に records dir を file に差し替え、終了時の .json 作成を失敗させる。
        renameSync(directory, moved);
        writeFileSync(directory, "blocker", "utf8");
        return { status: 0, signal: null };
      });
      const result = executeAdapterPlanForCli(
        plan,
        {
          sessionPrefix: "amrec-012",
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
          spawnSync,
        },
      );
      expect(spawnSync).toHaveBeenCalledTimes(1);
      expect(result.exit_code).toBe(1);
      expect(stderr).toHaveBeenCalledWith("delegation_record_commit_failed\n");
      // 後始末: records dir を元に戻し、.reserved と .json の状態を確かめる。
      rmSync(directory);
      renameSync(moved, directory);
      const names = readdirSync(directory);
      expect(names.filter((n) => n.endsWith(".json"))).toHaveLength(0);
      expect(names.filter((n) => n.endsWith(".reserved"))).toHaveLength(1);
      // 予約は model を持つ候補になる (§3.2 手順 3)。他に record が無ければ予約の model を導出する。
      expect(deriveAuthorModel({ repoRoot: root, authorFamily: "codex", exactHead: H1 })).toEqual({
        ok: true,
        model: "gpt-6.1-sol",
      });
    } finally {
      stderr.mockRestore();
      cwd.mockRestore();
    }
  });
});

describe("author model derivation provider filter (#2522)", () => {
  it("CANDIDATE-U-AMREC-013: 別 provider の record は候補から外れ、同じ head でも family 検査に進まない", () => {
    const root = newRoot();
    putRecord(
      root,
      "claude-a",
      recordJson({ recordId: "claude-a", provider: "claude", model: "claude-opus-5-5" }),
    );
    expect(deriveAuthorModel({ repoRoot: root, authorFamily: "codex", exactHead: H1 })).toEqual({
      ok: false,
      reason: "review_author_model_record_missing",
    });
    putRecord(root, "codex-b", recordJson({ recordId: "codex-b", model: "gpt-6.1-sol" }));
    expect(deriveAuthorModel({ repoRoot: root, authorFamily: "codex", exactHead: H1 })).toEqual({
      ok: true,
      model: "gpt-6.1-sol",
    });
  });
});
