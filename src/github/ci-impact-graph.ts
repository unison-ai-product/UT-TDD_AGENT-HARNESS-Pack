// canary.13 (#2072): 影響グラフを HEAD の tracked file だけから決定的に組む (L6 ci-unit-selection §11.2)。
// harness.db も保存したグラフも読まない。解釈できない参照は fail-close の側に倒す (§11.3)。
// shadow mode の入力なので、保守的に大きく見積もる: 動的に読む test は tracked file 全部を読むものとする。
import { DOC_LANE_PREFIXES } from "../shared/change-lane.ts";
import { dualRootDirs } from "../shared/dual-root-docs.ts";
import type { ImpactGraph, Unit } from "./ci-unit-selection.ts";

export interface ImpactGraphInput {
  /** `git ls-files` の結果 (正規化済み、`/` 区切り)。 */
  tracked: string[];
  /** tracked file の本文 (HEAD の内容)。読めなければ null。 */
  read: (path: string) => string | null;
  /** 判定対象の HEAD の tree の ID。 */
  headTree: string;
}

const CODE_FILE = /\.(ts|mts|cts|js|mjs|cjs)$/;
const TEST_ROOTS = dualRootDirs("tests");
const IMPORT_SPECIFIER = /(?:from|import|require)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/g;
const LITERAL_PATH =
  /["'`]((?:docs|src|tests|scripts|dev\/(?:docs|scripts|tests)|\.github)\/[A-Za-z0-9_./-]+)["'`]/g;
const DYNAMIC_READ =
  /\b(?:workspaceRead|readdirSync|readdir|globSync|walkTs|walk|headSnapshotRoot|git\s+ls-files)\b/;
/** 影響を受ける単位。軽量単位は PR 全体、static は tsc・lint・doc 検査が全 source を読むため常に含める。 */
const TEST_UNITS: Unit[] = [
  "harness-check-pr-discipline",
  "harness-check-static",
  "harness-check-linux",
  "harness-check-windows",
];
const AT_UNITS: Unit[] = ["harness-check-linux"];

function isTestFile(path: string): boolean {
  return TEST_ROOTS.some(
    (root) =>
      path.startsWith(`${root}/`) &&
      path.length > root.length + 1 + ".test.ts".length &&
      path.endsWith(".test.ts"),
  );
}

export function isAcceptanceTestDesignPath(path: string): boolean {
  return (
    /^docs\/test-design\/harness\/L12-[^/]*\.md$/.test(path) ||
    /^dev\/docs\/test-design\/harness\/L12-acceptance\/L12-[^/]*\.md$/.test(path)
  );
}

function normalize(path: string): string {
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return parts.join("/");
}

function resolveImport(from: string, specifier: string, tracked: Set<string>): string | null {
  const dir = from.includes("/") ? from.slice(0, from.lastIndexOf("/")) : "";
  const base = normalize(`${dir}/${specifier}`);
  const candidates = [
    base,
    base.replace(/\.js$/, ".ts"),
    base.replace(/\.mjs$/, ".mts"),
    `${base}.ts`,
    `${base}/index.ts`,
  ];
  return candidates.find((c) => tracked.has(c)) ?? null;
}

export function buildImpactGraph(input: ImpactGraphInput): ImpactGraph {
  const tracked = [...new Set(input.tracked.map(normalize))].sort();
  const trackedSet = new Set(tracked);
  const unreadable = new Set<string>();
  const imports = new Map<string, string[]>();
  const literals = new Map<string, string[]>();
  const dynamic = new Set<string>();
  for (const path of tracked) {
    if (!CODE_FILE.test(path)) continue;
    const text = input.read(path);
    if (text === null) {
      unreadable.add(path);
      continue;
    }
    const resolved: string[] = [];
    for (const m of text.matchAll(IMPORT_SPECIFIER)) {
      const target = resolveImport(path, m[1] as string, trackedSet);
      if (target) resolved.push(target);
      else unreadable.add(path);
    }
    imports.set(path, resolved);
    literals.set(
      path,
      [...text.matchAll(LITERAL_PATH)].map((m) => m[1] as string).filter((p) => trackedSet.has(p)),
    );
    if (DYNAMIC_READ.test(text)) dynamic.add(path);
  }
  const closure = (start: string): Set<string> => {
    const seen = new Set<string>([start]);
    const stack = [start];
    while (stack.length > 0) {
      const current = stack.pop() as string;
      for (const next of [...(imports.get(current) ?? []), ...(literals.get(current) ?? [])]) {
        if (seen.has(next)) continue;
        seen.add(next);
        stack.push(next);
      }
    }
    return seen;
  };
  const tests = tracked.filter(isTestFile).map((path) => {
    const reads = closure(path);
    // 動的に読む test (走査・snapshot の read root) は、tracked file の全部を読むものとする
    const anyDynamic = [...reads].some((r) => dynamic.has(r));
    return {
      path,
      units: TEST_UNITS,
      reads: (anyDynamic ? tracked : [...reads]).filter((r) => r !== path).sort(),
    };
  });
  // AT: docs/test-design/harness/L12-*.md が宣言する `AT-` の ID。実装 (src) と宣言の文書を読むものとする。
  const sources = tracked.filter((p) => p.startsWith("src/"));
  const ats: ImpactGraph["ats"] = [];
  for (const path of tracked) {
    if (!isAcceptanceTestDesignPath(path)) continue;
    const text = input.read(path);
    if (text === null) {
      unreadable.add(path);
      continue;
    }
    for (const id of new Set([...text.matchAll(/\bAT-[A-Za-z0-9-]+/g)].map((m) => m[0]))) {
      ats.push({ id, units: AT_UNITS, reads: [path, ...sources].sort() });
    }
  }
  ats.sort((a, b) => a.id.localeCompare(b.id));
  return {
    built_from: input.headTree,
    tests,
    ats,
    unreadable: [...unreadable].sort(),
    unread_doc_prefixes: [...DOC_LANE_PREFIXES],
  };
}
