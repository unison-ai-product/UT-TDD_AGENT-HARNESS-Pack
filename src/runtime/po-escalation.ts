/**
 * po-escalation — advisor を経ない PO への判断依頼を Stop 境界で検出する純関数群 (#1554)。
 *
 * 設計: dev/docs/design/harness/L6-function-design/po-escalation-stop-detector.md
 * テスト設計: dev/docs/test-design/harness/L7-unit/L7-po-escalation-stop-detector-test-design.md
 * 決定的 (LLM・ネットワーク・時刻に依存しない)。副作用は po-escalation-stop.ts が持つ。
 */
import { createHash } from "node:crypto";

export type PoEscalationMode = "observe" | "block";
/** 導入期間は observe。block への切り替えは L6 §5 の機械条件を満たした PR で行う。 */
export const PO_ESCALATION_MODE: PoEscalationMode = "observe";

export interface EscalationInput {
  finalMessage: string;
  askUserQuestionText: string | null;
}
export type HighImpactCategory =
  | "production_infrastructure"
  | "destructive_data_operation"
  | "authentication_authorization"
  | "payment"
  | "pii"
  | "secret"
  | "licensing"
  | "external_api_assumption";
type RequestKind = "decide" | "approve" | "act";
export interface EscalationClassification {
  asksPo: boolean;
  requestKinds: RequestKind[];
  patternIds: string[];
  highImpact: HighImpactCategory[];
  requestHash: string | null;
}
export interface TranscriptEntry {
  role: "user" | "assistant";
  toolName?: string;
  toolInput?: unknown;
}
export interface StopContext {
  stopHookActive: boolean;
  turnResolved: boolean;
  advisorConsulted: boolean;
  runtime: "claude" | "other";
}
export interface EscalationDecision {
  verdict: "pass" | "report" | "block";
  reason:
    | "no_request"
    | "advisor_consulted"
    | "high_impact_boundary"
    | "loop_guard"
    | "indeterminate"
    | "not_applicable"
    | "unconsulted_request";
}

interface RequestRule {
  id: string;
  kind: RequestKind;
  re: RegExp;
}
const A = "(?:ください|ほしい|もらえ)";
const REQUEST_RULES: RequestRule[] = [
  { id: "ja-decide-kimete", kind: "decide", re: /決めて(?:ください)?/ },
  {
    id: "ja-decide-which",
    kind: "decide",
    re: /どれにし(?:ます|よう|たい)|どれにする|どちらにし(?:ます|よう|たい)|どちらにする/,
  },
  {
    id: "ja-decide-handan",
    kind: "decide",
    re: /ご判断(?:ください|を?お願い)|判断を(?:お願い|仰)/,
  },
  { id: "ja-approve", kind: "approve", re: new RegExp(`(?:承認|許可|確認)して${A}`) },
  {
    id: "ja-act",
    kind: "act",
    re: new RegExp(`(?:作成|設定|登録|実行|クリック|押)して.{0,30}${A}`),
  },
  { id: "ja-po-wait", kind: "decide", re: /PO\s*判断必須|PO\s*承認待ち|PO\s*が決める/ },
  { id: "ja-opinion", kind: "decide", re: /意見(?:を)?ちょうだい/ },
  { id: "ja-choice-q", kind: "decide", re: /(?:でよいですか|でしょうか|いかがですか)\s*$/ },
  { id: "en-please", kind: "approve", re: /please (?:approve|confirm)\b/i },
  { id: "en-please-decide", kind: "decide", re: /please (?:decide|choose)\b/i },
  { id: "en-please-act", kind: "act", re: /please (?:create|set up|configure|run|click)\b/i },
  {
    id: "en-which",
    kind: "decide",
    re: /which (?:option|one|approach) (?:do you|would you|should)/i,
  },
  { id: "en-want-me", kind: "decide", re: /do you want me to/i },
  { id: "en-let-me-know", kind: "decide", re: /let me know (?:which|if)/i },
  { id: "en-awaiting", kind: "decide", re: /awaiting (?:PO|your) (?:decision|approval)/i },
  { id: "en-need", kind: "decide", re: /needs? (?:your|PO) (?:decision|approval)/i },
];
/** 報告 (完了・過去) の形。依頼の形があっても、これを持つ文は対象外。 */
const REPORT_RE = /決まった|承認済み|指示どおり|approved by|\bdecided\b/i;

const HIGH_IMPACT_TERMS: Record<HighImpactCategory, RegExp> = {
  production_infrastructure: /本番|production/i,
  destructive_data_operation: /破壊的|destructive/i,
  authentication_authorization: /認証|認可|authentication|authorization/i,
  payment: /決済|payment/i,
  pii: /\bPII\b|個人情報/i,
  secret: /secret|シークレット|api[ _-]?key/i,
  licensing: /ライセンス|licen[sc]e/i,
  external_api_assumption: /外部\s*API|external\s*API/i,
};

