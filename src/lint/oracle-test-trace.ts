/**
 * oracle 宣言 ⇔ 実テスト citation の突合 (IMP-128、PLAN-REVERSE-41 塊B、FR-L1-18 descent)。
 *
 * l6-fr-coverage は FR→oracle ID の接続のみで、その oracle に対応する**実テストが dev/tests/ に
 * 実在するか**を見ない (coverage≠substance の穴、[[feedback_coverage_not_substance]])。本 lint は
 * test-design で宣言された oracle ID が dev/tests/ 内に citation を持つことを検査する。
 *
 * forward-citation 規律: NEW oracle は tests に ID 明記必須 (未 citation = fail-close)。既存の
 * 未 citation 89 件は baseline (known-debt、縮小のみ可)。素朴 ID マッチは「テスト実在・ID 未記載」
 * を false-positive にする (2026-06-10 実測 89 件) ため、既存を baseline 化し NEW のみ gate する。
 *
 * 2026-08-05 検出範囲拡張 (issue #165 / PLAN-L7-480): 旧パターンは 3 桁番号 + `U|IT` 固定で
 * 2 桁番号・ST/P/M prefix・多 segment 名が丸ごと視野外だった。拡張で可視化された既存債務
 * 344 件は `ORACLE_TEST_TRACE_WIDENED_BASELINE` へ ratchet した (既存 89 とは別集合)。
 */

import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { readRegularFileSync } from "../shared/fs.ts";
import { listLogicalRootFiles } from "../shared/logical-roots.ts";
import { readOracleBaselineAsset } from "./oracle-baseline-asset.ts";
import {
  collectDeclarationSitesUnder,
  normalizeDescription,
  ORACLE_ID,
  type OracleDeclarationSite,
  oracleMatches,
} from "./oracle-declaration-table.ts";
import { ORACLE_ID_DUPLICATE_BASELINE } from "./oracle-id-duplicate-baseline.ts";
import {
  analyzeOracleLayerMirror,
  collectOracleMirrorDeclarations,
  collectOracleMirrorSites,
  type OracleLayerMirrorInput,
  type OracleLayerMirrorResult,
  oracleLayerMirrorMessages,
} from "./oracle-layer-mirror.ts";
import { ORACLE_LAYER_MIRROR_BASELINE } from "./oracle-layer-mirror-baseline.ts";
import { orphanRemediation } from "./oracle-orphan-remediation.ts";
import { collectOracleCitationSites, type OracleCitationSite } from "./oracle-test-citation.ts";

declare const __UT_TDD_BUNDLED__: boolean;

const bundled = typeof __UT_TDD_BUNDLED__ !== "undefined" && __UT_TDD_BUNDLED__ === true;

const EMBEDDED_ORACLE_BASELINE = bundled
  ? (require("ut-tdd-oracle-test-trace-baseline") as string)
  : null;

export type { OracleDeclarationSite } from "./oracle-declaration-table.ts";
export type { OracleCitationSite } from "./oracle-test-citation.ts";
export { collectOracleCitationSites, ORACLE_ID, ORACLE_ID_DUPLICATE_BASELINE };

export interface OracleTestTraceInput {
  /** test-design doc で宣言された oracle ID。 */
  declared: string[];
  /** dev/tests/ 内で citation された oracle ID。 */
  referenced: Set<string>;
  /** known-debt allowlist (既存未 citation、2026-06-10 凍結の 89 件)。 */
  baseline: ReadonlySet<string>;
  /** 検出範囲拡張で可視化された既存債務 (2026-08-05 凍結の 344 件)。 */
  widenedBaseline: ReadonlySet<string>;
  /** test-design の宣言 provenance (ID / path / line / 説明)。 */
  declarationSites?: readonly OracleDeclarationSite[];
  /** 既存の ID→説明集合の ratchet。ID 単独の免除は許可しない。 */
  duplicateBaseline?: ReadonlySet<string>;
  /** test label の明示 citation provenance (fixture / 本文参照は含めない)。 */
  citationSites?: readonly OracleCitationSite[];
  /** 既存の未宣言 test-label citation。縮小のみ可。 */
  citationBaseline?: ReadonlySet<string>;
  /** L6/L7 の二重定義の検査 (#1038 AC2)。省略時は mirror 行なしとして扱う。 */
  layerMirror?: OracleLayerMirrorInput;
}

