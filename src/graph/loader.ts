/**
 * Relation graph source set loader (PLAN-L7-32 §9 discharge, 2026-06-15).
 *
 * repo → RelationGraphSourceSet の I/O 組み立て層。既存 loader を最大限再利用し
 * 重複 I/O / 重複ロジックを避ける:
 *   - sourceFiles:                loadImplPlanTraceInput (src/lint/impl-plan-trace.ts)
 *   - designDocs / pairArtifact: loadPairDocs (src/vmodel/lint.ts)
 *   - testDesignDocs:            docs/test-design/** walk
 *   - tests:                     dev/tests/**\/*.ts walk
 *
 * dbTable node は projection-writer 経由 (rebuildHarnessDb input.relationGraph) で別途供給。
 * CLI loader は doc/source graph に集中し、DB table node はここでは省略 (空配列)。
 *
 * fail-open 原則: 各ディレクトリ不在 / parse 失敗は空集合として扱う (既存 loader と同一方針)。
 * sanitization invariant: raw MCP response / browser trace / secret / credential を行へ複製しない。
 */
import { type Dirent, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { isHarnessSourceCheckout } from "../git/hooks-path.ts";
import { loadFrDocs, parseFrRows } from "../lint/fr-registry-audit.ts";
import { loadImplPlanTraceInput } from "../lint/impl-plan-trace.ts";
import type {
  DesignDocInput,
  RelationGraphSourceSet,
  RequirementInput,
  SourceFileInput,
  TestDesignDocInput,
  TestFileInput,
} from "../lint/relation-graph.ts";
import {
  listDualRootFiles,
  placedDocId,
  resolveUniqueDualRootDoc,
  unionDualRootDocs,
} from "../shared/dual-root-docs.ts";
import {
  type LogicalRoot,
  listLogicalRootFiles,
  logicalRootDirs,
} from "../shared/logical-roots.ts";
import { normalizePath } from "../shared/source-text.ts";
import { loadPairDocs } from "../vmodel/lint.ts";

// ---- helpers ----------------------------------------------------------------

/**
 * 論理名の root (tests・skills) を走査する。本体では 0 件・重複・読み取り失敗を例外のまま伝え、
 * 導入先は従来どおり fail-open で空にする。
 */
function listSurfaceFiles(repoRoot: string, root: LogicalRoot, ext: RegExp): string[] {
  try {
    return listLogicalRootFiles(repoRoot, root, ext);
  } catch (error) {
    if (isHarnessSourceCheckout(repoRoot)) throw error;
    return [];
  }
}

function walkMd(dir: string, repoRoot: string, acc: string[]): void {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkMd(full, repoRoot, acc);
    } else if (entry.name.endsWith(".md")) {
      acc.push(normalizePath(relative(repoRoot, full)));
    }
  }
}

function walkJson(dir: string, repoRoot: string, acc: string[]): void {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkJson(full, repoRoot, acc);
    } else if (entry.name.endsWith(".json")) {
      acc.push(normalizePath(relative(repoRoot, full)));
    }
  }
}

function walkAdapterTemplateFiles(dir: string, repoRoot: string, acc: string[]): void {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkAdapterTemplateFiles(full, repoRoot, acc);
    } else if (
      entry.name.endsWith(".md") ||
      entry.name.endsWith(".json") ||
      entry.name.endsWith(".toml")
    ) {
      acc.push(normalizePath(relative(repoRoot, full)));
    }
  }
}

/**
 * dev/tests/**\/*.ts を走査し、各テストファイルの import 文を解析して
 * "covered src path → test path" の逆引き map を構築する。
 *
 * 解析戦略 (ADR-002「source import graph」):
 *  1. import/require で `../src/...` 形式を静的に正規表現マッチ。
 *  2. マッチ失敗の補助として dev/tests/foo.test.ts → src 配下の foo.ts の basename 一致も使用。
 */
