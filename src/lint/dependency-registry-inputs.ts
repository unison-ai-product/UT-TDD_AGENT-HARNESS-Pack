/**
 * 依存の登録簿 lint の I/O adapter (issue #871)。読み取りだけを行い、ネットワークを使わない。
 * 契約: dev/docs/design/harness/L6-function-design/dependency-registry.md §3 / §10
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DECISION_LEDGER_PATH } from "../shared/decision-ledger.ts";
import { mergeBaseCommit, showAtCommit } from "./bounded-git.ts";
import { verifyDependencyDecisions } from "./dependency-decision-provenance.ts";
import {
  analyzeDependencyRegistry,
  collectDirectDependencies,
  computeNewDependencies,
  type DependencyRegistryResult,
  inspectDependencyRegistry,
  type NewDependency,
} from "./dependency-registry.ts";

export const DEPENDENCY_REGISTRY_PATH = "dev/docs/governance/dependency-registry.json";

const unreadable = (detail: string): { messages: string[]; ok: boolean } => ({
  messages: [`dependency-registry - violation: dependency-registry-input-unreadable ${detail}`],
  ok: false,
});

function readLockfileLicenses(
  repoRoot: string,
  deps: readonly NewDependency[],
): Record<string, string | null> {
  let packages: Record<string, { license?: unknown }> = {};
  try {
    const raw = JSON.parse(readFileSync(join(repoRoot, "package-lock.json"), "utf8"));
    if (raw?.packages && typeof raw.packages === "object") packages = raw.packages;
  } catch {
    // lockfile が読めないときは全件 unverifiable (fail-close)
  }
  const out: Record<string, string | null> = {};
  for (const { name } of deps) {
    const lic = packages[`node_modules/${name}`]?.license;
    out[name] = typeof lic === "string" ? lic : null;
  }
  return out;
}

function loadNewDependencies(repoRoot: string): NewDependency[] | string {
  const commit = mergeBaseCommit(repoRoot);
  if (commit === null) return "merge-base with origin/main unresolved";
  const baseText = showAtCommit(repoRoot, commit, "package.json");
  if (baseText === null || baseText === "absent") return "base package.json unreadable";
  const base = collectDirectDependencies(baseText);
  if (base === null) return "base package.json cannot be parsed";
  let headText: string;
  try {
    headText = readFileSync(join(repoRoot, "package.json"), "utf8");
  } catch {
    return "head package.json unreadable";
  }
  const head = collectDirectDependencies(headText);
  if (head === null) return "head package.json cannot be parsed";
  return computeNewDependencies(base, head);
}

/** 台帳は merge-base 側から読む (PR が自分で足した行を根拠にさせない)。読めなければ null。 */
function readMergeBaseLedger(repoRoot: string): string | null {
  const commit = mergeBaseCommit(repoRoot);
  if (commit === null) return null;
  const text = showAtCommit(repoRoot, commit, DECISION_LEDGER_PATH);
  return text === null || text === "absent" ? null : text;
}

export function formatDependencyRegistry(r: DependencyRegistryResult): {
  messages: string[];
  ok: boolean;
} {
  if (r.ok) return { messages: [`dependency-registry - ok (${r.summary})`], ok: true };
  return {
    messages: [
      ...r.findings.map(
        (x) => `dependency-registry - violation: ${x.rule} ${x.name} - ${x.message}`,
      ),
      `dependency-registry - ${r.summary}`,
    ],
    ok: false,
  };
}

export function checkDependencyRegistry(repoRoot: string): { messages: string[]; ok: boolean } {
  const news = loadNewDependencies(repoRoot);
  if (typeof news === "string") return unreadable(news);
  let text: string;
  try {
    text = readFileSync(join(repoRoot, DEPENDENCY_REGISTRY_PATH), "utf8");
  } catch {
    return unreadable(`${DEPENDENCY_REGISTRY_PATH} missing`);
  }
  const reg = inspectDependencyRegistry(text);
  if (reg.kind === "unreadable") return unreadable(reg.detail);
  if (reg.kind === "schema-invalid")
    return {
      messages: [
        `dependency-registry - violation: dependency-registry-schema-invalid ${reg.detail}`,
      ],
      ok: false,
    };
  return formatDependencyRegistry(
    analyzeDependencyRegistry({
      newDependencies: news,
      registry: reg.registry,
      lockfileLicenses: readLockfileLicenses(repoRoot, news),
      decisionProvenance: verifyDependencyDecisions(
        readMergeBaseLedger(repoRoot),
        reg.registry.entries,
      ),
    }),
  );
}
