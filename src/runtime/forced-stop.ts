/**
 * forced-stop — ユーザー強制停止 (ESC/Ctrl+C/Stop) の推定検出 + フィードバックログ +
 * 意味解析 seam (Haiku) + Recovery 起票提示。**fail-OPEN** (session-log と同方針)。
 *
 * 設計 (①): dev/docs/design/harness/L6-function-design/forced-stop-feedback.md (PLAN-L6-04 add-design)。
 * テスト設計 (③): dev/docs/test-design/harness/L7-unit/L7-unit-test-design.md §1.6 U-FSF-001〜005。
 * PLAN: PLAN-L7-02-forced-stop-feedback (add-impl)。土台: session-log.ts。
 *
 * 責務分離 (PO 確定): hook は dumb に検出+生記録のみ (本ファイルの detect/record)。
 * 意味判定は managed docs role (Classifier seam) に分離 — raw API を持たない。
 */
import { join } from "node:path";
import { type SessionEvent, type SessionLogDeps, safeName, sanitize } from "./session-log.ts";

/** forced_stop event (session 生ログへ同居)。本文は載せず参照のみ。 */
export interface ForcedStopEvent {
  ts: string;
  session_id: string;
  plan_id: string | null;
  event_type: "forced_stop";
  dangling_from: string; // 推定: 閉じなかったターンの起点 ts
  next_message_ref?: string; // 停止後メッセージの生ログ参照 (本文は載せない)
}

export interface ForcedStopParams {
  session_id?: string;
  plan_id?: string | null;
  dangling_from: string;
  next_message_ref?: string;
}

/** durable フィードバックログ entry。是正のみ (mistake は記録しない)。 */
export interface FeedbackEntry {
  ts: string;
  session_id: string;
  plan_id: string;
  category: "feedback";
  attention: "low" | "high";
  summary: string; // sanitize 済 (生文/PII/credential なし)
  recovery_proposed: boolean; // attention==="high"
  reason: string; // 分類根拠 (sanitize 済)
  resolved_at?: string; // 対応済 ISO8601。undefined=未対応
}

export interface ClassifyResult {
  category: "mistake" | "feedback";
  attention: "low" | "high";
  reason: string;
}

/** 意味解析 seam。既定=managed docs role adapter / test=mock。raw API を持たない。 */
export type Classifier = (text: string) => Promise<ClassifyResult>;

export interface FeedbackCtx {
  session_id: string;
  plan_id: string | null;
  summary: string; // 生文でなく要約前提 (recordFeedback で更に sanitize)
}

const UNCLASSIFIED: ClassifyResult = {
  category: "feedback",
  attention: "low",
  reason: "unclassified",
};

function feedbackFile(deps: SessionLogDeps, planId: string): string {
  return join(deps.repoRoot, ".ut-tdd", "logs", "feedback", `${safeName(planId)}.jsonl`);
}

/** 内容ベースの重複排除キー (ts/resolved_at を除く)。 */
function feedbackKey(e: FeedbackEntry): string {
  return [e.session_id, e.plan_id, e.attention, e.summary, e.reason].join("\0");
}

/**
 * U-FSF-001: 純関数。末尾が session_end で閉じていない活動 (tool_use/user_prompt) を dangling と推定。
 * from = 最後の session_end の直後イベント ts / session_end が無ければ events[0].ts。
 */
export function detectDanglingTurn(events: SessionEvent[]): {
  dangling: boolean;
  from: string | null;
} {
  if (events.length === 0) return { dangling: false, from: null };
  let lastEndIdx = -1;
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].event_type === "session_end") {
      lastEndIdx = i;
      break;
    }
  }
  const trailing = events.slice(lastEndIdx + 1);
  const active = trailing.some(
    (e) => e.event_type === "tool_use" || e.event_type === "user_prompt",
  );
  if (!active) return { dangling: false, from: null };
  const from = lastEndIdx >= 0 ? events[lastEndIdx + 1].ts : events[0].ts;
  return { dangling: true, from };
}

/**
 * U-FSF-002: forced_stop event を session 生ログへ append。**never throws (fail-open)**。
 * 本文 (message/text/content 等) を持たず next_message_ref (参照) のみ。
 */
export function recordForcedStop(params: ForcedStopParams, deps: SessionLogDeps): void {
  try {
    const sid = params.session_id ?? "unknown";
    const ev: ForcedStopEvent = {
      ts: deps.now(),
      session_id: sid,
      plan_id: params.plan_id ?? null,
      event_type: "forced_stop",
      dangling_from: params.dangling_from,
      ...(params.next_message_ref ? { next_message_ref: params.next_message_ref } : {}),
    };
    const file = join(deps.repoRoot, ".ut-tdd", "logs", "session", `${safeName(sid)}.jsonl`);
    deps.appendLine(file, JSON.stringify(ev));
  } catch {
    // fail-open
  }
}

/**
 * U-FSF-003: 非同期。classifier 委譲。reject/throw/不正出力なら feedback+low+unclassified に倒す
 * (取りこぼし回避、強制停止 default=やらかし側)。
 */
export async function classifyFeedback(
  text: string,
  classifier: Classifier,
): Promise<ClassifyResult> {
  try {
    const r = await classifier(text);
    const okCat = r?.category === "mistake" || r?.category === "feedback";
    const okAtt = r?.attention === "low" || r?.attention === "high";
    if (okCat && okAtt) {
      return {
        category: r.category,
        attention: r.attention,
        reason: typeof r.reason === "string" ? sanitize(r.reason) : "",
      };
    }
    return { ...UNCLASSIFIED };
  } catch {
    return { ...UNCLASSIFIED };
  }
}