const BASELINE_JSON_PATH = "dev/docs/governance/oracle-test-trace-baseline.json" as const;

export type OracleTraceFailureReason =
  | "authority_read_failed"
  | "baseline_asset_missing"
  | "baseline_json_malformed"
  | "baseline_schema_invalid"
  | "baseline_id_invalid"
  | "baseline_id_duplicate"
  | "baseline_sets_overlap";

export class OracleTestTraceLoadError extends Error {
  readonly reason: OracleTraceFailureReason;

  constructor(reason: OracleTraceFailureReason) {
    super(reason);
    this.name = "OracleTestTraceLoadError";
    this.reason = reason;
  }
}

export type OracleTracePortResult<T> =
  | { ok: true; value: T }
  | { ok: false; reason: "authority_read_failed" };

export interface OracleTraceAuthority {
  readText(path: typeof BASELINE_JSON_PATH): OracleTracePortResult<string | null>;
}

export interface OracleTestTracePorts {
  authority?: OracleTraceAuthority;
}

export type OracleTraceGitIoFailureReason =
  | "git_first_parent_read_failed"
  | "git_object_read_failed";

export type OracleTraceGitPortResult<T> =
  | { ok: true; value: T }
  | { ok: false; reason: OracleTraceGitIoFailureReason };

export type OracleTraceGitPath =
  | typeof BASELINE_JSON_PATH
  | "src/lint/oracle-test-trace-baseline.ts"
  | "src/lint/oracle-test-trace-widened-baseline.ts"
  | "src/lint/oracle-test-citation-baseline.ts";

export type OracleBaselineRatchetFailureReason =
  | "pr_context_invalid"
  | "git_first_parent_missing"
  | "git_first_parent_read_failed"
  | "git_baseline_missing"
  | "git_object_read_failed"
  | "trusted_baseline_invalid"
  | "baseline_growth"
  | "bootstrap_base_invalid"
  | "bootstrap_value_mismatch";

export interface OracleBaselineRatchetInput {
  /** Loader と同じ authority binding を composition で受け取る。 */
  authority: OracleTraceAuthority;
  ci: {
    eventName: string;
    mergeSha: string;
    git: {
      readTextAt(
        commitSha: string,
        path: OracleTraceGitPath,
      ): OracleTraceGitPortResult<string | null>;
      readFirstParent(mergeSha: string): OracleTraceGitPortResult<string | null>;
    };
  };
}

export type OracleBaselineRatchetResult =
  | { ok: true }
  | { ok: false; reason: OracleBaselineRatchetFailureReason };

const BASELINE_ARRAY_KEYS = ["legacy", "widened", "citations"] as const;
const ORACLE_ID_TOKEN = /^(?:U|IT|ST|P|M)-[A-Z0-9]+(?:-[A-Z0-9]+)*-[0-9]{2,3}(?![\s\S])/u;
const IMMUTABLE_SHA = /^[0-9a-f]{40}(?![\s\S])/iu;

interface DecodedOracleBaseline {
  legacy: Set<string>;
  widened: Set<string>;
  citations: Set<string>;
}

function decodeOracleBaseline(text: string): DecodedOracleBaseline {
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    throw new OracleTestTraceLoadError("baseline_json_malformed");
  }

  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new OracleTestTraceLoadError("baseline_schema_invalid");
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const expectedKeys = ["citations", "legacy", "schemaVersion", "widened"];
  if (
    keys.length !== expectedKeys.length ||
    keys.some((key, index) => key !== expectedKeys[index]) ||
    record.schemaVersion !== 2
  ) {
    throw new OracleTestTraceLoadError("baseline_schema_invalid");
  }

  const sets = {} as DecodedOracleBaseline;
  for (const key of BASELINE_ARRAY_KEYS) {
    const ids = record[key];
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string"))
      throw new OracleTestTraceLoadError("baseline_schema_invalid");
    const strings = ids as string[];
    if (strings.some((id) => !ORACLE_ID_TOKEN.test(id)))
      throw new OracleTestTraceLoadError("baseline_id_invalid");
    if (new Set(strings).size !== strings.length)
      throw new OracleTestTraceLoadError("baseline_id_duplicate");
    sets[key] = new Set(strings);
  }
  if ([...sets.legacy].some((id) => sets.widened.has(id)))
    throw new OracleTestTraceLoadError("baseline_sets_overlap");
  return sets;
}

