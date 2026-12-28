/**
 * Harness Policy Guard 段 B: review の呼び出しの中での判定と merge gate (issue #2556)。
 * 契約: dev/docs/design/harness/L6-function-design/harness-policy-guard.md §6 / §7 / §8。
 * oracle: CANDIDATE-U-HPG-011〜023。
 *
 * 純粋関数だけを持つ。network・LLM・git を使わない。新しい verdict の種類も request の種類も作らず、
 * 既存の非著者 family の review の request に節を足し、verdict の `POLICY:` 行を機械抽出する。
 * ポリシー文書の path と id の接頭辞は `PolicyGuardConfig` で受け取り、この本体には埋め込まない。
 */

import { createHash } from "node:crypto";
import { isPolicyTargetPath, type PolicyGuardConfig } from "./policy-guard.ts";

/** feedback の `Outcome` と構造が同じ。github から feedback へ import しない (module-cycle 回避) ため局所に宣言する。 */
type Outcome<T> = { ok: true; value: T } | { ok: false; reasons: string[] };

export const POLICY_STATUS_CONTEXT_NAME = "harness-policy";

export interface PolicyJudgement {
  judgement: "PASS" | "VIOLATION";
  hpIds: string[];
  quotes: string[];
}

/** 変更された対象 path の本文。移動が証明できた path は、旧 path と変わった行だけを持つ (L6 §6)。 */
export type ChangedPolicyText =
  | { path: string; text: string }
  | { path: string; from: string; diff: string };

