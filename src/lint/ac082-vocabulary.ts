import type { OldVocabAllowedFile } from "./ac082-allowed-files.ts";
import { OLD_VOCAB_ALLOWED_FILES, validateOldVocabAllowedFiles } from "./ac082-allowed-files.ts";
import {
  hasHeaderNote,
  isConsumerPathCell,
  isLayerNamePosition,
  isPastRecordPath,
  maskTransitionalPaths,
  sourceNameRanges,
  type TextRange,
} from "./ac082-boundaries.ts";

export { OLD_VOCAB_ALLOWED_FILES, type OldVocabAllowedFile } from "./ac082-allowed-files.ts";

export interface Ac082LayerRegistry {
  layers: { layer: string; name: string; v31_layers: string[] }[];
  retired_layers: { v31_layer: string; name: string }[];
}

export interface Ac082TextFile {
  path: string;
  text: string;
}

export interface Ac082VocabularyHit {
  path: string;
  line: number;
  column: number;
  layer?: string;
  term: string;
  kind: "paired" | "standalone";
}

export type Ac082VocabularyResult =
  | {
      ok: true;
      violations: Ac082VocabularyHit[];
      allowed: {
        v31: number;
        allowed_file: number;
        source_name: number;
        transitional_path: number;
        consumer_path: number;
        duplicate_exclusion: string[];
      };
      allowedByFile: Record<string, number>;
      headerMissing: string[];
      overlaps: string[];
      srcCount: number;
      auditCount: number;
      evidenceCount: number;
      recordCount: number;
      code?: never;
      detail?: never;
    }
  | {
      ok: false;
      code: "vocabulary_invalid";
      detail: string[];
      violations?: never;
      allowed?: never;
      allowedByFile?: never;
      headerMissing?: never;
      overlaps?: never;
      srcCount?: never;
      auditCount?: never;
      evidenceCount?: never;
      recordCount?: never;
    };

// v3.1 terminology absent from the frozen layer registry. Keep this list in sync
// with L6 target-placement-registry.md §7.1 (table A).
export const V31_LAYER_TERMS: Readonly<Record<string, readonly string[]>> = {
  L7: ["実装", "implementation"],
  L8: ["結合テスト", "結合", "integration"],
  L9: ["総合テスト", "総合", "system"],
  L10: ["UX 磨き", "UX磨き", "磨き", "UX"],
  L11: ["総合レビュー", "UAT", "trace", "トレース"],
  L12: ["デプロイ", "deploy"],
};

// Short aliases are paired with the canonical names from the layer registry.
export const V4_LAYER_ALIASES: Readonly<Record<string, readonly string[]>> = {
  L7: ["単体", "unit"],
  L8: ["仕様書", "as-built"],
  L9: ["結合", "integration"],
  L10: ["システム", "system"],
  L11: ["UX"],
  L12: ["受入", "UAT", "acceptance"],
  L13: ["post-deploy"],
  L14: ["operational"],
};

const V4_LAYER_NAMES: Readonly<Record<string, string>> = {
  L7: "単体テスト",
  L8: "仕様書作成 (as-built)",
  L9: "結合テスト",
  L10: "システムテスト",
  L11: "UX 検証",
  L12: "受入 (UAT を含む)",
  L13: "デプロイ後検証",
  L14: "運用検証",
};

export const V31_LAYER_STANDALONE_TERMS: readonly string[] = [
  "総合テスト",
  "UX 磨き",
  "UX磨き",
  "総合レビュー",
  "デプロイ + 受入",
  "デプロイ+受入",
];

const byteCompare = (a: string, b: string): number =>
  Buffer.compare(Buffer.from(a), Buffer.from(b));
const isAscii = (value: string): boolean =>
  [...value].every((character) => character.charCodeAt(0) <= 127);
const norm = (value: string): string => (isAscii(value) ? value.toLowerCase() : value);
const DELIMITERS = "\\s\\u3000\\-_:：(（「\\[\\/・";

function asStringList(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((v) => typeof v === "string") ? value : undefined;
}

