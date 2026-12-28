/**
 * PoC の成果物を main へ merge する条件 (issue #2470、UTV4-FR-018 / UTV4-AC-027 (a)(b))。
 * 契約: dev/docs/design/harness/L6-function-design/poc-merge-admission.md。
 * oracle: CANDIDATE-U-POCADM-001〜044。
 *
 * 判定は純粋関数。入力の取得は adapter (`readPocAdmissionFacts`) に閉じ込め、
 * 取得失敗・型不一致はすべて throw する (読めたことにして通さない)。base 側に台帳ファイルが無いと
 * 旧・新の両配置について `git ls-tree` で確定したときだけは `ledgerAbsent: true` (PoC 対象外) とする。
 */
import { DECISION_LEDGER_PATH } from "../shared/decision-ledger.ts";
import { type GitRead, readPlacedFile } from "../shared/path-at-commit.ts";
import { GH_COMMAND_TIMEOUT_MS, ghCommandEnv } from "./gh-command.ts";
import { normalizeBranchRef } from "./ops-guard.ts";

/** merge-hold-github.ts と同じ構造的な port 型 (child_process へ直接依存しない)。 */
type ExecFileSync = (
  command: string,
  args: string[],
  options: { encoding: "utf8"; timeout: number; env: NodeJS.ProcessEnv },
) => string;

export interface LinkedIssue {
  number: number;
  state: "open" | "closed";
  labels: string[];
  body: string;
}

export interface PocAdmissionFacts {
  headRef: string;
  baseRef: string;
  ledgerText: string;
  /** base 側に台帳ファイルが存在しないと確定したときだけ true (L6 §3)。 */
  ledgerAbsent: boolean;
  linkedIssues: LinkedIssue[];
}

export interface PocAdmissionDecision {
  target: boolean;
  ok: boolean;
  reasons: string[];
}

const POC_LABEL = "poc";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function parseLedgerRows(ledgerText: string): unknown[] {
  try {
    const rows: unknown = JSON.parse(ledgerText);
    return Array.isArray(rows) ? rows : [];
  } catch {
    return [];
  }
}

function namesPoc(row: unknown, pocIssue: number): boolean {
  if (!isRecord(row) || row.status !== "active" || row.verified !== true) return false;
  if (!Array.isArray(row.poc_adoptions)) return false;
  return row.poc_adoptions.some((entry) => isRecord(entry) && entry.poc_issue === pocIssue);
}

/** L6 §4: 台帳に active かつ verified の行があり、その poc_adoptions が pocIssue を名指しするときだけ true。 */
export function isPocAdopted(ledgerText: string, pocIssue: number): boolean {
  if (typeof ledgerText !== "string" || !Number.isInteger(pocIssue) || pocIssue <= 0) return false;
  return parseLedgerRows(ledgerText).some((row) => namesPoc(row, pocIssue));
}

function hasProductionIssue(issues: readonly LinkedIssue[], pocIssue: number): boolean {
  const line = new RegExp(`^PoC: #${pocIssue}(?!\\d)`, "m");
  return issues.some((issue) => !issue.labels.includes(POC_LABEL) && line.test(issue.body));
}

/** L6 §2 / §5: 対象の判定と reason の収集。reasons は重複なしの昇順。 */
export function evaluatePocMergeAdmission(facts: PocAdmissionFacts): PocAdmissionDecision {
  if (facts.ledgerAbsent) return { target: false, ok: true, reasons: [] };
  const pocIssues = facts.linkedIssues.filter((issue) => issue.labels.includes(POC_LABEL));
  const headToMain =
    normalizeBranchRef(facts.headRef).split("/", 1)[0] === "poc" &&
    normalizeBranchRef(facts.baseRef) === "main";
  if (!headToMain && pocIssues.length === 0) return { target: false, ok: true, reasons: [] };

  const reasons = new Set<string>();
  if (headToMain) reasons.add("poc_head_to_main");
  if (pocIssues.length === 0) reasons.add("poc_adoption_missing");
  for (const issue of pocIssues) {
    if (issue.state !== "closed" || !isPocAdopted(facts.ledgerText, issue.number)) {
      reasons.add("poc_adoption_missing");
    }
    if (!hasProductionIssue(facts.linkedIssues, issue.number)) {
      reasons.add("poc_production_issue_missing");
    }
  }
  const sorted = [...reasons].sort();
  return { target: true, ok: sorted.length === 0, reasons: sorted };
}

const REF_PATTERN =
  /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|refs?|related)\s*:?\s+#(\d+)((?:\s*(?:,|\band\b|\/)\s*#\d+)*)/gi;

