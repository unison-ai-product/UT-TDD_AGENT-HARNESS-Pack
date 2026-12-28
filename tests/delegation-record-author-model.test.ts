import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { Command } from "commander";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executeAdapterPlanForCli } from "../src/cli/delegation.ts";
import { beginRuntimeRecord } from "../src/cli/delegation-support.ts";
import { registerLiveReviewCommands } from "../src/cli/review-live.ts";
import { buildAdapterPlan } from "../src/runtime/adapter.ts";
import { resolveDispatchAuthorModel } from "../src/team/delegation-reap.ts";
import {
  DELEGATION_RECORD_SCHEMA,
  delegationRecordDir,
  deriveAuthorModel,
  writeDelegationRecord,
} from "../src/team/delegation-record.ts";
import { ensureTrackedProjectIdentity } from "./support/project-identity-fixture.ts";
import { removeTestTree } from "./support/temp-tree.ts";

// 契約: dev/docs/design/harness/L6-function-design/author-model-delegation-record.md (Issue #2522)
// oracle: dev/docs/test-design/harness/L7-unit/L7-author-model-delegation-record-test-design.md (CANDIDATE-U-AMREC-001〜010)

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
const H2 = "2".repeat(40);
const H3 = "3".repeat(40);
const H4 = "4".repeat(40);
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
  writeFileSync(
    join(directory, `${name}.json`),
    typeof body === "string" ? body : JSON.stringify(body),
    "utf8",
  );
}

afterEach(() => {
  if (previousCodexBin === undefined) delete process.env.UT_TDD_CODEX_BIN;
  else process.env.UT_TDD_CODEX_BIN = previousCodexBin;
  for (const root of roots.splice(0)) removeTestTree(root);
  vi.restoreAllMocks();
});

describe("delegation record write (#2522)", () => {
  it("CANDIDATE-U-AMREC-001: 委譲の実行は model・reviewLane・head を exact keys の record に残す。dry-run は残さない", () => {
    const root = newRoot();
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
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
      const result = executeAdapterPlanForCli(
        plan,
        {
          sessionPrefix: "amrec-001",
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
          now: () => "2026-12-14T00:00:05.000Z",
          spawnSync: () => ({ status: 0, signal: null }),
        },
      );
      expect(result.exit_code).toBe(0);
      const files = readdirSync(delegationRecordDir(root));
      expect(files).toHaveLength(1);
      const record = JSON.parse(readFileSync(join(delegationRecordDir(root), files[0]), "utf8"));
      expect(Object.keys(record).sort()).toEqual(
        [
          "schemaVersion",
          "recordId",
          "provider",
          "role",
          "model",
          "reviewLane",
          "headAtStart",
          "headAtEnd",
          "startedAt",
          "completedAt",
          "exitCode",
        ].sort(),
      );
      expect(record).toMatchObject({
        provider: "codex",
        model: "gpt-6.1-sol",
        reviewLane: false,
        headAtStart: H1,
        headAtEnd: H1,
        exitCode: 0,
      });
    } finally {
      cwd.mockRestore();
    }
  });

  it("CANDIDATE-U-AMREC-001: record を渡さない実行は何も書かない (dry-run 相当の回帰)", () => {
    const root = newRoot();
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
    try {
      const plan = buildAdapterPlan(
        {
          provider: "codex",
          role: "se",
          task: "probe",
          resolvedModel: "gpt-6.1-sol",
          execute: true,
        },
        "codex-only",
      );
      executeAdapterPlanForCli(
        plan,
        { sessionPrefix: "amrec-001b", toolName: "codex" },
        {
          gitHead: () => H1,
          runSessionStartSideEffects: () => {},
          writeHandoverWarnings: () => {},
          spawnSync: () => ({ status: 0, signal: null }),
        },
      );
      expect(() => readdirSync(delegationRecordDir(root))).toThrow();
    } finally {
      cwd.mockRestore();
    }
  });

  it("CANDIDATE-U-AMREC-002: 失敗した委譲も record を残し、exitCode を持つ", () => {
    const root = newRoot();
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
    try {
      const plan = buildAdapterPlan(
        { provider: "claude", role: "se", task: "probe", model: "claude-opus-5-5", execute: true },
        "claude-only",
      );
      const result = executeAdapterPlanForCli(
        plan,
        {
          sessionPrefix: "amrec-002",
          toolName: "claude",
          runtime: beginRuntimeRecord({
            provider: "claude",
            role: "se",
            routing: { model: "claude-opus-5-5" },
            deps: { gitHead: () => H1 },
          }),
        },
        {
          gitHead: () => H1,
          runSessionStartSideEffects: () => {},
          writeHandoverWarnings: () => {},
          spawnSync: () => ({ status: 1, signal: null }),
        },
      );
      expect(result.exit_code).toBe(1);
      const [name] = readdirSync(delegationRecordDir(root));
      const record = JSON.parse(readFileSync(join(delegationRecordDir(root), name), "utf8"));
      expect(record.exitCode).toBe(1);
    } finally {
      cwd.mockRestore();
    }
  });

  it("CANDIDATE-U-AMREC-003: model が解決できない委譲は null を書き、導出で拒否される", () => {
    const root = newRoot();
    const written = writeDelegationRecord({
      repoRoot: root,
      provider: "codex",
      role: "se",
      model: null,
      reviewLane: false,
      headAtStart: H1,
      headAtEnd: H1,
      startedAt: "2026-12-14T00:00:00.000Z",
      completedAt: "2026-12-14T00:00:01.000Z",
      exitCode: 0,
    });
    expect(written.model).toBeNull();
    expect(deriveAuthorModel({ repoRoot: root, authorFamily: "codex", exactHead: H1 })).toEqual({
      ok: false,
      reason: "review_author_model_record_invalid",
    });
  });
});