function stripNonAssertions(text: string): string {
  return text
    .replace(/```[\s\S]*?(?:```|$)/g, "\n")
    .split("\n")
    .filter((line) => !/^\s*>/.test(line))
    .join("\n");
}

function matchRules(sentence: string): RequestRule[] {
  if (REPORT_RE.test(sentence)) return [];
  return REQUEST_RULES.filter((rule) => rule.re.test(sentence));
}

function highImpactIn(text: string): HighImpactCategory[] {
  return (Object.keys(HIGH_IMPACT_TERMS) as HighImpactCategory[]).filter((k) =>
    HIGH_IMPACT_TERMS[k].test(text),
  );
}

function normalizeForHash(sentence: string): string {
  return sentence.replace(/[\s\p{P}\p{S}\p{N}]/gu, "").toLowerCase();
}

function hashOf(text: string): string {
  return createHash("sha256").update(normalizeForHash(text)).digest("hex").slice(0, 16);
}

function splitSentences(paragraph: string): string[] {
  return paragraph
    .split(/(?<=[。！？!?])|\n|(?<=\.)\s/u)
    .map((s) => s.trim().replace(/[。！？!?.]+$/u, ""))
    .filter((s) => s.length > 0);
}

export function classifyPoEscalation(input: EscalationInput): EscalationClassification {
  const kinds = new Set<RequestKind>();
  const patterns = new Set<string>();
  const impact = new Set<HighImpactCategory>();
  let firstRequest: string | null = null;
  for (const paragraph of stripNonAssertions(input.finalMessage).split(/\n\s*\n/)) {
    let hit = false;
    for (const sentence of splitSentences(paragraph)) {
      const rules = matchRules(sentence);
      if (rules.length === 0) continue;
      hit = true;
      firstRequest ??= sentence;
      for (const r of rules) {
        kinds.add(r.kind);
        patterns.add(r.id);
      }
    }
    if (hit) for (const c of highImpactIn(paragraph)) impact.add(c);
  }
  const ask = input.askUserQuestionText;
  if (ask !== null) {
    patterns.add("ask-user-question");
    for (const sentence of splitSentences(ask)) {
      for (const r of matchRules(sentence)) {
        kinds.add(r.kind);
        patterns.add(r.id);
      }
    }
    if (kinds.size === 0) kinds.add("decide");
    for (const c of highImpactIn(ask)) impact.add(c);
    firstRequest ??= ask;
  }
  return {
    asksPo: patterns.size > 0,
    requestKinds: [...kinds],
    patternIds: [...patterns],
    highImpact: [...impact],
    requestHash: patterns.size > 0 && firstRequest !== null ? hashOf(firstRequest) : null,
  };
}

export function hasAdvisorAttempt(turnEntries: TranscriptEntry[]): boolean {
  return turnEntries.some((e) => {
    if (e.role !== "assistant" || e.toolName !== "Bash") return false;
    const command = (e.toolInput as { command?: unknown } | undefined)?.command;
    return (
      typeof command === "string" &&
      command.includes("ut-tdd advisor") &&
      command.includes("--execute") &&
      !command.includes("--dry-run")
    );
  });
}

export function decidePoEscalation(
  c: EscalationClassification,
  ctx: StopContext,
  mode: PoEscalationMode,
): EscalationDecision {
  if (ctx.runtime !== "claude") return { verdict: "pass", reason: "not_applicable" };
  if (!c.asksPo) return { verdict: "pass", reason: "no_request" };
  if (c.highImpact.length > 0) return { verdict: "pass", reason: "high_impact_boundary" };
  if (!ctx.turnResolved) return { verdict: "pass", reason: "indeterminate" };
  if (ctx.advisorConsulted) return { verdict: "pass", reason: "advisor_consulted" };
  if (ctx.stopHookActive) return { verdict: "pass", reason: "loop_guard" };
  return { verdict: mode === "block" ? "block" : "report", reason: "unconsulted_request" };
}

export interface PoEscalationLogRow {
  verdict: string;
  reason: string;
  repeatCount: number;
}
export function summarizePoEscalationLog(entries: PoEscalationLogRow[]): {
  fired: number;
  repeated: number;
  byReason: Record<string, number>;
} {
  const byReason: Record<string, number> = {};
  let fired = 0;
  let repeated = 0;
  for (const e of entries) {
    if (e.verdict === "report" || e.verdict === "block") fired += 1;
    if (e.repeatCount >= 2) repeated += 1;
    byReason[e.reason] = (byReason[e.reason] ?? 0) + 1;
  }
  return { fired, repeated, byReason };
}