function vocabulary(
  registry: Ac082LayerRegistry,
  oldTerms: Readonly<Record<string, readonly string[]>> = V31_LAYER_TERMS,
  standaloneTerms: readonly string[] = V31_LAYER_STANDALONE_TERMS,
): {
  old: Map<string, string[]>;
  fresh: Map<string, string[]>;
  standalone: string[];
  errors: string[];
} {
  const errors: string[] = [];
  const rows = registry?.layers;
  const retired = registry?.retired_layers;
  if (!Array.isArray(rows) || !Array.isArray(retired)) {
    return {
      old: new Map(),
      fresh: new Map(),
      standalone: [],
      errors: ["registry.layers and retired_layers must be arrays"],
    };
  }
  const fresh = new Map<string, string[]>();
  for (const row of rows) {
    if (!row || typeof row.layer !== "string" || typeof row.name !== "string") {
      errors.push("registry layer requires string layer and name");
      continue;
    }
    if (V4_LAYER_NAMES[row.layer] !== row.name) {
      errors.push(`v4 layer name mismatch for ${row.layer}`);
    }
    fresh.set(row.layer, [row.name, ...(V4_LAYER_ALIASES[row.layer] ?? [])]);
  }
  const edges = new Map<string, string[]>();
  for (const row of rows) {
    const links = asStringList(row.v31_layers);
    if (!links) {
      errors.push(`registry ${row.layer} v31_layers must be a string array`);
      continue;
    }
    for (const oldLayer of links) {
      if (oldLayer !== row.layer) edges.set(oldLayer, [...(edges.get(oldLayer) ?? []), row.layer]);
    }
  }
  const keys = Object.keys(oldTerms);
  for (const key of [...edges.keys(), ...retired.map((r) => r?.v31_layer)]) {
    if (typeof key !== "string" || !keys.includes(key))
      errors.push(`missing old vocabulary for ${String(key)}`);
  }
  const old = new Map<string, string[]>();
  for (const key of keys) {
    const terms = oldTerms[key];
    if (!terms.length) errors.push(`empty old vocabulary for ${key}`);
    const values = [...terms];
    for (const target of edges.get(key) ?? []) values.push(...(fresh.get(target) ?? []));
    old.set(key, [...new Set(values)]);
    if (values.some((v) => fresh.get(key)?.some((n) => norm(v) === norm(n))))
      errors.push(`old and new vocabulary overlap for ${key}`);
  }
  const standalone = [...new Set(standaloneTerms)];
  for (const term of standalone) {
    if ([...fresh.values()].flat().some((name) => norm(name).includes(norm(term)))) {
      errors.push(`standalone term overlaps v4 vocabulary: ${term}`);
    }
  }
  if (fresh.size !== rows.length || Object.keys(V4_LAYER_ALIASES).length !== fresh.size) {
    errors.push("v4 alias layer set must match registry layer set");
  }
  for (const row of rows) {
    if (!V4_LAYER_ALIASES[row.layer]) errors.push(`missing v4 aliases for ${row.layer}`);
  }
  return { old, fresh, standalone, errors: [...new Set(errors)].sort() };
}

function inPath(path: string, prefix: string): boolean {
  const normalized = prefix.endsWith("/") ? prefix.slice(0, -1) : prefix;
  return path === normalized || path.startsWith(`${normalized}/`);
}

function inScope(path: string, transitional: readonly string[]): boolean {
  return (
    (path.startsWith("product/") || path.startsWith("dev/")) &&
    !path.startsWith("dev/docs/archive/") &&
    !path.startsWith("docs/governance/candidates/v4-roadmap/migration/") &&
    !transitional.some((prefix) => inPath(path, prefix))
  );
}

function isMigrationEvidence(path: string): boolean {
  return inPath(path, "docs/governance/candidates/v4-roadmap/migration");
}

function termAt(text: string, start: number, term: string): boolean {
  const ascii = isAscii(term);
  const candidate = text.slice(start, start + term.length);
  const matches = ascii ? candidate.toLowerCase() === term.toLowerCase() : candidate === term;
  if (!matches) return false;
  if (!ascii) return true;
  return (
    !/[A-Za-z0-9]/.test(text[start - 1] ?? "") &&
    !/[A-Za-z0-9]/.test(text[start + term.length] ?? "")
  );
}