describe("author model derivation (#2522)", () => {
  it("CANDIDATE-U-AMREC-004: record が無ければ review_author_model_record_missing (申告値では代用しない)", () => {
    const root = newRoot();
    expect(deriveAuthorModel({ repoRoot: root, authorFamily: "codex", exactHead: H1 })).toEqual({
      ok: false,
      reason: "review_author_model_record_missing",
    });
    expect(
      resolveDispatchAuthorModel({
        repoRoot: root,
        authorFamily: "codex",
        exactHead: H1,
        declared: "gpt-6.1-sol",
      }),
    ).toEqual({ ok: false, reason: "review_author_model_record_missing" });
  });

  it("CANDIDATE-U-AMREC-005: head は開始時・終了時のどちらかが一致すれば候補。順序に依らず同じ結果", () => {
    for (const order of [
      ["a-start", "b-end", "c-both"],
      ["c-both", "b-end", "a-start"],
    ]) {
      const root = newRoot();
      for (const name of order) {
        if (name === "a-start")
          putRecord(root, name, recordJson({ headAtStart: H1, headAtEnd: H2 }));
        if (name === "b-end") putRecord(root, name, recordJson({ headAtStart: H2, headAtEnd: H3 }));
        if (name === "c-both")
          putRecord(root, name, recordJson({ headAtStart: H3, headAtEnd: H3 }));
      }
      expect(deriveAuthorModel({ repoRoot: root, authorFamily: "codex", exactHead: H1 })).toEqual({
        ok: true,
        model: "gpt-6.1-sol",
      });
      expect(deriveAuthorModel({ repoRoot: root, authorFamily: "codex", exactHead: H3 })).toEqual({
        ok: true,
        model: "gpt-6.1-sol",
      });
      expect(deriveAuthorModel({ repoRoot: root, authorFamily: "codex", exactHead: H4 })).toEqual({
        ok: false,
        reason: "review_author_model_record_missing",
      });
    }
  });

  it("CANDIDATE-U-AMREC-006: 同じ family・head で model が 2 種あれば ambiguous。同じ model の複数件は 1 種として導く", () => {
    for (const order of [
      ["a", "b"],
      ["b", "a"],
    ]) {
      const root = newRoot();
      const models: Record<string, string> = { a: "gpt-6.1-sol", b: "gpt-6-luna" };
      for (const name of order) putRecord(root, name, recordJson({ model: models[name] }));
      expect(deriveAuthorModel({ repoRoot: root, authorFamily: "codex", exactHead: H1 })).toEqual({
        ok: false,
        reason: "review_author_model_record_ambiguous",
      });
    }
    const same = newRoot();
    putRecord(same, "a", recordJson({ model: "gpt-6.1-sol" }));
    putRecord(same, "b", recordJson({ model: "gpt-6.1-sol", recordId: "codex-y" }));
    expect(deriveAuthorModel({ repoRoot: same, authorFamily: "codex", exactHead: H1 })).toEqual({
      ok: true,
      model: "gpt-6.1-sol",
    });
  });

  it("CANDIDATE-U-AMREC-007: 読めない・schema や key が違う record が 1 件でもあれば invalid。reviewer の record は候補から外す", () => {
    const cases: Array<[string, unknown]> = [
      ["bad-json", "{not json"],
      ["bad-schema", recordJson({ schemaVersion: "ut-tdd.delegation-record/v0" })],
      ["extra-key", { ...recordJson(), extra: true }],
    ];
    for (const [name, body] of cases) {
      const root = newRoot();
      putRecord(root, "ok", recordJson());
      putRecord(root, name, body);
      expect(deriveAuthorModel({ repoRoot: root, authorFamily: "codex", exactHead: H1 })).toEqual({
        ok: false,
        reason: "review_author_model_record_invalid",
      });
    }
    const reviewerOnly = newRoot();
    putRecord(reviewerOnly, "review", recordJson({ reviewLane: true, model: "gpt-6-luna" }));
    expect(
      deriveAuthorModel({ repoRoot: reviewerOnly, authorFamily: "codex", exactHead: H1 }),
    ).toEqual({ ok: false, reason: "review_author_model_record_missing" });
  });

  it("CANDIDATE-U-AMREC-008: 導出値も family の検査を通す。他 family の model と未知の model は拒否", () => {
    const mismatch = newRoot();
    putRecord(mismatch, "a", recordJson({ model: "claude-opus-5-5" }));
    expect(deriveAuthorModel({ repoRoot: mismatch, authorFamily: "codex", exactHead: H1 })).toEqual(
      { ok: false, reason: "review_author_model_family_mismatch" },
    );
    const inherited = newRoot();
    putRecord(inherited, "a", recordJson({ model: "toString" }));
    expect(
      deriveAuthorModel({ repoRoot: inherited, authorFamily: "codex", exactHead: H1 }),
    ).toEqual({ ok: false, reason: "review_author_model_unknown" });
  });

  it("CANDIDATE-U-AMREC-009: 申告値は照合にだけ使う。導出値と違えば拒否し、一致または不在なら導出値を返す", () => {
    const root = newRoot();
    putRecord(root, "a", recordJson({ model: "gpt-6.1-sol" }));
    expect(
      resolveDispatchAuthorModel({
        repoRoot: root,
        authorFamily: "codex",
        exactHead: H1,
        declared: "gpt-6-luna",
      }),
    ).toEqual({ ok: false, reason: "review_author_model_record_mismatch" });
    expect(
      resolveDispatchAuthorModel({
        repoRoot: root,
        authorFamily: "codex",
        exactHead: H1,
        declared: "gpt-6.1-sol",
      }),
    ).toEqual({ ok: true, model: "gpt-6.1-sol" });
    expect(
      resolveDispatchAuthorModel({ repoRoot: root, authorFamily: "codex", exactHead: H1 }),
    ).toEqual({ ok: true, model: "gpt-6.1-sol" });
  });
});