/**
 * U-FSF-004: category="feedback" のみ FeedbackEntry を組み立て append。
 * mistake は no-op / plan_id=null は skip / 同一 ts idempotent / summary・reason は sanitize。
 * never throws (fail-open)。
 */
export function recordFeedback(
  result: ClassifyResult,
  ctx: FeedbackCtx,
  deps: SessionLogDeps,
): void {
  try {
    if (result.category !== "feedback") return; // mistake は記録しない
    if (ctx.plan_id === null || ctx.plan_id === undefined) return; // plan_id=null は書かない
    const entry: FeedbackEntry = {
      ts: deps.now(),
      session_id: ctx.session_id,
      plan_id: ctx.plan_id,
      category: "feedback",
      attention: result.attention,
      summary: sanitize(ctx.summary),
      recovery_proposed: result.attention === "high",
      reason: sanitize(result.reason),
    };
    const file = feedbackFile(deps, ctx.plan_id);
    // idempotent: ts でなく内容キー (session_id+plan_id+attention+summary+reason) で重複排除。
    // now() が毎回変わる実運用でも同一フィードバックの二重記録を防ぐ (review Minor-1)。
    const key = feedbackKey(entry);
    const existing = deps.readText(file);
    if (existing) {
      for (const line of existing.split("\n")) {
        if (!line.trim()) continue;
        try {
          if (feedbackKey(JSON.parse(line) as FeedbackEntry) === key) return; // idempotent
        } catch {
          // 壊れた行は無視
        }
      }
    }
    deps.appendLine(file, JSON.stringify(entry));
  } catch {
    // fail-open
  }
}

/**
 * U-FSF-005: 全 feedback ログから recovery_proposed && resolved_at===undefined を返す。
 * 不正 JSON 行はスキップ。読取失敗は [] (fail-open)。
 */
export function pendingRecoveryProposals(deps: SessionLogDeps): FeedbackEntry[] {
  const out: FeedbackEntry[] = [];
  try {
    const dir = join(deps.repoRoot, ".ut-tdd", "logs", "feedback");
    const files = deps.listDir?.(dir) ?? [];
    for (const f of files) {
      if (!f.endsWith(".jsonl")) continue;
      const raw = deps.readText(join(dir, f));
      if (!raw) continue;
      for (const line of raw.split("\n")) {
        if (!line.trim()) continue;
        let e: FeedbackEntry;
        try {
          e = JSON.parse(line) as FeedbackEntry;
        } catch {
          continue; // 不正行スキップ
        }
        if (e.recovery_proposed === true && e.resolved_at === undefined) out.push(e);
      }
    }
  } catch {
    // fail-open
  }
  return out;
}

/**
 * 起動時 (onSessionStart) に session ログ群を走査し、session_end で閉じず forced_stop も
 * 未記録の dangling session に forced_stop を記録する (強制停止の後追い検出)。
 * prev_session_id を要さない (全 session 走査) — Claude Code が前 session id を渡さない問題を回避。
 * current session は除外。記録済 (forced_stop あり) は skip = idempotent。fail-open。記録件数を返す。
 */
export function scanDanglingStops(deps: SessionLogDeps, currentSessionId?: string): number {
  let recorded = 0;
  try {
    const dir = join(deps.repoRoot, ".ut-tdd", "logs", "session");
    const cur = currentSessionId ? safeName(currentSessionId) : null;
    for (const f of deps.listDir?.(dir) ?? []) {
      if (!f.endsWith(".jsonl")) continue;
      const sid = f.slice(0, -".jsonl".length);
      if (cur && sid === cur) continue; // 起動中の session は対象外
      const raw = deps.readText(join(dir, f));
      if (!raw) continue;
      const events: SessionEvent[] = [];
      for (const line of raw.split("\n")) {
        if (!line.trim()) continue;
        try {
          events.push(JSON.parse(line) as SessionEvent);
        } catch {
          // 壊れた行は skip
        }
      }
      if (events.some((e) => e.event_type === "forced_stop")) continue; // 記録済 = idempotent
      const { dangling, from } = detectDanglingTurn(events);
      if (!dangling || !from) continue;
      const planId = events.find((e) => e.plan_id)?.plan_id ?? null;
      recordForcedStop({ session_id: sid, plan_id: planId, dangling_from: from }, deps);
      recorded++;
    }
  } catch {
    // fail-open
  }
  return recorded;
}

/**
 * managed docs role への分類リクエスト (prompt + JSON schema) を生成。
 * raw API を持たない — agent/CLI がこの contract を docs role に渡し結果を --apply で記録する。
 */
export function emitClassifyRequest(text: string): string {
  return JSON.stringify(
    {
      role: "docs",
      task: "強制停止後のユーザーメッセージを分類する",
      instruction:
        "次の text を分類せよ。category: ユーザー自身の誤操作/気変わり='mistake' / AI への是正='feedback'。attention: 罵倒・強否定・同論点での連続停止='high' / それ以外='low'。曖昧なら category='feedback' に倒す。",
      output_schema: {
        category: "mistake|feedback",
        attention: "low|high",
        reason: "string (短評)",
      },
      text,
    },
    null,
    2,
  );
}