function occurrences(text: string, term: string): number[] {
  const result: number[] = [];
  for (let i = 0; i <= text.length - term.length; i++) if (termAt(text, i, term)) result.push(i);
  return result;
}

interface UnitHitsInput {
  path: string;
  line: number;
  offset: number;
  text: string;
  old: ReadonlyMap<string, readonly string[]>;
  standalone: readonly string[];
}

interface LayerToken {
  layer: string;
  start: number;
}

/** 前置の形 (token、区切り、語)。`after` は区切りの直後の位置。当たれば語の開始位置。 */
function followingTermStart(text: string, after: LayerToken, term: string): number | undefined {
  const { layer, start } = after;
  const matched =
    termAt(text.slice(start), 0, term) &&
    isLayerNamePosition(layer, text, { start, end: start + term.length, form: "after-token" });
  return matched ? start : undefined;
}

/** 後置の形 (語、区切り、token)。当たれば語の開始位置。 */
function precedingTermStart(text: string, token: LayerToken, term: string): number | undefined {
  const previousToken = text.slice(0, token.start).search(/L\d+(?!\d)(?!.*L\d+(?!\d))/);
  const previousTokenEnd =
    previousToken < 0
      ? 0
      : previousToken + (text.slice(previousToken).match(/^L\d+/)?.[0].length ?? 0);
  const before = text.slice(previousTokenEnd, token.start);
  const leftTrim = before.replace(
    new RegExp(`[${DELIMITERS}]{0,3}(?:の[${DELIMITERS}]{0,3})?$`),
    "",
  );
  const offset = leftTrim.length - term.length;
  const start = previousTokenEnd + offset;
  const matched =
    offset >= 0 &&
    termAt(leftTrim, offset, term) &&
    isLayerNamePosition(token.layer, text, {
      start,
      end: start + term.length,
      form: "before-token",
    });
  return matched ? start : undefined;
}

function findUnitHits(input: UnitHitsInput): Ac082VocabularyHit[] {
  const hits: Ac082VocabularyHit[] = [];
  const tokenPattern = /(^|[^A-Za-z0-9_.-])(L\d+)(?!\d)/g;
  for (const match of input.text.matchAll(tokenPattern)) {
    const layer = match[2];
    const tokenStart = (match.index ?? 0) + match[1].length;
    if (tokenStart > 0 && /[A-Za-z0-9_.-]/.test(input.text[tokenStart - 1])) continue;
    const tail = input.text.slice(tokenStart + layer.length);
    const separator =
      new RegExp(`^[${DELIMITERS}]{0,3}(?:の[${DELIMITERS}]{0,3})?`).exec(tail)?.[0] ?? "";
    if (tail.slice(separator.length).match(/^L\d+/)) continue;
    const after = { layer, start: tokenStart + layer.length + separator.length };
    for (const term of input.old.get(layer) ?? []) {
      const starts = [
        followingTermStart(input.text, after, term),
        precedingTermStart(input.text, { layer, start: tokenStart }, term),
      ];
      for (const start of starts.filter((value) => value !== undefined)) {
        hits.push({
          path: input.path,
          line: input.line,
          column: input.offset + start + 1,
          layer,
          term,
          kind: "paired",
        });
      }
    }
  }
  for (const term of input.standalone) {
    for (const offset of occurrences(input.text, term)) {
      if (!hits.some((hit) => hit.kind === "paired" && hit.column - 1 === input.offset + offset)) {
        hits.push({
          path: input.path,
          line: input.line,
          column: input.offset + offset + 1,
          term,
          kind: "standalone",
        });
      }
    }
  }
  const compact = new Map<string, Ac082VocabularyHit>();
  for (const hit of hits) {
    const key =
      hit.kind === "paired"
        ? `${hit.kind}:${hit.layer}:${hit.line}:${hit.column}`
        : `${hit.kind}:${hit.line}:${hit.column}:${hit.term}`;
    const prior = compact.get(key);
    if (!prior || hit.term.length > prior.term.length) compact.set(key, hit);
  }
  return [...compact.values()];
}