describe("live-dispatch の author model (CLI 入口, #2522)", () => {
  const head = "1".repeat(40);

  function liveFixture(withRecord: boolean, model: string): string {
    const root = newRoot();
    ensureTrackedProjectIdentity(root, "fixture/amrec-live");
    const memoryDirectory = join(root, ".ut-tdd", "memory");
    mkdirSync(memoryDirectory, { recursive: true });
    writeFileSync(
      join(memoryDirectory, "feedback-d3a.md"),
      [
        "---",
        "memory_id: memory:d3a",
        "kind: feedback",
        'title: "D3a"',
        "tags: []",
        "updated_at: 2026-12-14T00:00:00.000Z",
        "---",
        "review task",
      ].join("\n"),
      "utf8",
    );
    if (withRecord) {
      putRecord(root, "author", recordJson({ model, headAtStart: head, headAtEnd: head }));
    }
    return root;
  }

  async function dispatch(root: string, extra: readonly string[]): Promise<number | undefined> {
    const program = new Command().exitOverride();
    registerLiveReviewCommands(program.command("review"), {
      repoRoot: () => root,
      providerAvailable: () => true,
      validateReviewSubject: () => ({ ok: true }),
      resolveWakeTarget: () => ({ ok: true, workspaceId: "ws-amrec", sessionId: "claude-session" }),
    });
    const originalWrite = process.stdout.write;
    const originalErr = process.stderr.write;
    const originalExitCode = process.exitCode;
    process.stdout.write = (() => true) as typeof process.stdout.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      await program.parseAsync([
        "node",
        "ut-tdd",
        "review",
        "live-dispatch",
        "--memory-id",
        "memory:d3a",
        "--memory-path",
        relative(root, join(root, ".ut-tdd", "memory", "feedback-d3a.md")).replaceAll("\\", "/"),
        "--pr",
        "319",
        "--head",
        head,
        "--revision",
        "review-amrec",
        "--author-family=codex",
        ...extra,
        "--json",
      ]);
      return process.exitCode as number | undefined;
    } finally {
      process.stdout.write = originalWrite;
      process.stderr.write = originalErr;
      process.exitCode = originalExitCode;
    }
  }

  function storedAuthorModel(root: string): string | undefined {
    const directory = join(root, ".ut-tdd", "review", "requests");
    const [name] = readdirSync(directory).filter((file) => file.endsWith(".json"));
    return JSON.parse(readFileSync(join(directory, name as string), "utf8")).authorModel;
  }

  it("CANDIDATE-U-AMREC-010: --author-model 無しでも record の model で request を作る", async () => {
    const root = liveFixture(true, "gpt-6.1-sol");
    // request は発行されるが、CI には live Claude workspace が無いので wake で止まる (exit 1)。
    expect(await dispatch(root, [])).toBe(1);
    expect(storedAuthorModel(root)).toBe("gpt-6.1-sol");
  });

  it("CANDIDATE-U-AMREC-004: record が無ければ request を書かず止まる (申告値では代用しない)", async () => {
    const root = liveFixture(false, "gpt-6.1-sol");
    expect(await dispatch(root, ["--author-model=gpt-6.1-sol"])).toBe(1);
    expect(() => readdirSync(join(root, ".ut-tdd", "review", "requests"))).toThrow();
  });

  it("record も申告も無ければ、author model の無い request を作る (#2274)", async () => {
    const root = liveFixture(false, "gpt-6.1-sol");
    await dispatch(root, []);
    expect(storedAuthorModel(root)).toBeUndefined();
  });

  it("CANDIDATE-U-AMREC-009: 申告値が record と違えば拒否し、request を書かない", async () => {
    const root = liveFixture(true, "gpt-6.1-sol");
    expect(await dispatch(root, ["--author-model=gpt-6-luna"])).toBe(1);
    expect(() => readdirSync(join(root, ".ut-tdd", "review", "requests"))).toThrow();
  });
});
