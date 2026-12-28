/**
 * 設計文書 (L6) と test-design (L7) の oracle 二重定義の検査 (Issue #1038 AC2)。
 *
 * 契約: dev/docs/design/harness/L6-function-design/oracle-layer-mirror-gate.md、
 * oracle: dev/docs/test-design/harness/L7-unit/L7-oracle-layer-mirror-gate-test-design.md
 * (`CANDIDATE-U-ODUP-001`〜`008`)。判定は文字列の等価とセル数だけで行い、類似度は使わない。
 */
import {
  collectDeclarationSitesUnder,
  normalizeDescription,
  type OracleTableSite,
} from "./oracle-declaration-table.ts";

export type OracleLayerMirrorKind = "mirror_text_diverges";

/** `docs/design` の表で先頭セルが oracle ID の行 (mirror 行)。cells は先頭セル (ID) を含む。 */
export interface OracleMirrorSite {
  id: string;
  path: string;
  line: number;
  cells: readonly string[];
}

/** `docs/test-design` の宣言 site。target は ID の次のセル (対象の欄)。 */
export interface OracleMirrorDeclaration {
  id: string;
  path: string;
  line: number;
  target: string;
}

export interface OracleLayerMirrorInput {
  mirrorSites: readonly OracleMirrorSite[];
  declarations: readonly OracleMirrorDeclaration[];
  baseline: ReadonlySet<string>;
}

export interface OracleLayerMirrorViolation {
  id: string;
  kind: OracleLayerMirrorKind;
  l6: { path: string; line: number };
  l7: { path: string; line: number };
}

export interface OracleLayerMirrorResult {
  violations: OracleLayerMirrorViolation[];
  staleBaseline: string[];
  ok: boolean;
}

const REFERENCE_FORM = "正本: L7";

function byLocation(a: { path: string; line: number }, b: { path: string; line: number }): number {
  return a.path.localeCompare(b.path) || a.line - b.line;
}

function diverges(site: OracleMirrorSite, targets: readonly string[]): boolean {
  // 3 つ目以降は、空文字 (空白だけ) でない限り追加内容として拒否する。
  if (site.cells.slice(2).some((cell) => normalizeDescription(cell) !== "")) return true;
  const second = normalizeDescription(site.cells[1] ?? "");
  return second !== REFERENCE_FORM && !targets.includes(second);
}

/** 純粋関数。baseline 外の違反と、解消済みなのに残る baseline (stale) を返す。 */
export function analyzeOracleLayerMirror(input: OracleLayerMirrorInput): OracleLayerMirrorResult {
  const declarationsById = new Map<string, OracleMirrorDeclaration[]>();
  for (const declaration of input.declarations) {
    const group = declarationsById.get(declaration.id) ?? [];
    group.push({ ...declaration, target: normalizeDescription(declaration.target) });
    declarationsById.set(declaration.id, group);
  }
  const offending = new Set<string>();
  const violations: OracleLayerMirrorViolation[] = [];
  for (const site of [...input.mirrorSites].sort(byLocation)) {
    const declared = (declarationsById.get(site.id) ?? []).sort(byLocation);
    // L7 に宣言が無い行は本検査の対象外 (既存の宣言・引用の検査が扱う)。
    if (declared.length === 0) continue;
    if (
      !diverges(
        site,
        declared.map((entry) => entry.target),
      )
    )
      continue;
    offending.add(site.id);
    if (input.baseline.has(site.id)) continue;
    violations.push({
      id: site.id,
      kind: "mirror_text_diverges",
      l6: { path: site.path, line: site.line },
      l7: { path: declared[0].path, line: declared[0].line },
    });
  }
  const staleBaseline = [...input.baseline].filter((id) => !offending.has(id)).sort();
  return {
    violations,
    staleBaseline,
    ok: violations.length === 0 && staleBaseline.length === 0,
  };
}

function toMirrorSite(site: OracleTableSite): OracleMirrorSite {
  return { id: site.id, path: site.path, line: site.line, cells: site.cells.map((c) => c.trim()) };
}

/** `docs/design` の表の先頭セルが oracle ID の行を返す。code block 内の行と再引用は返さない。 */
export function collectOracleMirrorSites(repoRoot: string): OracleMirrorSite[] {
  return collectDeclarationSitesUnder(repoRoot, "design", {
    includeCandidate: true,
    skipFences: true,
  })
    .filter((site) => site.idCellIndex === 0)
    .map(toMirrorSite);
}

/** `docs/test-design` の宣言 site を、接頭辞付き ID のまま対象の欄とともに返す。 */
export function collectOracleMirrorDeclarations(repoRoot: string): OracleMirrorDeclaration[] {
  return collectDeclarationSitesUnder(repoRoot, "test-design", {
    includeCandidate: true,
    skipFences: true,
  }).map((site) => ({
    id: site.id,
    path: site.path,
    line: site.line,
    target: site.cells[site.idCellIndex + 1] ?? "",
  }));
}

export function oracleLayerMirrorMessages(result: OracleLayerMirrorResult): string[] {
  const messages: string[] = [];
  if (result.violations.length > 0) {
    const detail = result.violations
      .map((v) => `${v.id} (L6 ${v.l6.path}:${v.l6.line} / L7 ${v.l7.path}:${v.l7.line})`)
      .join(", ");
    messages.push(
      `oracle-test-trace — ⚠ L6 と L7 の oracle 二重定義 (${result.violations[0].kind}) ${result.violations.length} 件: ${detail}。L6 は ID と「${REFERENCE_FORM}」または L7 の対象欄と同じ文字列だけを書く。`,
    );
  }
  if (result.staleBaseline.length > 0) {
    messages.push(
      `oracle-test-trace — ⚠ stale layer-mirror baseline ${result.staleBaseline.length} 件: ${result.staleBaseline.join(", ")}。解消済み ID を ORACLE_LAYER_MIRROR_BASELINE から削除する。`,
    );
  }
  return messages;
}
