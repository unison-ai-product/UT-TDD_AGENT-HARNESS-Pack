/**
 * docs の markdown 表から oracle ID の宣言 site を集める共有 collector。
 *
 * `oracle-test-trace` の宣言収集 (docs/test-design) と、二重定義の検査 (docs/design の mirror 行、
 * Issue #1038 AC2) が同じ列の読み方を使うために切り出した。収集を二重に実装しない。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { listDualRootDocPaths } from "../shared/dual-root-docs.ts";

/**
 * oracle ID パターン (`U-RELGRAPH-001` / `ST-DATA-01` / `U-RVGHA-D3C-001` 等)。
 *
 * prefix は U / IT / ST / P / M、番号は 2〜3 桁、名前部は `-` 区切りの多 segment を許す。
 * **token 境界は左右対称** (`(?<![A-Z0-9-])` / `(?![A-Z0-9-])`): 左が無いと `CANDIDATE-M-SP-002`
 * から `M-SP-002` を抜き出し (PLAN-L7-480 契約 1、main に該当 8 件が実在)、右が `\b` のままだと
 * `U-VTRIG-005-L7` から `U-VTRIG-005` を部分抽出する (blind review PR #263 Minor 1)。
 * `CANDIDATE-*` を一致させないのは仕様である — 未実装 oracle を宣言する正規表記であり、
 * citation を要求しない (dev/docs/test-design/harness/L7-unit/L7-unit-test-design.md の CANDIDATE 節)。
 */
export const ORACLE_ID =
  /(?<![A-Z0-9-])(?:U|IT|ST|P|M)-[A-Z0-9]+(?:-[A-Z0-9]+)*-[0-9]{2,3}(?![A-Z0-9-])/g;

export interface OracleDeclarationSite {
  id: string;
  path: string;
  line: number;
  description: string;
}

/**
 * 既知の「候補/概要表 → confirmed/freeze 表」の構造的再掲だけを折り畳む。
 * 見出し名ではなく列スキーマで認識するため、見出しの改名で検出範囲が変わらない。
 */
type DeclarationMirror =
  | { kind: "it-case"; role: "summary" | "canonical" }
  | { kind: "resource-kernel"; role: "summary" | "canonical" }
  | { kind: "system-oracle"; role: "canonical" };

/** 宣言 site に、表の行の全セルと ID セルの位置を足したもの (二重定義の検査が使う)。 */
export interface OracleTableSite extends OracleDeclarationSite {
  cells: readonly string[];
  idCellIndex: number;
}

interface RawOracleDeclarationSite extends OracleTableSite {
  mirror: DeclarationMirror | null;
}

/** 既定は旧来の挙動 (CANDIDATE を宣言に数えず、code block も区別しない)。 */
export interface OracleTableReadOptions {
  /** `CANDIDATE-` 付きの ID も宣言として読む。ID は接頭辞付きの文字列のまま返す。 */
  includeCandidate?: boolean;
  /** code block (```) の内側の行を読まない。 */
  skipFences?: boolean;
}

const CANDIDATE_PREFIX = "CANDIDATE-";

export function normalizeDescription(description: string): string {
  return description.replace(/\s+/g, " ").trim();
}

export function oracleMatches(text: string): string[] {
  ORACLE_ID.lastIndex = 0;
  return [...text.matchAll(ORACLE_ID)].map((match) => match[0]);
}

function markdownCells(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("|") || !trimmed.endsWith("|")) return null;
  return trimmed
    .slice(1, -1)
    .split("|")
    .map((cell) => cell.trim());
}