export const oracleSourceRoot = () => resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function defaultOracleTraceAuthority(): OracleTraceAuthority {
  return {
    readText(path) {
      if (bundled) {
        if (EMBEDDED_ORACLE_BASELINE === null)
          return { ok: false, reason: "authority_read_failed" };
        return { ok: true, value: EMBEDDED_ORACLE_BASELINE };
      }
      return readOracleBaselineAsset(oracleSourceRoot(), path);
    },
  };
}

function parseBootstrapSource(text: string, expectedName: string): Set<string> | null {
  const transpiled = ts.transpileModule(text, {
    fileName: expectedName,
    reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.Latest },
  });
  if (
    transpiled.diagnostics?.some(
      (diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error,
    )
  )
    return null;
  const source = ts.createSourceFile(
    expectedName,
    text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  if (source.statements.length !== 1) return null;
  const statement = source.statements[0];
  if (!statement) return null;
  if (!ts.isVariableStatement(statement)) return null;
  if (!statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword))
    return null;
  if (
    !(statement.declarationList.flags & ts.NodeFlags.Const) ||
    statement.declarationList.declarations.length !== 1
  )
    return null;
  const declaration = statement.declarationList.declarations[0];
  if (!declaration) return null;
  if (!ts.isIdentifier(declaration.name) || declaration.name.text !== expectedName) return null;
  const declarationType = declaration.type;
  if (
    !declarationType ||
    !ts.isTypeReferenceNode(declarationType) ||
    !ts.isIdentifier(declarationType.typeName) ||
    declarationType.typeName.text !== "ReadonlySet"
  ) {
    return null;
  }
  const typeArguments = declarationType.typeArguments;
  if (!typeArguments || typeArguments.length !== 1) return null;
  const typeArgument = typeArguments[0];
  if (!typeArgument || typeArgument.kind !== ts.SyntaxKind.StringKeyword) return null;
  const initializer = declaration.initializer;
  const setArgument =
    initializer && ts.isNewExpression(initializer) ? initializer.arguments?.[0] : undefined;
  if (
    !initializer ||
    !ts.isNewExpression(initializer) ||
    !ts.isIdentifier(initializer.expression) ||
    initializer.expression.text !== "Set" ||
    (initializer.typeArguments?.length ?? 0) !== 0 ||
    initializer.arguments?.length !== 1 ||
    !setArgument ||
    !ts.isArrayLiteralExpression(setArgument)
  ) {
    return null;
  }
  const ids: string[] = [];
  for (const element of setArgument.elements) {
    if (!ts.isStringLiteral(element) || !ORACLE_ID_TOKEN.test(element.text)) return null;
    ids.push(element.text);
  }
  if (new Set(ids).size !== ids.length) return null;
  return new Set(ids);
}

const BOOTSTRAP_SOURCES = [
  {
    path: "src/lint/oracle-test-trace-baseline.ts",
    name: "ORACLE_TEST_TRACE_BASELINE",
    key: "legacy",
    count: 89,
  },
  {
    path: "src/lint/oracle-test-trace-widened-baseline.ts",
    name: "ORACLE_TEST_TRACE_WIDENED_BASELINE",
    key: "widened",
    count: 317,
  },
  {
    path: "src/lint/oracle-test-citation-baseline.ts",
    name: "ORACLE_TEST_CITATION_BASELINE",
    key: "citations",
    count: 582,
  },
] as const;

function sameSet(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  return left.size === right.size && [...left].every((value) => right.has(value));
}

function isPortFailure<T>(
  result: OracleTraceGitPortResult<T>,
): result is { ok: false; reason: OracleTraceGitIoFailureReason } {
  return !result.ok;
}

function readFirstParentSafely(
  git: OracleBaselineRatchetInput["ci"]["git"],
  mergeSha: string,
): OracleTraceGitPortResult<string | null> {
  try {
    return git.readFirstParent(mergeSha);
  } catch {
    return { ok: false, reason: "git_first_parent_read_failed" };
  }
}

