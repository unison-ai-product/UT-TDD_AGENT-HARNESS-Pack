/**
 * UTV4-FR-002 / UTV4-AC-003 (Issue #770): 工程 × 役割の RACI 表の A 数 lint (純関数)。
 * 契約: dev/docs/design/harness/L6-function-design/raci-table-lint.md §2〜§3。
 * 表は最初の markdown 表。file を読まず、cell の値の意味 (role の実在) は判定しない。
 */

export type RaciFindingCode =
  | "raci.table_missing"
  | "raci.row_a_zero"
  | "raci.row_a_multiple"
  | "raci.column_unknown"
  | "raci.column_missing"
  | "raci.gate_missing"
  | "raci.gate_duplicate"
  | "raci.cell_invalid";

export interface RaciFinding {
  /** 行の工程名。表の欠落は `-`、gate 単位の finding は gate ID。 */
  process: string;
  code: RaciFindingCode;
}

export interface RaciRow {
  process: string;
  /** 役割の列の cell (工程名の列を除く)。 */
  cells: string[];
}

export interface RaciTable {
  /** 見出し行の全列 (先頭は工程名の列)。 */
  columns: string[];
  rows: RaciRow[];
}

export interface RaciTableResult {
  ok: boolean;
  findings: RaciFinding[];
}

const ROLE_COLUMNS: readonly string[] = [
  "po",
  "pm",
  "tl",
  "se",
  "aim",
  "qa",
  "uiux",
  "control",
  "worker",
  "reviewer",
];
const CELL_TOKENS: ReadonlySet<string> = new Set(["R", "A", "C", "I"]);
const REQUIRED_GATES: readonly string[] = [
  "G0.5",
  ...Array.from({ length: 14 }, (_, i) => `G${i + 1}`),
];
const GATE_PREFIX = /^G(\d+(?:\.\d+)?)(?:-G(\d+))?(?=\s|$)/;

function isTableRow(line: string): boolean {
  return line.trim().startsWith("|");
}

function isDividerRow(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.startsWith("|") && /^[|\s:-]+$/.test(trimmed) && trimmed.includes("---");
}

function splitRow(line: string): string[] {
  const inner = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return inner.split("|").map((cell) => cell.trim());
}

/** 行頭の空白幅を CommonMark 流に数える (tab は次の 4 の倍数桁まで進む)。 */
function indentWidth(line: string): number {
  let width = 0;
  for (const ch of line) {
    if (ch === " ") width += 1;
    else if (ch === "\t") width += 4 - (width % 4);
    else break;
  }
  return width;
}

/** 最初の markdown 表を読む。表が無ければ null。 */
export function parseRaciTable(text: string): RaciTable | null {
  const lines = text.split(/\r?\n/);
  let fence: { char: string; length: number } | null = null;
  for (let i = 0; i + 1 < lines.length; i += 1) {
    const run = indentWidth(lines[i]) < 4 ? /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(lines[i]) : null;
    if (fence === null && run !== null && !(run[1][0] === "`" && run[2].includes("`"))) {
      fence = { char: run[1][0], length: run[1].length };
      continue;
    }
    if (fence !== null) {
      const closes =
        run !== null &&
        run[1][0] === fence.char &&
        run[1].length >= fence.length &&
        run[2].trim() === "";
      if (closes) fence = null;
      continue;
    }
    if (indentWidth(lines[i]) >= 4) continue; // indented code block
    if (!isTableRow(lines[i]) || !isDividerRow(lines[i + 1])) continue;
    const columns = splitRow(lines[i]);
    const rows: RaciRow[] = [];
    for (let j = i + 2; j < lines.length && isTableRow(lines[j]); j += 1) {
      const cells = splitRow(lines[j]);
      rows.push({ process: cells[0] ?? "", cells: cells.slice(1) });
    }
    return { columns, rows };
  }
  return null;
}

/** 工程名の先頭の gate 表記から gate ID を返す。整数の範囲 (G5-G6) だけ展開する。 */
function gatesOf(process: string): string[] {
  const match = GATE_PREFIX.exec(process);
  if (!match) return [];
  const [, first, last] = match;
  if (last === undefined || first.includes(".") || last.includes(".")) return [`G${first}`];
  const start = Number(first);
  const end = Number(last);
  if (!rangeInBounds(start, end)) return [];
  const gates: string[] = [];
  for (let n = start; n <= end; n += 1) gates.push(`G${n}`);
  return gates;
}

const MAX_GATE = 14;

function rangeInBounds(start: number, end: number): boolean {
  return (
    Number.isSafeInteger(start) && Number.isSafeInteger(end) && start <= end && end <= MAX_GATE
  );
}

/** 整数範囲の表記が必須 gate の範囲外 (巨大値・逆順) なら true。 */
function gateRangeInvalid(process: string): boolean {
  const match = GATE_PREFIX.exec(process);
  if (!match) return false;
  const [, first, last] = match;
  if (last === undefined || first.includes(".")) return false;
  return !rangeInBounds(Number(first), Number(last));
}

function validCell(cell: string): boolean {
  if (cell === "") return true;
  const parts = cell.split("/");
  return parts.every((part) => CELL_TOKENS.has(part)) && new Set(parts).size === parts.length;
}

function columnFindings(columns: readonly string[]): RaciFinding[] {
  const roles = columns.slice(1);
  const unknown = roles
    .filter((role) => !ROLE_COLUMNS.includes(role))
    .map((): RaciFinding => ({ process: "-", code: "raci.column_unknown" }));
  const missing = ROLE_COLUMNS.filter((role) => !roles.includes(role)).map(
    (): RaciFinding => ({ process: "-", code: "raci.column_missing" }),
  );
  return [...unknown, ...missing];
}

function rowFindings(table: RaciTable): RaciFinding[] {
  const expected = table.columns.length - 1;
  return table.rows.flatMap((row): RaciFinding[] => {
    if (
      row.cells.length !== expected ||
      !row.cells.every(validCell) ||
      gateRangeInvalid(row.process)
    ) {
      return [{ process: row.process, code: "raci.cell_invalid" }];
    }
    const aCount = row.cells.filter((cell) => cell.split("/").includes("A")).length;
    if (aCount === 0) return [{ process: row.process, code: "raci.row_a_zero" }];
    if (aCount >= 2) return [{ process: row.process, code: "raci.row_a_multiple" }];
    return [];
  });
}

function gateFindings(rows: readonly RaciRow[]): RaciFinding[] {
  const counts = new Map<string, number>();
  for (const row of rows) {
    for (const gate of gatesOf(row.process)) counts.set(gate, (counts.get(gate) ?? 0) + 1);
  }
  return REQUIRED_GATES.flatMap((gate): RaciFinding[] => {
    const count = counts.get(gate) ?? 0;
    if (count === 0) return [{ process: gate, code: "raci.gate_missing" }];
    if (count > 1) return [{ process: gate, code: "raci.gate_duplicate" }];
    return [];
  });
}

function compareText(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

/** raci.md の全文を検査する。例外を投げず、入力を書き換えない。 */
export function checkRaciTable(input: { text: string }): RaciTableResult {
  const table = parseRaciTable(input.text);
  const findings =
    table === null || table.rows.length === 0
      ? [{ process: "-", code: "raci.table_missing" } as RaciFinding]
      : [...columnFindings(table.columns), ...rowFindings(table), ...gateFindings(table.rows)];
  findings.sort((a, b) => compareText(a.process, b.process) || compareText(a.code, b.code));
  return { ok: findings.length === 0, findings };
}
