import { canonicalizeVModelPath } from "../shared/design-root.ts";

/**
 * AC-046 下書き Issue の開始可否 (L6 `draft-issue-readiness.md`、#2477)。
 * 純粋関数だけを置く。GitHub・Git・filesystem・review custody を読まない。
 */

export type DraftReadiness =
  | { state: "ready" }
  | { state: "blocked"; reason: string }
  | { state: "unknown"; reason: string };

export interface DraftEvidenceInput {
  sourceChecks: DraftReadiness[];
  reviewChecks: DraftReadiness[];
}

/** `forward.yml` が生成する節の見出し。 */
export const UPSTREAM_DESIGN_HEADING = "### 上流の設計 revision";

export interface UpstreamRef {
  path: string;
  revision: string;
}

export type UpstreamRefs = { ok: true; refs: UpstreamRef[] } | { ok: false; reason: string };

const REF_PATTERN = /^([^@\s]+)@([0-9a-f]{40})$/;
const PATH_ROOTS = ["docs/design/", "docs/test-design/"];

function validPath(path: string): boolean {
  const canonical = canonicalizeVModelPath(path);
  if (!PATH_ROOTS.some((root) => canonical.startsWith(root))) return false;
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path) || path.includes("\\")) return false;
  return path.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..");
}

/** Issue 本文に `### 上流の設計 revision` 節があるか (AC-046 対象の marker)。 */
export function hasUpstreamDesignSection(body: string): boolean {
  return body.split(/\r?\n/).some((line) => line.trim() === UPSTREAM_DESIGN_HEADING);
}

/** AC-046 対象: `forward` ラベルの完全一致、または upstream_design 節の存在。 */
export function isAc046Target(labels: readonly string[], body: string): boolean {
  return labels.includes("forward") || hasUpstreamDesignSection(body);
}

/** 節をちょうど 1 つ持ち、全行が `<path>@<40 桁 sha>` で path が重複しないときだけ ok。 */
export function parseUpstreamRefs(body: string): UpstreamRefs {
  const lines = body.split(/\r?\n/);
  const starts = lines.flatMap((line, i) => (line.trim() === UPSTREAM_DESIGN_HEADING ? [i] : []));
  if (starts.length !== 1) return { ok: false, reason: "upstream-design-section" };
  const refs: UpstreamRef[] = [];
  for (const line of lines.slice((starts[0] as number) + 1)) {
    if (/^#{1,6}\s/.test(line)) break;
    const text = line.trim();
    if (text === "" || text === "_No response_") continue;
    const m = REF_PATTERN.exec(text);
    if (m === null || !validPath(m[1] as string)) return { ok: false, reason: "reference-format" };
    refs.push({ path: m[1] as string, revision: m[2] as string });
  }
  if (refs.length === 0) return { ok: false, reason: "source-reference-missing" };
  if (new Set(refs.map((r) => r.path)).size !== refs.length)
    return { ok: false, reason: "reference-duplicated" };
  return { ok: true, refs };
}

/** source、review の順に決定的に集約する (blocked を unknown より優先)。 */
export function evaluateDraftReadiness(input: DraftEvidenceInput): DraftReadiness {
  const { sourceChecks, reviewChecks } = input;
  if (sourceChecks.length === 0) return { state: "blocked", reason: "source-reference-missing" };
  if (sourceChecks.length !== reviewChecks.length)
    return { state: "blocked", reason: "evidence-cardinality-mismatch" };
  const all = [...sourceChecks, ...reviewChecks];
  const blocked = all.find((c) => c.state === "blocked");
  if (blocked !== undefined) return blocked;
  const unknown = all.find((c) => c.state === "unknown");
  return unknown ?? { state: "ready" };
}

/** 本文から readiness を決める。取得は port に委ね、throw は unknown にする。 */
export interface DraftEvidencePorts {
  sourceCheck: (ref: UpstreamRef) => DraftReadiness;
  reviewCheck: (ref: UpstreamRef) => DraftReadiness;
}

export function readinessOfBody(body: string, ports: DraftEvidencePorts): DraftReadiness {
  const parsed = parseUpstreamRefs(body);
  if (!parsed.ok) return { state: "blocked", reason: parsed.reason };
  const guard = (check: (ref: UpstreamRef) => DraftReadiness, ref: UpstreamRef): DraftReadiness => {
    try {
      return check(ref);
    } catch {
      return { state: "unknown", reason: "check-failed" };
    }
  };
  return evaluateDraftReadiness({
    sourceChecks: parsed.refs.map((r) => guard(ports.sourceCheck, r)),
    reviewChecks: parsed.refs.map((r) => guard(ports.reviewCheck, r)),
  });
}