function readTextAtSafely(
  git: OracleBaselineRatchetInput["ci"]["git"],
  commitSha: string,
  path: OracleTraceGitPath,
): OracleTraceGitPortResult<string | null> {
  try {
    return git.readTextAt(commitSha, path);
  } catch {
    return { ok: false, reason: "git_object_read_failed" };
  }
}

/** CI-only immutable Git-tree comparison; it never consults working files or authority.readText. */
export function checkOracleBaselineRatchet(
  input: OracleBaselineRatchetInput,
): OracleBaselineRatchetResult {
  const { eventName, mergeSha, git } = input.ci;
  if (eventName !== "pull_request" || !IMMUTABLE_SHA.test(mergeSha))
    return { ok: false, reason: "pr_context_invalid" };

  const parentResult = readFirstParentSafely(git, mergeSha);
  if (isPortFailure(parentResult)) return { ok: false, reason: "git_first_parent_read_failed" };
  const baseSha = parentResult.value;
  if (baseSha === null) return { ok: false, reason: "git_first_parent_missing" };
  if (!IMMUTABLE_SHA.test(baseSha)) return { ok: false, reason: "git_first_parent_read_failed" };

  const baseTextResult = readTextAtSafely(git, baseSha, BASELINE_JSON_PATH);
  if (isPortFailure(baseTextResult)) return { ok: false, reason: "git_object_read_failed" };

  let base: DecodedOracleBaseline | null = null;
  if (baseTextResult.value !== null) {
    try {
      base = decodeOracleBaseline(baseTextResult.value);
    } catch {
      return { ok: false, reason: "trusted_baseline_invalid" };
    }
  }

  const headTextResult = readTextAtSafely(git, mergeSha, BASELINE_JSON_PATH);
  if (isPortFailure(headTextResult)) return { ok: false, reason: "git_object_read_failed" };
  if (headTextResult.value === null) return { ok: false, reason: "git_baseline_missing" };
  let head: DecodedOracleBaseline;
  try {
    head = decodeOracleBaseline(headTextResult.value);
  } catch {
    return { ok: false, reason: "trusted_baseline_invalid" };
  }

  if (base === null) {
    const oldSets = {} as DecodedOracleBaseline;
    for (const source of BOOTSTRAP_SOURCES) {
      const result = readTextAtSafely(git, baseSha, source.path);
      if (isPortFailure(result)) return { ok: false, reason: "git_object_read_failed" };
      if (result.value === null) return { ok: false, reason: "bootstrap_base_invalid" };
      const parsed = parseBootstrapSource(result.value, source.name);
      if (parsed === null) return { ok: false, reason: "bootstrap_base_invalid" };
      oldSets[source.key] = parsed;
      if (parsed.size !== source.count) return { ok: false, reason: "bootstrap_value_mismatch" };
    }
    return BASELINE_ARRAY_KEYS.every((key) => sameSet(oldSets[key], head[key]))
      ? { ok: true }
      : { ok: false, reason: "bootstrap_value_mismatch" };
  }

  return BASELINE_ARRAY_KEYS.every((key) => [...head[key]].every((id) => base[key].has(id)))
    ? { ok: true }
    : { ok: false, reason: "baseline_growth" };
}

export interface OracleDuplicate {
  id: string;
  descriptions: string[];
  sites: OracleDeclarationSite[];
}

export interface OracleTestTraceResult {
  orphans: string[];
  duplicates: OracleDuplicate[];
  staleDuplicateBaseline: string[];
  undeclaredCitations: OracleCitationSite[];
  staleCitationBaseline: string[];
  layerMirror: OracleLayerMirrorResult;
  ok: boolean;
}

/** 宣言済だが未 citation かつ両 baseline 外の oracle を orphan として返す。 */
export function analyzeOracleTestTrace(input: OracleTestTraceInput): OracleTestTraceResult {
  const orphans = [...new Set(input.declared)]
    .filter(
      (id) =>
        !input.referenced.has(id) && !input.baseline.has(id) && !input.widenedBaseline.has(id),
    )
    .sort();
  const { duplicates, staleDuplicateBaseline } = analyzeDeclarationUniqueness(
    input.declarationSites ?? [],
    input.duplicateBaseline ?? new Set(),
  );
  const citationDeclared = input.declarationSites?.map((site) => site.id) ?? input.declared;
  const { undeclaredCitations, staleCitationBaseline } = analyzeCitationTrace(
    citationDeclared,
    input.citationSites ?? [],
    input.citationBaseline ?? new Set(),
  );
  const layerMirror = analyzeOracleLayerMirror(
    input.layerMirror ?? { mirrorSites: [], declarations: [], baseline: new Set() },
  );
  return {
    orphans,
    duplicates,
    staleDuplicateBaseline,
    undeclaredCitations,
    staleCitationBaseline,
    layerMirror,
    ok:
      layerMirror.ok &&
      orphans.length === 0 &&
      duplicates.length === 0 &&
      staleDuplicateBaseline.length === 0 &&
      undeclaredCitations.length === 0 &&
      staleCitationBaseline.length === 0,
  };
}