interface TextUnitHits {
  hits: Ac082VocabularyHit[];
  /** 経過措置の path の文字列の中で当たった件数 (照合から外した分)。 */
  transitionalPath: number;
  citesV31: boolean;
  /** 導入先へ届く名前だけを持つセル (§2.4 の 5)。 */
  consumerPath: boolean;
  /** その行の移植元の名前の範囲。 */
  sourceNames: readonly TextRange[];
}

function findTextHits(
  { path, text }: Ac082TextFile,
  terms: Pick<UnitHitsInput, "old" | "standalone">,
  transitional: readonly string[],
): TextUnitHits[] {
  const groups: TextUnitHits[] = [];
  const lines = text.split(/\r?\n/);
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const raw = lines[lineIndex];
    const isTableRow = raw.startsWith("|");
    const units = isTableRow ? raw.split("|").slice(1, raw.endsWith("|") ? -1 : undefined) : [raw];
    let nextOffset = isTableRow ? 1 : 0;
    const cells = units.map((unit) => {
      const cell = { text: unit, offset: nextOffset };
      nextOffset += unit.length + 1;
      return cell;
    });
    const sourceNames = sourceNameRanges(raw, isTableRow ? cells : undefined);
    for (const [cell, { text: unit, offset }] of cells.entries()) {
      const scan = (value: string) =>
        findUnitHits({ path, line: lineIndex + 1, offset, text: value, ...terms });
      const { text: visible, masked } = maskTransitionalPaths(unit, transitional);
      groups.push({
        hits: scan(visible),
        transitionalPath: masked.reduce((sum, value) => sum + scan(value).length, 0),
        citesV31: /v3\.1/i.test(unit),
        consumerPath: isConsumerPathCell({ path, lines }, { line: lineIndex, cell }),
        sourceNames,
      });
    }
  }
  return groups;
}

/** 番号との組は、名前の範囲の中でも許容にしない (§2.4 の 3)。 */
function isSourceName(hit: Ac082VocabularyHit, ranges: readonly TextRange[]): boolean {
  const start = hit.column - 1;
  return (
    hit.kind === "standalone" &&
    ranges.some((range) => range.start <= start && start + hit.term.length <= range.end)
  );
}

function resolveAuditPath(path: string, aliases: readonly { from: string; to: string }[]): string {
  const alias = aliases
    .filter(({ from }) => inPath(path, from))
    .sort((a, b) => b.from.length - a.from.length || byteCompare(a.from, b.from))[0];
  return alias
    ? `${alias.to.replace(/\/$/, "")}${path.slice(alias.from.replace(/\/$/, "").length)}`
    : path;
}

interface Tally {
  allowed: Extract<Ac082VocabularyResult, { ok: true }>["allowed"];
  allowedByFile: Record<string, number>;
  violations: Ac082VocabularyHit[];
  recordCounts: Record<"audit" | "evidence" | "past", number>;
  srcCount: number;
}

interface TalliedFile {
  path: string;
  recordKind: keyof Tally["recordCounts"] | undefined;
  src: boolean;
  allowedRow: OldVocabAllowedFile | undefined;
  noteMissing: boolean;
}

function emptyTally(allowedFiles: readonly OldVocabAllowedFile[], overlaps: string[]): Tally {
  return {
    allowed: {
      v31: 0,
      allowed_file: 0,
      source_name: 0,
      transitional_path: 0,
      consumer_path: 0,
      duplicate_exclusion: overlaps,
    },
    allowedByFile: Object.fromEntries(allowedFiles.map(({ path }) => [path, 0])),
    violations: [],
    recordCounts: { audit: 0, evidence: 0, past: 0 },
    srcCount: 0,
  };
}

/** 1 file の当たりを、記録・許容・src・違反のどれかに数える。 */
function tallyFileHits(totals: Tally, groups: readonly TextUnitHits[], file: TalliedFile): void {
  const { allowed } = totals;
  for (const group of groups) {
    const { hits, transitionalPath } = group;
    if (file.recordKind) {
      totals.recordCounts[file.recordKind] += hits.length + transitionalPath;
      continue;
    }
    allowed.transitional_path += transitionalPath;
    // 注記の無い file では、行の引用も含めて当たりをすべて違反にする (fail-close)。
    if (file.noteMissing) totals.violations.push(...hits);
    else if (group.citesV31) allowed.v31 += hits.length;
    else if (group.consumerPath) allowed.consumer_path += hits.length;
    else if (file.allowedRow) {
      allowed.allowed_file += hits.length;
      totals.allowedByFile[file.path] += hits.length;
    } else if (file.src) totals.srcCount += hits.length;
    else {
      const named = hits.filter((hit) => isSourceName(hit, group.sourceNames));
      allowed.source_name += named.length;
      totals.violations.push(...hits.filter((hit) => !named.includes(hit)));
    }
  }
}