function buildCoveredByMap(
  testFiles: string[],
  srcFiles: string[],
  repoRoot: string,
): Map<string, string[]> {
  // srcPath → coveredByTestPaths
  const covered = new Map<string, string[]>();

  const srcByBasename = new Map<string, string[]>();
  for (const sf of srcFiles) {
    const base = sf.split("/").pop()?.replace(/\.ts$/, "") ?? "";
    const list = srcByBasename.get(base) ?? [];
    list.push(sf);
    srcByBasename.set(base, list);
  }

  for (const testPath of testFiles) {
    let content = "";
    try {
      content = readFileSync(join(repoRoot, testPath), "utf8");
    } catch {
      // fail-open: unreadable test
    }

    // 1. import 解析: `from "../src/..."` / `require("../src/...")`
    const importedSrcPaths = new Set<string>();
    for (const m of content.matchAll(/(?:from|require)\s*\(?\s*["']([^"']+)["']/g)) {
      const spec = m[1];
      if (!spec.includes("src/")) continue;
      // src/ 以降を抽出して正規化
      const srcIdx = spec.indexOf("src/");
      if (srcIdx === -1) continue;
      let rel = spec.slice(srcIdx);
      if (!rel.endsWith(".ts")) rel = `${rel}.ts`;
      const normalized = normalizePath(rel);
      if (srcFiles.includes(normalized)) {
        importedSrcPaths.add(normalized);
      }
    }

    // 2. basename 一致補助: dev/tests/foo.test.ts → src/**/foo.ts
    const testBase =
      testPath
        .split("/")
        .pop()
        ?.replace(/\.test\.ts$/, "") ?? "";
    if (testBase) {
      for (const sf of srcByBasename.get(testBase) ?? []) {
        importedSrcPaths.add(sf);
      }
    }

    for (const srcPath of importedSrcPaths) {
      const list = covered.get(srcPath) ?? [];
      if (!list.includes(testPath)) list.push(testPath);
      covered.set(srcPath, list);
    }
  }
  return covered;
}

/** requirement node の provenance path (FR-L1 SSoT)。change-impact 突合の基準。 */
const FR_REGISTRY_DOC = "docs/design/harness/L1-requirements/functional-requirements.md";

const REFERENCE_DOCS = ["docs/reference/ai-agent-harness-directory-reference.md"] as const;
const GOVERNANCE_DOCS = [
  "docs/governance/README.md",
  "docs/governance/document-system-map.md",
  "docs/governance/repository-structure.md",
] as const;
const ROOT_CANONICAL_DOCS = ["README.md", "AGENTS.md", "CLAUDE.md", ".claude/CLAUDE.md"] as const;
/**
 * docs/ 直下に置かれ、どのサブディレクトリ walk (design/process/adr/governance/test-design)
 * にも入らない ledger doc (PLAN-L7-397)。未登録だと該当 doc 単独の変更で
 * missing-projection (gate error) が毎回発生する (docs/improvement-backlog.md 実例)。
 */
const DOCS_ROOT_LEDGER_FILES = ["docs/feedback-log.md", "docs/improvement-backlog.md"] as const;
const ROOT_CONFIG_DOCS = [
  ".claude/settings.json",
  ".codex/config.toml",
  ".codex/hooks.json",
  ".editorconfig",
  ".gitattributes",
  "biome.json",
  "package.json",
  "tsconfig.json",
  "vitest.config.ts",
] as const;
/** scripts の root (論理名) の下にある CLI の入口。 */
const SCRIPT_ENTRY_FILES = ["ut-tdd", "ut-tdd.ps1"] as const;
/** 移動後の本体の vitest 設定。配置表の dir の行では引けないので、新しい名前を並べる。 */
const MOVED_VITEST_CONFIG = "dev/vitest.config.ts";

/** 設定 file の node の候補。本体は scripts の実在する root と移動後の vitest 設定も引く。 */
function rootConfigDocs(repoRoot: string): string[] {
  const scriptDocs = logicalRootDirs(repoRoot, "scripts").flatMap((dir) =>
    SCRIPT_ENTRY_FILES.map((name) => `${dir}/${name}`),
  );
  const moved = isHarnessSourceCheckout(repoRoot) ? [MOVED_VITEST_CONFIG] : [];
  return [...ROOT_CONFIG_DOCS, ...scriptDocs, ...moved];
}

// #2237 の移動前は旧配置と新配置で同じ文書を 1 node に数える (文書 ID で照合)。
const placedIds = new WeakMap<DesignDocInput[], Set<string>>();

function addDesignDocIfAbsent(designDocs: DesignDocInput[], path: string): void {
  let ids = placedIds.get(designDocs);
  if (!ids) {
    ids = new Set(designDocs.map((d) => placedDocId(d.path)));
    placedIds.set(designDocs, ids);
  }
  const id = placedDocId(path);
  if (ids.has(id)) return;
  ids.add(id);
  designDocs.push({
    id: path,
    path,
  });
}

function loadProcessDocPaths(repoRoot: string): string[] {
  const docs = unionDualRootDocs(
    repoRoot,
    listDualRootFiles(repoRoot, "docs/process", /\.md$/).map((path) => ({ path })),
  );
  if (docs.length === 0 && isHarnessSourceCheckout(repoRoot)) {
    throw new Error("relation-graph: no process documents found in either docs/process root");
  }
  return docs.map((doc) => doc.path);
}

/**
 * FR-L1 レジストリ (SSoT) の登録 FR id 集合を fail-open で読む。
 * relation graph の requirement node 供給に使う (PLAN-L7-32 loader の被覆欠落是正、PLAN-L7-142)。
 */
function loadRegistryFrIds(repoRoot: string): string[] {
  try {
    return parseFrRows(loadFrDocs(repoRoot).l1Functional).map((r) => r.id);
  } catch {
    return [];
  }
}

/** 旧配置と新配置の両 root の md の和集合 (文書 ID で重複を除き、内容の食い違いは例外)。 */
function dualRootMdDocs(repoRoot: string, oldRel: string): Array<{ path: string }> {
  const found = listDualRootFiles(repoRoot, oldRel, /\.md$/i).map((path) => ({ path }));
  return unionDualRootDocs(repoRoot, found);
}

/** 旧配置 `docs/...` か #2237 の新配置 `dev/docs/...` の下か。 */
function isUnder(path: string, oldPrefix: string): boolean {
  return path.startsWith(oldPrefix) || path.startsWith(`dev/${oldPrefix}`);
}

/**
 * design の pair_artifact を test-design node の実 path へ解決する。旧新どちらの path で
 * 書かれていても、文書 ID (placedDocId) で実在の node に結ぶ。解決できなければ参照をそのまま
 * 返し、stale-edge として検出させる。
 */
function pairTarget(
  pairArtifact: string | null | undefined,
  testDesignPathById: ReadonlyMap<string, string>,
): string | undefined {
  if (!pairArtifact || !isUnder(pairArtifact, "docs/test-design/")) return undefined;
  return testDesignPathById.get(placedDocId(pairArtifact)) ?? pairArtifact;
}

/** test-design の md を旧配置 docs/test-design と新配置 dev/docs/test-design から読む (文書 ID から実 path への索引付き)。 */
function loadTestDesignDocs(repoRoot: string): {
  testDesignDocs: TestDesignDocInput[];
  testDesignPathById: Map<string, string>;
} {
  const testDesignDocs = dualRootMdDocs(repoRoot, "docs/test-design").map(({ path }) => ({
    id: path,
    path,
  }));
  const testDesignPathById = new Map(testDesignDocs.map((d) => [placedDocId(d.path), d.path]));
  return { testDesignDocs, testDesignPathById };
}

// ---- main loader ------------------------------------------------------------

/**
 * 実 repo の src / tests / docs/design / docs/test-design を走査し
 * RelationGraphSourceSet を組み立てる。
 *
 * @param repoRoot  absolute path to repo root (process.cwd() 相当)
 */
export function loadRelationGraphSourceSet(
  repoRoot: string,
  memoryRoot = repoRoot,
): RelationGraphSourceSet {
  // 1. sourceFiles: loadImplPlanTraceInput が src/**/*.ts を収集済み
  const implTrace = loadImplPlanTraceInput(repoRoot);
  const srcFiles = implTrace.srcFiles; // repo-relative "/" 正規化済み

  // 2. tests: dev/tests/**/*.ts 走査
  // 本体で工程文書が無い repo は、ほかの走査より先にその理由で止める。
  const processDocPaths = loadProcessDocPaths(repoRoot);
  const testPaths = listSurfaceFiles(repoRoot, "tests", /\.ts$/);

  // 3. covered-by 逆引き map
  const coveredBy = buildCoveredByMap(testPaths, srcFiles, repoRoot);

  // 4. sourceFiles input
  const sourceFiles: SourceFileInput[] = srcFiles.map((path) => ({
    path,
    tests: coveredBy.get(path) ?? [],
  }));

  // 5. tests input
  const tests: TestFileInput[] = testPaths.map((path) => ({ path }));

  // 6. requirements: FR-L1 registry。provenance path は実在する配置にする。
  const registryDoc = isHarnessSourceCheckout(repoRoot)
    ? (resolveUniqueDualRootDoc(repoRoot, FR_REGISTRY_DOC) ?? FR_REGISTRY_DOC)
    : FR_REGISTRY_DOC;
  const requirements: RequirementInput[] = [...new Set(loadRegistryFrIds(repoRoot))].map((id) => ({
    id,
    path: registryDoc,
  }));

  // 8 (先行). testDesignDocs: pair の参照先の解決に使う
  const { testDesignDocs, testDesignPathById } = loadTestDesignDocs(repoRoot);

  // 7. designDocs: loadPairDocs → PairDoc を DesignDocInput に写像
  const designDocs: DesignDocInput[] = [];
  try {
    const pairDocs = loadPairDocs(repoRoot);
    for (const d of pairDocs) {
      if (!isUnder(d.path, "docs/design/")) continue;
      // pairs edge は design → test-design node。pairArtifact が docs/test-design/ を指す時のみ張る。
      // L2-screen 等の self / wireframe (docs/design 配下の mock) は vmodel 上の正当な group/self pair
      // だが test-design node ではないため、test-design への pairs edge にすると dangling 化する
      // (PLAN-L7-142、loader が vmodel の self/group-pair を盲目変換していた是正)。
      const pairs = pairTarget(d.pairArtifact, testDesignPathById);
      designDocs.push({
        id: d.path, // path を安定 ID として使用
        path: d.path,
        pairs,
      });
    }
  } catch {
    // fail-open
  }

  for (const path of processDocPaths) {
    addDesignDocIfAbsent(designDocs, path);
  }

  const agentDocs: string[] = [];
  walkMd(join(repoRoot, ".claude", "agents"), repoRoot, agentDocs);
  for (const path of agentDocs) {
    addDesignDocIfAbsent(designDocs, path);
  }

  const commandDocs: string[] = [];
  walkMd(join(repoRoot, ".claude", "commands"), repoRoot, commandDocs);
  for (const path of commandDocs) {
    addDesignDocIfAbsent(designDocs, path);
  }

  for (const path of listSurfaceFiles(repoRoot, "skills", /\.md$/)) {
    addDesignDocIfAbsent(designDocs, path);
  }

  const adapterTemplateDocs: string[] = [];
  walkAdapterTemplateFiles(
    join(repoRoot, "docs", "templates", "adapter"),
    repoRoot,
    adapterTemplateDocs,
  );
  for (const path of adapterTemplateDocs) {
    addDesignDocIfAbsent(designDocs, path);
  }

  const adrDocs: string[] = [];
  walkMd(join(repoRoot, "docs", "adr"), repoRoot, adrDocs);
  for (const path of adrDocs) {
    addDesignDocIfAbsent(designDocs, path);
  }

  for (const { path } of dualRootMdDocs(repoRoot, "docs/governance")) {
    addDesignDocIfAbsent(designDocs, path);
  }

  const reviewDocs: string[] = [];
  walkMd(join(repoRoot, ".ut-tdd", "review"), repoRoot, reviewDocs);
  for (const path of reviewDocs) {
    addDesignDocIfAbsent(designDocs, path);
  }

  const auditDocs: string[] = [];
  walkMd(join(repoRoot, ".ut-tdd", "audit"), repoRoot, auditDocs);
  for (const path of auditDocs) {
    addDesignDocIfAbsent(designDocs, path);
  }

  // memory は path-only design node (本文は複製しない)。root は canonical (#2483、P-MEMCUT-006)。
  const memoryDocs: string[] = [];
  walkMd(join(memoryRoot, ".ut-tdd", "memory"), memoryRoot, memoryDocs);
  for (const path of memoryDocs) {
    addDesignDocIfAbsent(designDocs, path);
  }

  const evidenceDocs: string[] = [];
  walkJson(join(repoRoot, ".ut-tdd", "evidence"), repoRoot, evidenceDocs);
  for (const path of evidenceDocs) {
    addDesignDocIfAbsent(designDocs, path);
  }

  for (const path of REFERENCE_DOCS) {
    addDesignDocIfAbsent(designDocs, path);
  }

  for (const path of GOVERNANCE_DOCS) {
    addDesignDocIfAbsent(designDocs, path);
  }

  for (const path of ROOT_CANONICAL_DOCS) {
    try {
      statSync(join(repoRoot, path));
      addDesignDocIfAbsent(designDocs, path);
    } catch {
      // fail-open: optional root canonical docs may be absent in fixtures.
    }
  }

  for (const path of DOCS_ROOT_LEDGER_FILES) {
    try {
      statSync(join(repoRoot, path));
      addDesignDocIfAbsent(designDocs, path);
    } catch {
      // fail-open: optional docs/ root ledger may be absent in fixtures.
    }
  }

  for (const path of rootConfigDocs(repoRoot)) {
    try {
      statSync(join(repoRoot, path));
      addDesignDocIfAbsent(designDocs, path);
    } catch {
      // fail-open: optional root config may be absent.
    }
  }

  return {
    requirements,
    sourceFiles,
    tests,
    plans: [],
    designDocs,
    testDesignDocs,
    // dbTables: 省略 (projection-writer 経由で供給)
    dbTables: [],
  };
}