function referencedIssues(body: string): number[] {
  const found = new Set<number>();
  for (const match of body.matchAll(REF_PATTERN)) {
    found.add(Number(match[1]));
    for (const extra of (match[2] ?? "").matchAll(/#(\d+)/g)) found.add(Number(extra[1]));
  }
  return [...found].sort((a, b) => a - b);
}

function run(runGh: ExecFileSync, file: string, args: string[]): string {
  return String(
    runGh(file, args, {
      encoding: "utf8",
      timeout: GH_COMMAND_TIMEOUT_MS,
      env: ghCommandEnv(process.env),
    }),
  );
}

/** L6 §3: 種類は url だけで確定する。確定できなければ null。 */
function referenceKind(url: unknown, number: number): "issues" | "pull" | null {
  if (typeof url !== "string") return null;
  const match = /^https:\/\/[^/]+\/[^/]+\/[^/]+\/(issues|pull)\/(\d+)$/.exec(url);
  if (match === null || Number(match[2]) !== number) return null;
  return match[1] === "pull" ? "pull" : "issues";
}

interface Reference {
  kind: "issues" | "pull";
  state: string;
  labels: string[];
  body: string;
}

const invalidReference = (number: number) => new Error(`invalid_response: issue #${number}`);

/** `gh issue view` の応答の形を確かめる。形や種類を確定できない応答は throw する。 */
function readReference(raw: string, number: number): Reference {
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed) || !Array.isArray(parsed.labels) || typeof parsed.body !== "string") {
    throw invalidReference(number);
  }
  const state = typeof parsed.state === "string" ? parsed.state.toLowerCase() : "";
  const labels = parsed.labels.map((label) => (isRecord(label) ? label.name : undefined));
  const kind = referenceKind(parsed.url, number);
  if (
    parsed.number !== number ||
    kind === null ||
    !labels.every((name): name is string => typeof name === "string")
  ) {
    throw invalidReference(number);
  }
  return { kind, state, labels, body: parsed.body };
}

/**
 * L6 §3: 参照 1 件。`poc` ラベルの無い PR は null (判定から外す)。`poc` ラベルの PR は採用済みに
 * なり得ない PoC 参照 (`open`) として残す。表に無い state は throw する。
 */
function parseReference(raw: string, number: number): LinkedIssue | null {
  const { kind, state, labels, body } = readReference(raw, number);
  if (state === "open" || state === "closed") {
    if (kind === "issues") return { number, state, labels, body };
  } else if (kind !== "pull" || state !== "merged") {
    throw invalidReference(number);
  }
  return labels.includes(POC_LABEL) ? { number, state: "open", labels, body } : null;
}

/**
 * L6 §3: base 側の台帳の本文。旧・新のどちらの配置にも無いと確定したときだけ null。
 * 両配置の不一致・git の失敗・空・型不正は throw する。
 */
function readBaseLedger(runGh: ExecFileSync, baseRef: string): string | null {
  const git: GitRead = (args) => run(runGh, "git", [...args]);
  const ledger = readPlacedFile(git, `origin/${baseRef}`, DECISION_LEDGER_PATH);
  if (ledger.state === "absent") return null;
  if (ledger.state === "conflict")
    throw new Error(`ledger_placement_conflict: ${ledger.paths.join(" ")}`);
  if (!Array.isArray(JSON.parse(ledger.text))) throw new Error("invalid_response: ledger");
  return ledger.text;
}

/** L6 §3 / §8: PR と base 側の台帳、参照 Issue を読む。1 件でも読めなければ throw する。 */
export function readPocAdmissionFacts(pr: number, runGh: ExecFileSync): PocAdmissionFacts {
  const view: unknown = JSON.parse(
    run(runGh, "gh", ["pr", "view", String(pr), "--json", "headRefName,baseRefName,body"]),
  );
  if (
    !isRecord(view) ||
    typeof view.headRefName !== "string" ||
    typeof view.baseRefName !== "string" ||
    typeof view.body !== "string"
  ) {
    throw new Error("invalid_response: pr view");
  }
  const refs = { headRef: view.headRefName, baseRef: view.baseRefName };
  const ledgerText = readBaseLedger(runGh, normalizeBranchRef(view.baseRefName));
  if (ledgerText === null) {
    return { ...refs, ledgerText: "", ledgerAbsent: true, linkedIssues: [] };
  }
  const linkedIssues = referencedIssues(view.body).flatMap((number) => {
    const fields = "number,state,labels,body,url";
    const raw = run(runGh, "gh", ["issue", "view", String(number), "--json", fields]);
    return parseReference(raw, number) ?? [];
  });
  return { ...refs, ledgerText, ledgerAbsent: false, linkedIssues };
}
