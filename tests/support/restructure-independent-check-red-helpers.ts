import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { RedContext } from "./red-pair.ts";
import {
  buildSuccessfulReport,
  CHECK_REPORT_RESOLUTION_PATH,
  type CheckReportFixture,
  emptyResolution,
  installResolutionTable,
  type NoOpSource,
  rehashContractClass,
  selectedResolution,
} from "./restructure-check-report-fixture.ts";
import { type Files, type Scenario, scenario } from "./restructure-tree-hash-fixture.ts";
import { headSnapshotRoot, workspaceRead } from "./workspace-roots.ts";

// Check for the expected missing API before starting the fixture worker. If the file
// exists, execute it with the fixture repository as process cwd so Node workers do not
// share or mutate Vitest's live cwd; real loader failures propagate from the child.
const getCheckerPath = () =>
  join(headSnapshotRoot(), "src", "restructure", "independent-reference-check.ts");
const checkerRunner = `
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const payload = JSON.parse(readFileSync(0, "utf8"));
const api = await import(pathToFileURL(payload.modulePath).href);
const result = await api.checkPostMoveReferences(payload.input);
process.stdout.write(JSON.stringify(result));
`;
export interface CheckResult {
  checks?: Record<"6" | "8", { status?: string; reasons?: readonly string[]; evidence?: unknown }>;
  evidence?: unknown;
}

export interface CheckOptions {
  moveTable?: { path: string; sha256: string };
  effectiveTree?: string;
  trustedRepoRoot?: { path: string };
  omitReportData?: boolean;
}

export function check6(
  t: RedContext,
  fixture: CheckReportFixture,
  head: string,
  reportData: unknown,
  options: CheckOptions = {},
): CheckResult {
  const checkerPath = getCheckerPath();
  const fixtureRoot = workspaceRead({
    id: "CANDIDATE-U-RCODEMOD-071-082",
    mode: "isolated_fixture",
    reason: "checker subprocess resolves Git object evidence only from its temporary repository",
    root: fixture.repo.dir,
  });
  if (t.mode === "pair") return {};
  if (!existsSync(checkerPath)) {
    throw new Error(
      "not implemented: src/restructure/independent-reference-check.ts#checkPostMoveReferences",
    );
  }
  const input: Record<string, unknown> = {
    baseCommit: fixture.base,
    moveTable: options.moveTable ?? fixture.moveTable,
    codemodCommit: fixture.codemodCommit,
    head,
    ...(options.effectiveTree ? { effectiveTree: options.effectiveTree } : {}),
    ...(options.trustedRepoRoot ? { trustedRepoRoot: options.trustedRepoRoot } : {}),
    ...(!options.omitReportData ? { reportData } : {}),
  };
  const output = execFileSync(process.execPath, ["--input-type=module", "-e", checkerRunner], {
    cwd: fixtureRoot,
    input: JSON.stringify({ modulePath: checkerPath, input }),
    encoding: "utf8",
    windowsHide: true,
  });
  return JSON.parse(output) as CheckResult;
}
export function fixtureFiles(files: Files): Files {
  return {
    "AGENTS.md": { content: "fixture project rules\n" },
    "CLAUDE.md": { content: "shared fixture rules\n" },
    ".claude/CLAUDE.md": { content: "fixture runtime rules\n" },
    "docs/governance/README.md": { content: "fixture governance\n" },
    ...files,
  };
}

export function makeScenario(files: Files, rewrites: Record<string, string> = {}): Scenario {
  return scenario({
    files: fixtureFiles(files),
    moves: [{ from: "tests", to: "dev/tests", kind: "dir" }],
    rewrites,
  });
}

export function makeHead(fixture: Scenario, files: Files = fixture.expectedFiles): string {
  return fixture.repo.commit(fixture.repo.tree(files), [fixture.base], "exact head fixture");
}

export function bytesAt(fixture: Pick<Scenario, "repo" | "base">, path: string): Buffer {
  const entry = fixture.repo.ls(fixture.base)[path];
  if (!entry) throw new Error(`fixture source is missing: ${path}`);
  return fixture.repo.catBlob(entry.sha);
}

export function offsets(bytes: Buffer, text: string): number[] {
  const needle = Buffer.from(text, "utf8");
  const found: number[] = [];
  let cursor = 0;
  while (cursor <= bytes.length - needle.length) {
    const offset = bytes.indexOf(needle, cursor);
    if (offset < 0) break;
    found.push(offset);
    cursor = offset + needle.length;
  }
  return found;
}

export function noOpSources(
  fixture: Pick<Scenario, "repo" | "base">,
  path: string,
  text: string,
  klass: "prose_bare" | "suffix_stable" = "prose_bare",
): NoOpSource[] {
  return offsets(bytesAt(fixture, path), text).map((offset) => ({
    file: path,
    offset,
    text,
    class: klass,
  }));
}

export function addSidecar(fixture: CheckReportFixture, parent = fixture.base): void {
  installResolutionTable(fixture, [], parent);
}

export function makeReport(
  fixture: CheckReportFixture,
  head: string,
  noOps: readonly NoOpSource[] = [],
  options: { effectiveTree?: boolean; rewrittenFileCount?: number } = {},
): Record<string, unknown> {
  const sidecar = fixture.repo.ls(fixture.codemodCommit)[CHECK_REPORT_RESOLUTION_PATH];
  return buildSuccessfulReport(
    fixture,
    head,
    sidecar ? selectedResolution(fixture) : emptyResolution(),
    noOps,
    { includeEffectiveTree: options.effectiveTree, rewrittenFileCount: options.rewrittenFileCount },
  );
}

export function cloneReport(report: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(report)) as Record<string, unknown>;
}

export function contractRows(
  report: Record<string, unknown>,
  name = "prose_bare",
): Record<string, unknown>[] {
  const classes = report.contract_classes as Record<
    string,
    { occurrences: Record<string, unknown>[] }
  >;
  return classes[name]?.occurrences ?? [];
}

export function checkReason(
  t: RedContext,
  result: CheckResult,
  check: "6" | "8",
  reason: string,
): void {
  t.expect(result.checks?.[check]?.reasons).toContain(reason);
}

export function assertAdmitted(t: RedContext, result: CheckResult): void {
  t.expect(result.checks?.["8"]?.status).toBe("pass");
  t.expect(result.checks?.["8"]?.reasons).toEqual([]);
  t.expect(result.checks?.["6"]?.status).toBe("pass");
  t.expect(result.checks?.["6"]?.reasons).toEqual([]);
}

export function assertRejected(t: RedContext, result: CheckResult, check8Reason: string): void {
  t.expect(result.checks?.["8"]?.status).toBe("fail");
  checkReason(t, result, "8", check8Reason);
  t.expect(result.checks?.["6"]?.status).toBe("fail");
  checkReason(t, result, "6", "report_not_admitted");
}

export function withScenario(
  body: (fixture: Scenario) => void,
  files: Files,
  rewrites?: Record<string, string>,
): void {
  const fixture = makeScenario(files, rewrites);
  try {
    body(fixture);
  } finally {
    fixture.repo.cleanup();
  }
}

export const noOpFiles: Files = {
  "tests/a.test.ts": { content: "// tests/a.test.ts\n// keep tests/a.test.ts as prose\n" },
  "testsExtra/a.test.ts": { content: "testsExtra/a.test.ts\n" },
  "x/tests/a.test.ts": { content: "x/tests/a.test.ts\n" },
  "docs/paths.md": { content: "tests/a.test.ts\n" },
};

export function rehash(report: Record<string, unknown>, className = "prose_bare"): void {
  rehashContractClass(report, className);
}
