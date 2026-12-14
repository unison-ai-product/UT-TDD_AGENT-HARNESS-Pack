import type { TraceImpactNode, TraceImpactResult } from "../trace/impact.ts";

/**
 * 要件変更の単位 (Issue) の影響一覧。L6: change-unit-impact.md (Issue #2483)。
 * oracle: CANDIDATE-U-CHGUNIT-001..006。判定は本文の文字列だけを入力にする純関数。
 */
export type ImpactState = "pending" | "done" | "waived";
export type ImpactDirection = "root" | "upstream" | "downstream" | "test";

export interface ImpactItem {
  specId: string;
  kind: string;
  layer: string;
  direction: ImpactDirection;
  ownerPath: string;
  state: ImpactState;
  reason: string;
}

export interface ParsedBlock {
  root: string;
  items: ImpactItem[];
  start: number;
  end: number;
}

export type ClosureFindingCode =
  | "no-impact-block"
  | "empty-impact-list"
  | "pending-impact"
  | "waiver-without-reason"
  | "malformed-block"
  | "missing-impact"
  | "impact-unverifiable"
  | "residual-change-document";

export interface ClosureFinding {
  code: ClosureFindingCode;
  specId?: string;
}

const OPEN = "<!-- ut-tdd:change-impact";
const CLOSE = "<!-- /ut-tdd:change-impact -->";
const MARK: Record<ImpactState, string> = { pending: " ", done: "x", waived: "-" };
const WAIVER_LABEL = "対象外:";

function formatItem(item: ImpactItem): string {
  const cols = [item.specId, item.kind, item.layer, item.direction, item.ownerPath];
  if (item.state === "waived") cols.push(`${WAIVER_LABEL} ${item.reason}`);
  return `- [${MARK[item.state]}] ${cols.join(" | ")}`;
}

function toItem(node: TraceImpactNode, direction: ImpactDirection): ImpactItem {
  return {
    specId: node.spec_id,
    kind: node.spec_kind,
    layer: node.layer,
    direction,
    ownerPath: node.owner_path,
    state: "pending",
    reason: "",
  };
}

export function renderImpactBlock(result: TraceImpactResult, prior?: ParsedBlock): string {
  if (!result.root) throw new Error("impact result has no root");
  const ordered: ImpactItem[] = [toItem(result.root, "root")];
  for (const node of result.upstream) ordered.push(toItem(node, "upstream"));
  for (const node of result.downstream) ordered.push(toItem(node, "downstream"));
  for (const node of result.tests) ordered.push(toItem(node, "test"));
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const item of ordered) {
    if (seen.has(item.specId)) continue;
    seen.add(item.specId);
    const old = prior?.items.find((p) => p.specId === item.specId);
    const merged = old ? { ...item, state: old.state, reason: old.reason } : item;
    lines.push(formatItem(merged));
  }
  return [`${OPEN} root=${result.root.spec_id} -->`, ...lines, CLOSE].join("\n");
}

export function attachImpactBlock(body: string, block: string): string {
  const parsed = parseImpactBlock(body);
  if (typeof parsed === "object") {
    return body.slice(0, parsed.start) + block + body.slice(parsed.end);
  }
  const sep = body.length === 0 || body.endsWith("\n\n") ? "" : body.endsWith("\n") ? "\n" : "\n\n";
  return `${body}${sep}${block}\n`;
}

function parseItemLine(line: string): ImpactItem | undefined {
  const m = /^- \[([ x-])\] (.*)$/.exec(line);
  if (!m) return undefined;
  const cols = (m[2] ?? "").split(" | ");
  if (cols.length < 5) return undefined;
  const [specId = "", kind = "", layer = "", direction = "", ownerPath = "", waiver = ""] = cols;
  const state: ImpactState = m[1] === "x" ? "done" : m[1] === "-" ? "waived" : "pending";
  const reason = waiver.startsWith(WAIVER_LABEL) ? waiver.slice(WAIVER_LABEL.length).trim() : "";
  return { specId, kind, layer, direction: direction as ImpactDirection, ownerPath, state, reason };
}

export function parseImpactBlock(body: string): ParsedBlock | "malformed" | undefined {
  const opens = body.split(OPEN).length - 1;
  const closes = body.split(CLOSE).length - 1;
  if (opens === 0 && closes === 0) return undefined;
  if (opens !== 1 || closes !== 1) return "malformed";
  const start = body.indexOf(OPEN);
  const headEnd = body.indexOf("-->", start);
  const closeAt = body.indexOf(CLOSE);
  if (headEnd < 0 || closeAt < headEnd) return "malformed";
  const root = /root=(\S+)/.exec(body.slice(start, headEnd))?.[1] ?? "";
  const items: ImpactItem[] = [];
  for (const raw of body.slice(headEnd + 3, closeAt).split("\n")) {
    const line = raw.trim();
    if (line === "") continue;
    const item = parseItemLine(line);
    if (!item) return "malformed";
    items.push(item);
  }
  return { root, items, start, end: closeAt + CLOSE.length };
}

export interface ClosureContext {
  /** trace から再計算した期待の影響 ID (root を含む)。undefined は検証不能として fail-closed。 */
  expectedIds: readonly string[] | undefined;
  /** 正本の外に残る、この変更の単位の diff の file (path)。undefined は diff が解決できず検証不能。 */
  residualDocs: readonly string[] | undefined;
}

/** 期待集合の ID を ParsedBlock の root と照合するための展開 (trace の結果から)。 */
export function expectedImpactIds(result: TraceImpactResult): string[] | undefined {
  if (!result.ok || !result.root) return undefined;
  const ids = new Set<string>([result.root.spec_id]);
  for (const n of [...result.upstream, ...result.downstream, ...result.tests]) ids.add(n.spec_id);
  return [...ids];
}

export function evaluateChangeClosure(
  body: string,
  ctx: ClosureContext,
): { ok: boolean; findings: ClosureFinding[] } {
  const parsed = parseImpactBlock(body);
  if (parsed === undefined) return fail([{ code: "no-impact-block" }]);
  if (parsed === "malformed") return fail([{ code: "malformed-block" }]);
  if (parsed.items.length === 0) return fail([{ code: "empty-impact-list" }]);
  const findings: ClosureFinding[] = [];
  if (ctx.expectedIds === undefined) findings.push({ code: "impact-unverifiable" });
  else {
    const present = new Set(parsed.items.map((i) => i.specId));
    for (const id of ctx.expectedIds) {
      if (!present.has(id)) findings.push({ code: "missing-impact", specId: id });
    }
  }
  if (ctx.residualDocs === undefined) {
    if (!findings.some((f) => f.code === "impact-unverifiable")) {
      findings.push({ code: "impact-unverifiable" });
    }
  } else {
    for (const path of ctx.residualDocs) {
      findings.push({ code: "residual-change-document", specId: path });
    }
  }
  for (const item of parsed.items) {
    if (item.state === "pending") findings.push({ code: "pending-impact", specId: item.specId });
    else if (item.state === "waived" && item.reason === "") {
      findings.push({ code: "waiver-without-reason", specId: item.specId });
    }
  }
  return findings.length > 0 ? fail(findings) : { ok: true, findings: [] };
}

function fail(findings: ClosureFinding[]): { ok: false; findings: ClosureFinding[] } {
  return { ok: false, findings };
}
