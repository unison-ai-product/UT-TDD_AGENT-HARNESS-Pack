/**
 * 受入文書の検査 `acceptance-human-step` (FR-085 / AC-101 (c))。
 * 契約: dev/docs/design/harness/L6-function-design/human-free-acceptance.md §7
 *
 * L12 の受入文書に、人の操作を前提にする手順を書けないようにする。構造検査 (AT の行の各段が
 * 実行できる参照を持ち、機械の検証手段が解決でき、参照先が AT ID を引用する) を主とし、
 * 閉じた語彙の denylist を補助とする。見出しが完全一致で `## 未検証の確認` の節だけは、
 * 人の操作の記述を許し、各項目に `未検証` と理由を求める。
 * 散文から人の操作を完全に検出することはできないので、保証は構造検査の範囲までである (L6 §7.3)。
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isHarnessSourceCheckout } from "../git/hooks-path.ts";
import { resolveVModelRoots } from "../shared/design-root.ts";
import { listRootFiles } from "../shared/dual-root-docs.ts";
import { toLogicalPath } from "../shared/logical-roots.ts";
import { listScopeFiles } from "../shared/logical-scan.ts";
import type { LintResult } from "./lint-result.ts";

export interface AcceptanceDoc {
  path: string;
  text: string;
}

export interface AcceptanceHumanStepViolation {
  path: string;
  line: number;
  rule:
    | "human_step_phrase"
    | "unverified_without_reason"
    | "step_without_executable"
    | "no_machine_verifier"
    | "unresolvable_verifier"
    | "verifier_not_bound";
  text: string;
}

export interface AcceptanceHumanStepResult {
  ok: boolean;
  violations: AcceptanceHumanStepViolation[];
}

/** 参照の解決に使う repo の事実。analyze に渡さなければ、解決と対応付けは検査しない。 */
export interface VerifierResolver {
  fileExists(path: string): boolean;
  fileCites(path: string, atId: string): boolean;
  /** oracle ID・AT ID を表の 1 列目で定義している行 (L7・L12 の文書)。参照しているだけの行は含めない。 */
  definitionLines(id: string): string[];
  /** その AT ID を、dev/tests/ か L7 の文書が引用しているか (command の対応付け)。 */
  citedByTestsOrDesign(atId: string): boolean;
  jobExists(name: string): boolean;
  /** 参照の path を、テスト file の形の判定に使う論理名にする。 */
  logicalPath(path: string): string;
}

const EXCEPTION_HEADING = "## 未検証の確認";
const HUMAN_PHRASE = new RegExp(
  [
    "人が(?:操作|起動|確認|実行)",
    "人操作",
    "手動で(?:操作|実行|確認)",
    "VS Code(?:を操作|を開)",
    "PO ?が(?:操作|実機)",
    "担当者が(?:操作|クリック|確認)",
    "目視",
    "押す|クリック|選択|入力|承認|開く",
  ].join("|"),
);

/** 人の操作を前提にする語を含むか。文書以外の入力 (実証シナリオの step) にも同じ語彙を使う (#2470)。 */
export function hasHumanStepPhrase(text: string): boolean {
  return HUMAN_PHRASE.test(text);
}

const COMMAND = /^(?:ut-tdd|claude -p|vitest|node)(?:\s|$)/;
const FILE_PATH = /^[\w./-]+\.(?:ts|tsx|js|mjs|cjs)$/;
const TEST_FILE = /^tests\/.+\.test\.[cm]?[jt]sx?$/;
const ID_REF = /^(?:CANDIDATE-)?U-[A-Z0-9-]+$|^AT-[A-Za-z0-9-]+$/;
const AT_ID_CELL = /^AT-[A-Za-z0-9-]+$/;
const REASON = /#\d+|再現できない|再現不能/;

function codeSpans(text: string): string[] {
  return [...text.matchAll(/`([^`]+)`/g)].map((match) => (match[1] ?? "").trim());
}

function splitCells(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

function citesAtId(text: string, atId: string): boolean {
  const escaped = atId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\w-])${escaped}(?![\\w-])`).test(text);
}

function isTableRow(line: string): boolean {
  return line.trimStart().startsWith("|");
}

function isSeparator(line: string): boolean {
  return /^\|?\s*:?-{2,}/.test(line.trim());
}

type Add = (line: number, rule: AcceptanceHumanStepViolation["rule"], text: string) => void;