function analyzeCitationTrace(
  declared: readonly string[],
  sites: readonly OracleCitationSite[],
  baseline: ReadonlySet<string>,
): { undeclaredCitations: OracleCitationSite[]; staleCitationBaseline: string[] } {
  const declaredSet = new Set(declared);
  const observedUndeclared = new Set(
    sites.filter((site) => !declaredSet.has(site.id)).map((site) => site.id),
  );
  const undeclaredCitations = sites
    .filter((site) => observedUndeclared.has(site.id) && !baseline.has(site.id))
    .sort((a, b) => a.id.localeCompare(b.id) || a.path.localeCompare(b.path) || a.line - b.line);
  const staleCitationBaseline = [...baseline].filter((id) => !observedUndeclared.has(id)).sort();
  return { undeclaredCitations, staleCitationBaseline };
}

const DUPLICATE_KEY_SEPARATOR = "\t";

function declarationKey(id: string, description: string): string {
  return `${id}${DUPLICATE_KEY_SEPARATOR}${description}`;
}

function analyzeDeclarationUniqueness(
  sites: readonly OracleDeclarationSite[],
  baseline: ReadonlySet<string>,
): { duplicates: OracleDuplicate[]; staleDuplicateBaseline: string[] } {
  const byId = new Map<string, Map<string, OracleDeclarationSite[]>>();
  for (const site of sites) {
    const description = normalizeDescription(site.description);
    const byDescription = byId.get(site.id) ?? new Map<string, OracleDeclarationSite[]>();
    const previous = byDescription.get(description) ?? [];
    byDescription.set(description, [...previous, { ...site, description }]);
    byId.set(site.id, byDescription);
  }

  const baselineById = new Map<string, Set<string>>();
  for (const key of baseline) {
    const separator = key.indexOf(DUPLICATE_KEY_SEPARATOR);
    if (separator <= 0) continue;
    const id = key.slice(0, separator);
    const description = key.slice(separator + DUPLICATE_KEY_SEPARATOR.length);
    const descriptions = baselineById.get(id) ?? new Set<string>();
    descriptions.add(description);
    baselineById.set(id, descriptions);
  }

  const duplicates: OracleDuplicate[] = [];
  for (const [id, descriptions] of byId) {
    const observed = new Set(descriptions.keys());
    const known = baselineById.get(id);
    const unexpected = known
      ? [...observed].filter((description) => !known.has(description))
      : [...observed];
    if (observed.size <= 1 || (known && unexpected.length === 0)) continue;
    const conflictDescriptions = [...observed].sort();
    duplicates.push({
      id,
      descriptions: conflictDescriptions,
      sites: conflictDescriptions.flatMap((description) => descriptions.get(description) ?? []),
    });
  }

  const observedKeys = new Set<string>();
  for (const [id, descriptions] of byId) {
    for (const description of descriptions.keys())
      observedKeys.add(declarationKey(id, description));
  }
  const staleDuplicateBaseline = [...baseline].filter((key) => !observedKeys.has(key)).sort();
  duplicates.sort((a, b) => a.id.localeCompare(b.id));
  return { duplicates, staleDuplicateBaseline };
}

/** tests の file にある oracle ID を集める。走査の失敗は空の集合にせず、例外のまま返す。 */
function collectTestIds(repoRoot: string, acc: Set<string>): void {
  for (const path of listLogicalRootFiles(repoRoot, "tests", /\.ts$/)) {
    const file = readRegularFileSync(join(repoRoot, path));
    if (file.kind === "file") for (const id of oracleMatches(file.bytes.toString())) acc.add(id);
  }
}

