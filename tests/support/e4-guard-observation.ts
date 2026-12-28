import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTestTree } from "./temp-tree.ts";
import { headSnapshotRoot } from "./workspace-roots.ts";

export function guardTracePreloadPath(): string {
  return join(headSnapshotRoot(), "dev/tests", "support", "e4-guard-filesystem-trace.cjs");
}

export function guardTraceNodeOptions(preloadPath = guardTracePreloadPath()): string {
  return `--require="${preloadPath.replaceAll("\\", "/")}"`;
}

export type E4MutationEvent = { op: string; paths: string[] };

type E4TraceEvent = E4MutationEvent & { mutation?: boolean };

export function readE4MutationTrace(path: string): E4MutationEvent[] {
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as E4TraceEvent)
    .filter((event) => event.mutation === true)
    .map(({ op, paths }) => ({ op, paths }));
}

export type E4Reservation = { runId: string; os: string; phase: string; evidenceDir: string };
export type E4Observation = {
  root: string;
  hooks: string;
  reservation: E4Reservation;
  env: Record<string, string>;
};

export function createE4Observation(): E4Observation {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ut-e4-guard-")));
  const hooks = join(root, "hooks");
  mkdirSync(hooks);
  const reservation = {
    runId: randomUUID(),
    os: process.platform,
    phase: "cold",
    evidenceDir: hooks,
  };
  writeFileSync(join(root, "e4-run.json"), JSON.stringify(reservation), { flag: "wx" });
  return {
    root,
    hooks,
    reservation,
    env: {
      UT_TDD_E4_HOOK_EVIDENCE_DIR: hooks,
      UT_TDD_E4_RUN_ID: reservation.runId,
      UT_TDD_E4_OS: reservation.os,
      UT_TDD_E4_PHASE: reservation.phase,
    },
  };
}

export function disposeE4Observation(fixture: E4Observation): void {
  removeTestTree(fixture.root);
}

export function readE4Receipts(fixture: E4Observation): unknown[] {
  return readdirSync(fixture.hooks).map((name) => {
    assert.match(name, /^[^/\\]+\.json$/);
    return JSON.parse(readFileSync(join(fixture.hooks, name), "utf8")) as unknown;
  });
}

export type E4Expected = E4Reservation & {
  guard: string;
  toolUseId: string;
  decision: string;
  exitCode: number;
  message: string | RegExp;
};

export function assertE4Receipt(receipt: unknown, expected: E4Expected): void {
  assert.ok(receipt && typeof receipt === "object" && !Array.isArray(receipt));
  const value = receipt as Record<string, unknown>;
  for (const key of ["runId", "os", "phase", "guard", "toolUseId", "decision", "exitCode"] as const)
    assert.deepEqual(value[key], expected[key], key);
  assert.ok(typeof value.message === "string", "guard message must be a string");
  if (expected.message instanceof RegExp) assert.match(value.message, expected.message);
  else assert.equal(value.message, expected.message);
  assert.ok(typeof value.startedAt === "number" && Number.isFinite(value.startedAt));
  assert.ok(typeof value.endedAt === "number" && Number.isFinite(value.endedAt));
  assert.ok(typeof value.elapsedMs === "number" && Number.isFinite(value.elapsedMs));
  assert.ok(value.endedAt >= value.startedAt);
  assert.equal(value.elapsedMs, value.endedAt - value.startedAt);
  assert.deepEqual(
    Object.keys(value).sort(),
    [
      "decision",
      "elapsedMs",
      "endedAt",
      "exitCode",
      "guard",
      "message",
      "os",
      "phase",
      "runId",
      "startedAt",
      "toolUseId",
    ].sort(),
  );
}