/** 例外節の外の denylist と、例外節の中の項目の検査。 */
function scanProse(lines: string[], add: Add): void {
  let inException = false;
  lines.forEach((raw, index) => {
    const line = index + 1;
    if (/^#{1,2}\s/.test(raw)) {
      inException = raw.trim() === EXCEPTION_HEADING;
      if (!inException && HUMAN_PHRASE.test(raw)) add(line, "human_step_phrase", raw);
      return;
    }
    if (inException) {
      if (/^\s*(?:[-*]|\d+\.)\s/.test(raw) && !(raw.includes("未検証") && REASON.test(raw))) {
        add(line, "unverified_without_reason", raw);
      }
      return;
    }
    if (HUMAN_PHRASE.test(raw)) add(line, "human_step_phrase", raw);
  });
}

/** 手順を段に分ける。`(n)` の番号があればそれで、無ければ句点で区切る。 */
function splitSteps(text: string): string[] {
  const numbered = text.split(/\(\d+\)/).map((part) => part.trim());
  const parts = text.match(/\(\d+\)/) ? numbered.filter((part) => part !== "") : [];
  const source = parts.length > 0 ? parts : [text];
  return source
    .flatMap((part) => part.split("。"))
    .map((part) => part.trim())
    .filter((part) => part !== "");
}

interface RefOutcome {
  resolved: boolean;
  bound: boolean;
}

function resolveRef(ref: string, atId: string, resolver: VerifierResolver): RefOutcome {
  if (COMMAND.test(ref)) return { resolved: true, bound: resolver.citedByTestsOrDesign(atId) };
  if (FILE_PATH.test(ref)) {
    const exists = TEST_FILE.test(resolver.logicalPath(ref)) && resolver.fileExists(ref);
    return { resolved: exists, bound: exists && resolver.fileCites(ref, atId) };
  }
  if (ID_REF.test(ref)) {
    const defs = resolver.definitionLines(ref);
    // 自分自身の AT ID は、参照にならない (自己引用で対応付けを満たさない)。
    if (ref === atId) return { resolved: false, bound: false };
    return { resolved: defs.length > 0, bound: defs.some((text) => citesAtId(text, atId)) };
  }
  return { resolved: resolver.jobExists(ref), bound: false };
}

interface AtTable {
  atCol: number;
  stepCol: number;
  verifierCol: number;
}

function readHeader(cells: string[]): AtTable | undefined {
  const atCol = cells.findIndex((cell) => /^AT[- ]ID$/.test(cell));
  if (atCol < 0) return undefined;
  return {
    atCol,
    stepCol: cells.indexOf("手順"),
    verifierCol: cells.findIndex((cell) => cell === "機械検証" || cell === "実行コマンド"),
  };
}

interface RowContext {
  table: AtTable;
  add: Add;
  resolver: VerifierResolver | undefined;
}

interface TableRow {
  cells: string[];
  line: number;
  raw: string;
}

function checkAtRow(row: TableRow, ctx: RowContext): void {
  const { cells, line, raw } = row;
  const { table, add, resolver } = ctx;
  const atId = (cells[table.atCol] ?? "").replaceAll("`", "").trim();
  if (!AT_ID_CELL.test(atId)) return;
  const stepText =
    table.stepCol >= 0
      ? (cells[table.stepCol] ?? "")
      : cells.filter((_, i) => i !== table.atCol && i !== table.verifierCol).join(" ");
  for (const step of splitSteps(stepText)) {
    const executable = codeSpans(step).some((span) =>
      resolver ? resolveRef(span, atId, resolver).resolved : COMMAND.test(span),
    );
    if (!executable) add(line, "step_without_executable", raw);
  }
  const verifierText =
    table.verifierCol >= 0
      ? (cells[table.verifierCol] ?? "")
      : cells.filter((_, i) => i !== table.atCol).join(" ");
  const refs = codeSpans(verifierText);
  const hasText = verifierText.trim() !== "";
  if (table.verifierCol >= 0 ? !hasText : refs.length === 0) {
    add(line, "no_machine_verifier", raw);
    return;
  }
  if (refs.length === 0) {
    add(line, "unresolvable_verifier", raw);
    return;
  }
  if (!resolver) {
    // 参照を解決できないので、検証成功として扱わない。
    add(line, "unresolvable_verifier", raw);
    return;
  }
  const outcomes = refs.map((ref) => resolveRef(ref, atId, resolver));
  if (outcomes.some((outcome) => !outcome.resolved)) {
    add(line, "unresolvable_verifier", raw);
  } else if (!outcomes.some((outcome) => outcome.bound)) {
    add(line, "verifier_not_bound", raw);
  }
}

function scanTables(lines: string[], add: Add, resolver: VerifierResolver | undefined): void {
  let table: AtTable | undefined;
  let inTable = false;
  lines.forEach((raw, index) => {
    if (!isTableRow(raw)) {
      table = undefined;
      inTable = false;
      return;
    }
    if (!inTable) {
      inTable = true;
      table = readHeader(splitCells(raw));
      return;
    }
    if (isSeparator(raw) || !table) return;
    checkAtRow({ cells: splitCells(raw), line: index + 1, raw }, { table, add, resolver });
  });
}