/** test-design の宣言行だけを provenance 付きで収集する。family range / 本文再引用は除外する。 */
export function collectOracleDeclarationSites(repoRoot: string): OracleDeclarationSite[] {
  return collectDeclarationSitesUnder(repoRoot, "test-design").map(
    ({ id, path, line, description }) => ({ id, path, line, description }),
  );
}

/** 宣言 (test-design) と citation (tests) を規定パターンで収集する。derived 検証にも使う。 */
export function collectOracleIds(repoRoot: string): {
  declared: Set<string>;
  referenced: Set<string>;
  declarationSites: OracleDeclarationSite[];
  citationSites: OracleCitationSite[];
} {
  const declarationSites = collectOracleDeclarationSites(repoRoot);
  const declared = new Set(declarationSites.map((site) => site.id));
  const referenced = new Set<string>();
  collectTestIds(repoRoot, referenced);
  return {
    declared,
    referenced,
    declarationSites,
    citationSites: collectOracleCitationSites(repoRoot),
  };
}

export function loadOracleTestTraceInput(
  repoRoot: string,
  ports?: OracleTestTracePorts,
): OracleTestTraceInput {
  const { declared, referenced, declarationSites, citationSites } = collectOracleIds(repoRoot);
  const authority = ports?.authority ?? defaultOracleTraceAuthority();
  const result = authority.readText(BASELINE_JSON_PATH);
  if (!result.ok) throw new OracleTestTraceLoadError(result.reason);
  if (result.value === null) throw new OracleTestTraceLoadError("baseline_asset_missing");
  const baseline = decodeOracleBaseline(result.value);
  return {
    declared: [...declared],
    referenced,
    baseline: baseline.legacy,
    widenedBaseline: baseline.widened,
    declarationSites,
    duplicateBaseline: ORACLE_ID_DUPLICATE_BASELINE,
    citationSites,
    citationBaseline: baseline.citations,
    layerMirror: {
      mirrorSites: collectOracleMirrorSites(repoRoot),
      declarations: collectOracleMirrorDeclarations(repoRoot),
      baseline: ORACLE_LAYER_MIRROR_BASELINE,
    },
  };
}

export function oracleTestTraceMessages(r: OracleTestTraceResult, repoRoot?: string): string[] {
  const messages: string[] = [];
  if (r.orphans.length > 0) {
    messages.push(
      `oracle-test-trace — ⚠ tests 未 citation の宣言 oracle ${r.orphans.length} 件 (baseline 外): ${r.orphans.join(", ")}。${orphanRemediation(repoRoot)}`,
    );
  }
  if (r.duplicates.length > 0) {
    const ids = r.duplicates.map((duplicate) => duplicate.id).join(", ");
    messages.push(
      `oracle-test-trace — ⚠ provenance が異なる重複宣言 ${r.duplicates.length} 件: ${ids}。同一 ID を別説明へ再利用せず、既存衝突は baseline の説明集合を更新する。`,
    );
  }
  if (r.staleDuplicateBaseline.length > 0) {
    messages.push(
      `oracle-test-trace — ⚠ stale duplicate baseline ${r.staleDuplicateBaseline.length} 件: ${r.staleDuplicateBaseline.join(", ")}。解消済み行を baseline から削除する。`,
    );
  }
  if (r.undeclaredCitations.length > 0) {
    const ids = [...new Set(r.undeclaredCitations.map((site) => site.id))].sort();
    messages.push(
      `oracle-test-trace — ⚠ test-label citation が test-design 未宣言 ${ids.length} 件 (baseline 外): ${ids.join(", ")}。test-design に正確な ID 行を追加する。`,
    );
  }
  if (r.staleCitationBaseline.length > 0) {
    messages.push(
      `oracle-test-trace — ⚠ stale citation baseline ${r.staleCitationBaseline.length} 件: ${r.staleCitationBaseline.join(", ")}。解消済み行を baseline から削除する。`,
    );
  }
  messages.push(...oracleLayerMirrorMessages(r.layerMirror));
  return messages.length > 0
    ? messages
    : [
        "oracle-test-trace — OK (宣言 oracle 全件 tests citation / baseline 被覆、test-label 逆向き citation 断線 0、宣言 provenance 重複 0)",
      ];
}