/** ポリシー文書の見出し (`### HP-001 ...`) から、存在する id の集合を読み取る。 */
export function parsePolicyIds(policyText: string, config: PolicyGuardConfig): string[] {
  const heading = new RegExp(`^#{1,6}[ \\t]+(${escapeRegExp(config.idPrefix)}-\\d+)\\b`, "u");
  const ids = new Set<string>();
  for (const line of policyText.split(/\r?\n/u)) {
    const match = heading.exec(line);
    if (match?.[1]) ids.add(match[1]);
  }
  return [...ids].sort();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

export function policyDigest(policyText: string): string {
  return createHash("sha256").update(policyText, "utf8").digest("hex");
}

function changedBody(item: ChangedPolicyText): string {
  if ("text" in item)
    return [`### 変更された対象 path: ${item.path}`, "```text", item.text, "```"].join("\n");
  const heading = `### 移動した対象 path: ${item.from} → ${item.path}`;
  return item.diff === ""
    ? `${heading}\n本文の変更なし`
    : [heading, "```diff", item.diff, "```"].join("\n");
}

/**
 * 字下げされた書式例は、reviewer へ echo されても `extractPolicyJudgement` の候補にならない
 * (`review-verdict-contract.ts` の EXAMPLE_INDENT と同じ理由)。
 */
export function buildPolicyReviewSection(
  config: PolicyGuardConfig,
  policyText: string,
  changedTexts: readonly ChangedPolicyText[],
): string {
  const prefix = config.idPrefix;
  const bodies = changedTexts.map(changedBody);
  return [
    "## ポリシー判定 (最初に行うこと)",
    `ポリシー文書: ${config.policyPath} (sha256: ${policyDigest(policyText)})`,
    `最初に、この変更が \`${prefix}-\` の不変条件に抵触するかを判定し、\`POLICY:\` 行を書くこと。抵触するなら、そこで review を終えること。`,
    "`POLICY:` 行は verdict file にも行頭で書くこと。通常の review の前に判定すること。",
    `抵触する場合: \`POLICY: VIOLATION ${prefix}-001,${prefix}-005\` (抵触した id をカンマ区切り)、続けて \`POLICY-TEXT: <抵触した本文の引用>\` を 1 行以上、\`VERDICT: FLAG\`、\`FINDING[correctness]: policy violation\` を書き、これ以上の review 作業はしない (早期終了)。`,
    "抵触しない場合: `POLICY: PASS` を書き、同じ呼び出しの中で通常の review を続ける。",
    "下記は書式の例です。**実際の出力は行頭に置くこと** (下の例は説明用に字下げしてあります)。",
    `    POLICY: VIOLATION ${prefix}-001`,
    "    POLICY-TEXT: 抵触した本文の引用",
    "    VERDICT: FLAG",
    "    FINDING[correctness]: policy violation",
    `    POLICY: PASS`,
    "",
    "### ポリシー文書の本文",
    "```text",
    policyText,
    "```",
    "",
    ...bodies,
  ].join("\n");
}

function failure(reason: string): Outcome<never> {
  return { ok: false, reasons: [reason] };
}

/**
 * 行頭一致の `POLICY:` 行を機械抽出する (`extractVerdict` と同じ方式)。判定の欠落を PASS と読まない。
 */
export function extractPolicyJudgement(
  logText: string,
  config: PolicyGuardConfig,
  policyIds: readonly string[],
): Outcome<PolicyJudgement> {
  const lines = logText.split(/\r?\n/u);
  const values: string[] = [];
  const quotes: string[] = [];
  const verdicts: string[] = [];
  for (const line of lines) {
    const policy = /^POLICY:[ \t]*(.*)$/u.exec(line);
    if (policy) values.push((policy[1] ?? "").trim());
    const quote = /^POLICY-TEXT:[ \t]*(.*)$/u.exec(line);
    if (quote && (quote[1] ?? "").trim() !== "") quotes.push((quote[1] ?? "").trim());
    const verdict = /^VERDICT:[ \t]*(.*)$/u.exec(line);
    if (verdict) verdicts.push((verdict[1] ?? "").trim());
  }
  if (values.length === 0) return failure("policy_judgement_absent");
  const kinds = new Set(values.map((value) => value.split(/[ \t]/u, 1)[0] ?? ""));
  if (kinds.size > 1 && [...kinds].every((kind) => kind === "PASS" || kind === "VIOLATION"))
    return failure("policy_judgement_ambiguous");
  const kind = [...kinds][0];
  if (kinds.size > 1 || (kind !== "PASS" && kind !== "VIOLATION"))
    return failure("policy_judgement_unknown");
  if (kind === "PASS") {
    return values.every((value) => value === "PASS")
      ? { ok: true, value: { judgement: "PASS", hpIds: [], quotes } }
      : failure("policy_judgement_unknown");
  }
  // VIOLATION と通常 verdict の PASS / PASS-WEAK は両立しない。
  if (verdicts.some((verdict) => verdict === "PASS" || verdict === "PASS-WEAK"))
    return failure("policy_judgement_ambiguous");
  const hpIds = new Set<string>();
  const idPattern = new RegExp(`^${escapeRegExp(config.idPrefix)}-\\d+$`, "u");
  for (const value of values) {
    const rest = value.slice("VIOLATION".length).trim();
    if (rest === "") return failure("policy_judgement_unknown");
    for (const id of rest.split(/[ \t]*,[ \t]*|[ \t]+/u).filter(Boolean)) {
      if (!idPattern.test(id) || !policyIds.includes(id))
        return failure("policy_judgement_unknown");
      hpIds.add(id);
    }
  }
  return { ok: true, value: { judgement: "VIOLATION", hpIds: [...hpIds].sort(), quotes } };
}

export interface PolicyStatusUpdate {
  state: "success" | "failure" | "error";
  description: string;
  /** 違反のとき、PR に残すコメント (HP id と引用)。PR は close せず、merge を保留する。 */
  holdComment?: string;
  /** blocking に数えない finding (preference)。custody の verdict に残る記録をそのまま写す。 */
  nonBlocking: string[];
}

/** 既存 review の finding 型 (correctness = blocking / preference = non-blocking) を読むだけ。新しい型は作らない。 */
export interface PolicyFindingClass {
  hold: boolean;
  blocking: string[];
  nonBlocking: string[];
}

/**
 * 重大度の分類 (L6 §6)。critical/high は correctness + `VERDICT: FLAG` で保留し、
 * medium/low は preference (PASS-WEAK / 記録のみ) で通す。行頭一致のみで、字下げされた例は数えない。
 */
export function classifyPolicyFindings(verdictText: string): PolicyFindingClass {
  const blocking: string[] = [];
  const nonBlocking: string[] = [];
  let flagged = false;
  for (const line of verdictText.split(/\r?\n/u)) {
    const finding = /^FINDING\[(correctness|preference)\]:[ \t]*(.*)$/u.exec(line);
    if (finding)
      (finding[1] === "correctness" ? blocking : nonBlocking).push((finding[2] ?? "").trim());
    if (/^VERDICT:[ \t]*FLAG[ \t]*$/u.test(line)) flagged = true;
  }
  return { hold: flagged || blocking.length > 0, blocking, nonBlocking };
}

/** 判定の処理 (L6 §6 の表)。違反は merge の保留 (failure) で PR は開いたまま。抽出の失敗は `error`。 */
export function policyStatusUpdate(
  outcome: Outcome<PolicyJudgement>,
  verdictText = "",
): PolicyStatusUpdate {
  const nonBlocking = classifyPolicyFindings(verdictText).nonBlocking;
  if (!outcome.ok)
    return {
      state: "error",
      description: `policy 判定を抽出できない: ${outcome.reasons[0] ?? "unknown"}`.slice(0, 140),
      nonBlocking,
    };
  if (outcome.value.judgement === "PASS")
    return { state: "success", description: "policy 判定 PASS", nonBlocking };
  const ids = outcome.value.hpIds.join(",");
  return {
    state: "failure",
    description: `${ids} に違反`.slice(0, 140),
    holdComment: [
      `Harness Policy に抵触するため merge を保留します (${ids})。PR は開いたままで、訂正後の独立再審で解消できます。`,
      ...outcome.value.quotes.map((quote) => `> ${quote}`),
    ].join("\n"),
    nonBlocking,
  };
}

export interface PolicyStatusFact {
  sha: string;
  context: string;
  state: string;
}

/** merge する head に束縛された、完了済みの review の verdict の本文。`PolicyGateInput.custody` は時系列の昇順 (末尾が最新)。 */
export interface PolicyCustodyRecord {
  exactHead: string;
  verdictText: string;
  /** 非著者 family の reviewer が完了させた記録か。true 以外は反証者として認めない (fail-close)。 */
  independent?: boolean;
}

export interface PolicyGateInput {
  config: PolicyGuardConfig;
  policyIds: readonly string[];
  headSha: string;
  /** 変更 path から対象の PR か。対象外は判定も status も要求しない。 */
  targeted: boolean;
  statuses: readonly PolicyStatusFact[];
  custody: readonly PolicyCustodyRecord[];
}

export interface PolicyGateDecision {
  ok: boolean;
  reasons: string[];
}

export function isTargetedChange(paths: readonly string[], config: PolicyGuardConfig): boolean {
  return paths.some((path) => isPolicyTargetPath(path, config));
}

/**
 * 現在の exact head の記録のうち、最新の 1 件だけを見る (L6 §6 / §7)。違反は、最新の記録が入場済みの非著者 reviewer の
 * `POLICY: PASS` になったときに解消する。過去の PASS には戻らず、最新が読めない・判定が無いときは拒否する。
 */
export function latestPolicyOutcome(input: {
  config: PolicyGuardConfig;
  policyIds: readonly string[];
  headSha: string;
  custody: readonly PolicyCustodyRecord[];
}): "none" | "pass" | "violation" | "missing" {
  const records = input.custody.filter((record) => record.exactHead === input.headSha);
  const latest = records.at(-1);
  if (latest === undefined) return "none";
  const outcome = extractPolicyJudgement(latest.verdictText, input.config, input.policyIds);
  if (outcome.ok && outcome.value.judgement === "PASS")
    return latest.independent === true ? "pass" : "missing";
  const violated =
    (outcome.ok && outcome.value.judgement === "VIOLATION") ||
    /^POLICY:[ \t]*VIOLATION/mu.test(latest.verdictText);
  return violated ? "violation" : "missing";
}

/** L6 §7: status と custody 記録の両方を要求する。custody 記録が正本で、status は投影である。 */
export function evaluatePolicyGate(input: PolicyGateInput): PolicyGateDecision {
  if (!input.targeted) return { ok: true, reasons: [] };
  const reasons = new Set<string>();
  const mine = input.statuses.filter((status) => status.context === POLICY_STATUS_CONTEXT_NAME);
  const onHead = mine.filter((status) => status.sha === input.headSha);
  const statusSuccess = onHead.length > 0 && onHead.every((status) => status.state === "success");
  if (onHead.length === 0)
    reasons.add(mine.length > 0 ? "policy_status_stale" : "policy_status_missing");
  else if (!statusSuccess) reasons.add("policy_status_missing");

  const latest = latestPolicyOutcome(input);
  if (latest === "violation") reasons.add("policy_violation");
  else if (latest === "none") {
    if (statusSuccess) reasons.add("policy_status_unbacked");
  } else if (latest === "missing") reasons.add("policy_judgement_missing");
  return { ok: reasons.size === 0, reasons: [...reasons].sort() };
}