export function analyzeAcceptanceHumanSteps(
  docs: AcceptanceDoc[],
  resolver?: VerifierResolver,
): AcceptanceHumanStepResult {
  const violations: AcceptanceHumanStepViolation[] = [];
  for (const doc of docs) {
    const lines = doc.text.split("\n");
    const seen = new Set<string>();
    const add: Add = (line, rule, text) => {
      const key = `${line}:${rule}`;
      if (seen.has(key)) return;
      seen.add(key);
      violations.push({ path: doc.path, line, rule, text: text.trim() });
    };
    scanProse(lines, add);
    scanTables(lines, add, resolver);
  }
  violations.sort((a, b) => (a.path === b.path ? a.line - b.line : a.path < b.path ? -1 : 1));
  return { ok: violations.length === 0, violations };
}

function listDir(dir: string, pattern: RegExp): string[] {
  return existsSync(dir)
    ? readdirSync(dir)
        .filter((name) => pattern.test(name))
        .sort()
    : [];
}

/** test-design root の下を再帰で読む。移動後は `L12-acceptance/` などの層 dir の下に入る (#2876)。 */
function readDocs(repoRoot: string, pattern: RegExp): AcceptanceDoc[] {
  const { testDesignRoot } = resolveVModelRoots(repoRoot);
  return listRootFiles(repoRoot, testDesignRoot, pattern).map((path) => ({
    path,
    text: readFileSync(join(repoRoot, path), "utf8"),
  }));
}

function ciJobs(repoRoot: string): Set<string> {
  const jobs = new Set<string>();
  const dir = join(repoRoot, ".github/workflows");
  for (const name of listDir(dir, /\.ya?ml$/)) {
    let inJobs = false;
    for (const line of readFileSync(join(dir, name), "utf8").split("\n")) {
      if (/^jobs:\s*$/.test(line)) inJobs = true;
      else if (/^\S/.test(line)) inJobs = false;
      const match = inJobs ? /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line) : null;
      if (match?.[1]) jobs.add(match[1]);
    }
  }
  return jobs;
}

function firstCell(line: string): string {
  return isTableRow(line) ? (splitCells(line)[0] ?? "").replaceAll("`", "").trim() : "";
}

function citedAtIds(repoRoot: string, designLines: string[]): Set<string> {
  const ids = new Set<string>();
  const texts = listScopeFiles(repoRoot, "tests", /\.[cm]?[jt]sx?$/).map((file) =>
    readFileSync(join(repoRoot, file), "utf8"),
  );
  for (const text of [...texts, designLines.join("\n")]) {
    for (const match of text.matchAll(/AT-[A-Za-z0-9-]+/g)) ids.add(match[0].replace(/-+$/, ""));
  }
  return ids;
}

function buildResolver(repoRoot: string): VerifierResolver {
  const defs = readDocs(repoRoot, /^L(?:7|12)-.*\.md$/).flatMap((doc) => doc.text.split("\n"));
  const designLines = readDocs(repoRoot, /^L7-.*\.md$/).flatMap((doc) => doc.text.split("\n"));
  const jobs = ciJobs(repoRoot);
  let cited: Set<string> | undefined;
  const harness = isHarnessSourceCheckout(repoRoot);
  return {
    logicalPath: (path) => toLogicalPath(path, harness),
    fileExists: (path) => existsSync(join(repoRoot, path)),
    fileCites: (path, atId) => {
      const full = join(repoRoot, path);
      return existsSync(full) && citesAtId(readFileSync(full, "utf8"), atId);
    },
    definitionLines: (id) => defs.filter((line) => firstCell(line) === id),
    citedByTestsOrDesign: (atId) => {
      cited ??= citedAtIds(repoRoot, designLines);
      return cited.has(atId);
    },
    jobExists: (name) => jobs.has(name),
  };
}

export function checkAcceptanceHumanStep(repoRoot: string): AcceptanceHumanStepResult {
  return analyzeAcceptanceHumanSteps(readDocs(repoRoot, /^L12-.*\.md$/), buildResolver(repoRoot));
}

/** doctor の check `acceptance-human-step` の結果 (違反を 1 件ずつ path・行・rule つきで返す)。 */
export function acceptanceHumanStepLintResult(repoRoot: string): LintResult {
  const result = checkAcceptanceHumanStep(repoRoot);
  if (result.ok) return { ok: true, messages: ["acceptance-human-step — ok"] };
  return {
    ok: false,
    messages: result.violations.map(
      (v) =>
        `acceptance-human-step — violation: ${v.path}:${v.line} ${v.rule}: ${v.text.slice(0, 160)}`,
    ),
  };
}
