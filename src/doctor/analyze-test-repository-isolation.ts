import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { LintResult } from "../lint/lint-result.ts";
import {
  REPOSITORY_READ_CONTRACTS,
  type RepositoryReadContract,
  type RepositoryReadMode,
} from "./test-repository-isolation.ts";
import { inspectSource } from "./test-repository-isolation-scan.ts";

export function analyzeTestRepositoryIsolation(input: {
  files: Array<{ path: string; source: string }>;
  contracts?: Readonly<Record<string, RepositoryReadContract>>;
}): LintResult {
  const contracts = input.contracts ?? REPOSITORY_READ_CONTRACTS;
  const actual = new Map<string, Record<RepositoryReadMode, number>>();
  const violations: string[] = [];
  for (const file of input.files) {
    const path = file.path.replaceAll("\\", "/");
    const inspected = inspectSource(path, file.source);
    if (inspected.forbidden) violations.push(`forbidden-live-root-source:${path}`);
    if (inspected.unclassified > 0) violations.push(`unclassified-read:${path}`);
    const calls = inspected.modeCalls.head_snapshot + inspected.modeCalls.isolated_fixture;
    if (calls > 0) actual.set(path, inspected.modeCalls);
  }
  for (const [path, modeCalls] of actual) {
    const contract = contracts[path];
    if (!contract) {
      // P1/P3: 台帳行が無くても単一modeなら許す。2 modeの混在だけは根拠 (台帳行) を要求する。
      if (modeCalls.head_snapshot > 0 && modeCalls.isolated_fixture > 0)
        violations.push(`mixed-mode-undeclared:${path}`);
      continue;
    }
    const expected =
      contract.mode_calls ??
      (contract.mode && contract.calls !== undefined ? { [contract.mode]: contract.calls } : {});
    for (const mode of ["head_snapshot", "isolated_fixture"] as const) {
      const expectedCalls = expected[mode] ?? 0;
      if (expectedCalls !== modeCalls[mode])
        violations.push(
          `callsite-drift:${path}:${mode}:expected=${expectedCalls}:actual=${modeCalls[mode]}`,
        );
    }
  }
  for (const path of Object.keys(contracts)) {
    if (!actual.has(path)) violations.push(`stale-contract:${path}`);
  }
  const seenReasons = new Set<string>();
  for (const contract of Object.values(contracts)) {
    if (seenReasons.has(contract.reason)) {
      const violation = `duplicate-reason:${contract.reason}`;
      if (!violations.includes(violation)) violations.push(violation);
    }
    seenReasons.add(contract.reason);
  }
  // P5: 何も分類できない入力は空の緑にしない。
  if (input.files.length > 0 && actual.size === 0) violations.push("no-classified-file");
  return violations.length === 0
    ? {
        ok: true,
        messages: [`test-repository-isolation - OK (contracts=${actual.size}, live_runtime=0)`],
      }
    : {
        ok: false,
        messages: violations.map(
          (violation) => `test-repository-isolation - violation: ${violation}`,
        ),
      };
}

function testFiles(root: string): Array<{ path: string; source: string }> {
  // #2237: 新配置の dev/tests を優先し、無ければ旧配置の tests を走査する。
  const movedRoot = join(root, "dev", "tests");
  const testsRoot = existsSync(movedRoot) ? movedRoot : join(root, "tests");
  const pending = [testsRoot];
  const files: Array<{ path: string; source: string }> = [];
  while (pending.length > 0) {
    const directory = pending.pop();
    if (!directory) break;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) pending.push(path);
      else if (entry.isFile() && entry.name.endsWith(".ts")) {
        files.push({
          path: relative(root, path).replaceAll("\\", "/"),
          source: readFileSync(path, "utf8"),
        });
      }
    }
  }
  return files;
}

export function checkTestRepositoryIsolation(repoRoot: string): LintResult {
  try {
    return analyzeTestRepositoryIsolation({ files: testFiles(repoRoot) });
  } catch {
    return {
      ok: false,
      messages: ["test-repository-isolation - violation: scan-error"],
    };
  }
}