/** Check old v3.1 layer vocabulary against the frozen vmodel registry. */
export function findOldLayerVocabulary(input: {
  registry: Ac082LayerRegistry;
  transitional?: readonly (string | { path: string })[];
  allowedFiles?: readonly OldVocabAllowedFile[];
  /** Frozen old→new path mappings, when auditing the pre-switch tree. */
  pathAliases?: readonly { from: string; to: string }[];
  /** Test seam for the frozen vocabulary integrity oracle. */
  vocabulary?: {
    oldTerms?: Readonly<Record<string, readonly string[]>>;
    standaloneTerms?: readonly string[];
  };
  files: readonly Ac082TextFile[];
}): Ac082VocabularyResult {
  const v = vocabulary(
    input.registry,
    input.vocabulary?.oldTerms,
    input.vocabulary?.standaloneTerms,
  );
  const allowedFiles = input.allowedFiles ?? OLD_VOCAB_ALLOWED_FILES;
  const validationErrors = [...v.errors, ...validateOldVocabAllowedFiles(allowedFiles)].sort(
    byteCompare,
  );
  if (validationErrors.length)
    return { ok: false, code: "vocabulary_invalid", detail: validationErrors };
  const transitional = (input.transitional ?? []).map((row) =>
    typeof row === "string" ? row : row.path,
  );
  const allowedByPath = new Map(allowedFiles.map((row) => [row.path, row]));
  const duplicateExclusion = allowedFiles
    .map(({ path }) => path)
    .filter((path) => transitional.some((p) => inPath(path, p)))
    .sort(byteCompare);
  const overlaps = duplicateExclusion;
  const totals = emptyTally(allowedFiles, overlaps);
  const headerMissing: string[] = [];
  const files = [...input.files].sort((a, b) => byteCompare(a.path, b.path));
  for (const file of files) {
    const path = resolveAuditPath(file.path, input.pathAliases ?? []);
    // A physical evidence path remains excluded even when a move alias maps it
    // under the otherwise-scanned dev/docs tree.
    if (isMigrationEvidence(file.path) || isMigrationEvidence(path)) continue;
    const src = path.startsWith("src/");
    const audit = inPath(file.path, ".ut-tdd/audit") || inPath(path, "dev/.ut-tdd/audit");
    const evidence = inPath(file.path, ".ut-tdd/evidence") || inPath(path, "dev/.ut-tdd/evidence");
    const record = audit || evidence || isPastRecordPath(path);
    const state = inPath(path, ".ut-tdd/state");
    if (!src && !record && !state && !inScope(path, transitional)) continue;
    const allowedRow = transitional.some((p) => inPath(path, p))
      ? undefined
      : allowedByPath.get(path);
    const noteMissing = allowedRow?.requiresHeaderNote === true && !hasHeaderNote(file.text);
    if (noteMissing) headerMissing.push(path);
    const groups = findTextHits({ path, text: file.text }, v, transitional);
    const recordKind = audit ? "audit" : evidence ? "evidence" : record ? "past" : undefined;
    tallyFileHits(totals, groups, { path, recordKind, src, allowedRow, noteMissing });
  }
  const { allowed, allowedByFile, violations, srcCount, recordCounts } = totals;
  violations.sort((a, b) => byteCompare(a.path, b.path) || a.line - b.line || a.column - b.column);
  return {
    ok: true,
    violations,
    allowed,
    allowedByFile,
    headerMissing,
    overlaps,
    srcCount,
    auditCount: recordCounts.audit,
    evidenceCount: recordCounts.evidence,
    recordCount: recordCounts.audit + recordCounts.evidence + recordCounts.past,
  };
}