function normalizedHeaderCells(headers: readonly string[]): string[] {
  return headers.map((header) =>
    header.replace(/`/g, "").replace(/\s+/g, " ").trim().toLowerCase(),
  );
}

function declarationMirror(headers: readonly string[]): DeclarationMirror | null {
  const normalized = normalizedHeaderCells(headers);
  const has = (value: string): boolean => normalized.some((header) => header === value);
  const hasContaining = (value: string): boolean =>
    normalized.some((header) => header.includes(value));

  // L8 candidate skeleton and §5 GWT table. The schema, not the heading, is the contract.
  if (
    hasContaining("it-id") &&
    (has("検証対象") || has("対象") || has("source contract")) &&
    (has("シナリオ") || has("scenario"))
  ) {
    return { kind: "it-case", role: "summary" };
  }
  if (has("it-id") && has("given") && has("when") && has("then")) {
    return { kind: "it-case", role: "canonical" };
  }

  // L9 system-oracle matrix pairs an ST oracle with its AC contract in one cell.
  if (
    has("st-id / ac") &&
    has("system fixture / fault") &&
    (has("positive expected") || hasContaining("正oracle")) &&
    (has("negative expected") || hasContaining("負oracle"))
  ) {
    return { kind: "system-oracle", role: "canonical" };
  }

  // Resource Kernel overview and its freeze-attribute table.
  if (has("id") && has("boundary / fault injection") && has("expected")) {
    return { kind: "resource-kernel", role: "summary" };
  }
  if (
    has("id") &&
    has("lane") &&
    hasContaining("対象os") &&
    has("fixture") &&
    hasContaining("観測点") &&
    has("negative expected") &&
    hasContaining("created count")
  ) {
    return { kind: "resource-kernel", role: "canonical" };
  }
  return null;
}

function isMarkdownSeparatorRow(line: string): boolean {
  const cells = markdownCells(line);
  return cells !== null && cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/u.test(cell));
}

/** code fence の開始行。char と長さで閉じ行を照合する (CommonMark)。 */
interface FenceMarker {
  char: string;
  length: number;
}

function fenceMarker(line: string): FenceMarker | null {
  const match = /^\s*(`{3,}|~{3,})(.*)$/u.exec(line);
  if (!match) return null;
  // backtick fence の info string には backtick を含められない (含むならインライン code)。
  if (match[1].startsWith("`") && match[2].includes("`")) return null;
  return { char: match[1][0], length: match[1].length };
}

/** 閉じ行は開き行と同じ文字で、同じ長さ以上の fence のみ。後ろに余計な文字は置けない。 */
function closesFence(line: string, open: FenceMarker): boolean {
  const match = /^\s*(`{3,}|~{3,})\s*$/u.exec(line);
  return match !== null && match[1][0] === open.char && match[1].length >= open.length;
}

function collectDeclarationSitesFromFile(
  fullPath: string,
  relativePath: string,
  options: OracleTableReadOptions = {},
): RawOracleDeclarationSite[] {
  const lines = readFileSync(fullPath, "utf8").split(/\r?\n/);
  const sites: RawOracleDeclarationSite[] = [];
  let tableHeaders: string[] | null = null;
  let openFence: FenceMarker | null = null;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (options.skipFences) {
      if (openFence !== null) {
        if (closesFence(line, openFence)) openFence = null;
        tableHeaders = null;
        continue;
      }
      const opening = fenceMarker(line);
      if (opening !== null) {
        openFence = opening;
        tableHeaders = null;
        continue;
      }
    }
    if (/^#{1,6}\s/u.test(line)) {
      tableHeaders = null;
      continue;
    }
    const cells = markdownCells(line);
    if (!cells) {
      tableHeaders = null;
      continue;
    }
    if (isMarkdownSeparatorRow(line)) continue;
    if (isMarkdownSeparatorRow(lines[index + 1] ?? "")) {
      tableHeaders = cells;
      continue;
    }
    const mirror = declarationMirror(tableHeaders ?? []);
    const idCells = cells.flatMap((cell, cellIndex) => {
      const plain = cell.replace(/`/g, "").trim();
      const candidate = options.includeCandidate === true && plain.startsWith(CANDIDATE_PREFIX);
      const normalized = candidate ? plain.slice(CANDIDATE_PREFIX.length) : plain;
      const matches = oracleMatches(candidate ? normalized : cell);
      const systemOraclePair =
        mirror?.kind === "system-oracle" && cellIndex === 0
          ? normalized.match(
              /^(ST-([A-Z0-9]+-[0-9]{2,3}))\s*\/\s*AC-\2(?:\s+\*\*DEFERRED\*\*)?$/u,
            )?.[1]
          : undefined;
      return matches.length === 1 && (normalized === matches[0] || systemOraclePair === matches[0])
        ? [{ cellIndex, id: candidate ? `${CANDIDATE_PREFIX}${matches[0]}` : matches[0] }]
        : [];
    });
    if (idCells.length === 0) continue;
    const description = normalizeDescription(
      cells
        .filter((_, cellIndex) => !idCells.some((entry) => entry.cellIndex === cellIndex))
        .map((cell) => cell.trim())
        .filter(Boolean)
        .join(" | "),
    );
    for (const { id, cellIndex } of idCells) {
      sites.push({
        id,
        path: relativePath,
        line: index + 1,
        description,
        cells,
        idCellIndex: cellIndex,
        mirror,
      });
    }
  }
  return sites;
}

function selectCanonicalDeclarationSites(
  sites: readonly RawOracleDeclarationSite[],
): OracleTableSite[] {
  const byIdAndPath = new Map<string, RawOracleDeclarationSite[]>();
  for (const site of sites) {
    const key = `${site.path}\t${site.id}`;
    const group = byIdAndPath.get(key) ?? [];
    group.push(site);
    byIdAndPath.set(key, group);
  }
  const selected: OracleTableSite[] = [];
  for (const group of byIdAndPath.values()) {
    const canonicalMirrors = group.filter((site) => site.mirror?.role === "canonical");
    const summaryMirrors = group.filter((site) => site.mirror?.role === "summary");
    const mirrorKinds = new Set(group.flatMap((site) => (site.mirror ? [site.mirror.kind] : [])));
    const hasStructuralMirror =
      canonicalMirrors.length > 0 && summaryMirrors.length > 0 && mirrorKinds.size === 1;
    const retained =
      hasStructuralMirror && summaryMirrors.length === 1
        ? group.filter((site) => site.mirror?.role !== "summary")
        : group;
    selected.push(...retained.map(({ mirror: _mirror, ...site }) => site));
  }
  return selected;
}

const DECLARATION_ROOTS = { design: "docs/design", "test-design": "docs/test-design" } as const;

/** `docs/<subdir>` 配下の .md から宣言行を provenance 付きで集める。 */
export function collectDeclarationSitesUnder(
  repoRoot: string,
  subdir: "design" | "test-design",
  options: OracleTableReadOptions = {},
): OracleTableSite[] {
  const sites: RawOracleDeclarationSite[] = [];
  // 旧配置と #2237 の新配置 (dev/docs/...) の両 root を読む。文書 ID で重複を除く。
  for (const relativePath of listDualRootDocPaths(repoRoot, [DECLARATION_ROOTS[subdir]], /\.md$/)) {
    sites.push(
      ...collectDeclarationSitesFromFile(join(repoRoot, relativePath), relativePath, options),
    );
  }
  return selectCanonicalDeclarationSites(sites);
}
