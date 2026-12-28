export type HMoveNamingTuple =
  | { kind: "test-design-naming"; targetPath: string; sourcePath: string }
  | { kind: "tdn.layer_uncovered"; targetLayer: string };
export type HMoveFinding = HMoveNamingTuple | { kind: "other" | "compiler"; code: string };
export interface HMoveMapping {
  from: string;
  to: string;
  kind: "file" | "dir";
}
export interface HMoveT0File {
  path: string;
  content: string;
}
export interface HMoveTestDesignLayerSets {
  target: ReadonlySet<string>;
  targetCoverage: ReadonlySet<string>;
  unreadable?: boolean;
}

const ROOT = "docs/test-design/harness/";
const FILE_LAYER = /^(L\d+)-[a-z0-9]+(?:-[a-z0-9]+)*-test-design\.md$/i;
const TARGET_DIR = /^(L\d+)-[a-z0-9]+(?:-[a-z0-9]+)*$/i;

function normalize(path: string): string | null {
  if (path.includes("\\") || path.startsWith("/") || path.split("/").includes("..")) return null;
  return path.replace(/\/$/, "");
}

function layerFromPath(path: string): string | null {
  const segments = path.split("/");
  const rootIndex = segments.lastIndexOf("harness");
  const dir = rootIndex >= 0 ? segments[rootIndex + 1]?.match(TARGET_DIR) : null;
  if (dir) return dir[1].toUpperCase();
  const file = segments.at(-1)?.match(FILE_LAYER);
  return file?.[1].toUpperCase() ?? null;
}

function movedPath(path: string, moves: readonly HMoveMapping[]): string | null {
  const normalized = normalize(path);
  if (!normalized) return null;
  const matches = moves.flatMap((move) => {
    const from = normalize(move.from);
    const to = normalize(move.to);
    if (!from || !to) return [];
    if (move.kind === "file") return normalized === from ? [to] : [];
    return normalized.startsWith(`${from}/`) ? [`${to}${normalized.slice(from.length)}`] : [];
  });
  return matches.length === 1 ? matches[0] : matches.length === 0 ? normalized : null;
}

function executedLayer(content: string): string | null {
  const fm = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!fm) return null;
  const match = fm[1].match(/^executed_at_layer:\s*(["']?)(L\d+)\1\s*(?:#.*)?$/m);
  return match?.[2]?.toUpperCase() ?? null;
}

function tupleKey(value: HMoveFinding): string {
  return JSON.stringify(
    value.kind === "test-design-naming"
      ? [value.kind, value.targetPath, value.sourcePath]
      : value.kind === "tdn.layer_uncovered"
        ? [value.kind, value.targetLayer]
        : [value.kind, value.code],
  );
}

function subtract(
  head: readonly HMoveFinding[],
  baseline: readonly HMoveFinding[],
): HMoveFinding[] {
  const remaining = new Map<string, number>();
  for (const finding of baseline) {
    const key = tupleKey(finding);
    remaining.set(key, (remaining.get(key) ?? 0) + 1);
  }
  const result: HMoveFinding[] = [];
  for (const finding of head) {
    const key = tupleKey(finding);
    const count = remaining.get(key) ?? 0;
    if (count > 0) remaining.set(key, count - 1);
    else result.push(finding);
  }
  return result;
}

function sameMultiset(left: readonly HMoveFinding[], right: readonly HMoveFinding[]): boolean {
  if (left.length !== right.length) return false;
  const counts = new Map<string, number>();
  for (const item of left) {
    const key = tupleKey(item);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const item of right) {
    const key = tupleKey(item);
    const count = counts.get(key) ?? 0;
    if (!count) return false;
    counts.set(key, count - 1);
  }
  return true;
}

export function deriveHMoveNamingD(input: {
  t0Files: readonly HMoveT0File[];
  moves: readonly HMoveMapping[];
  layers: HMoveTestDesignLayerSets;
}): { ok: true; findings: HMoveNamingTuple[] } | { ok: false; code: string } {
  const layers = input.layers;
  if (layers.unreadable) return { ok: false, code: "registry_unreadable" };
  const targetDocs = new Map<
    string,
    { source: string; targetLayer: string; changed: boolean; mismatch: boolean }
  >();
  for (const file of input.t0Files) {
    const source = normalize(file.path);
    if (!source?.startsWith(ROOT) || !source.toLowerCase().endsWith(".md")) {
      return { ok: false, code: "invalid_t0_path" };
    }
    const target = movedPath(source, input.moves);
    if (!target || (!target.startsWith(ROOT) && !target.startsWith("dev/"))) {
      return { ok: false, code: "ambiguous_move" };
    }
    if (target === source) continue;
    const sourceLayer = layerFromPath(source);
    const targetLayer = layerFromPath(target);
    if (!sourceLayer || !targetLayer || !layers.target.has(targetLayer)) {
      return { ok: false, code: "unresolvable_layer" };
    }
    if (targetDocs.has(target)) return { ok: false, code: "duplicate_target" };
    targetDocs.set(target, {
      source,
      targetLayer,
      changed: sourceLayer !== targetLayer,
      mismatch: executedLayer(file.content) !== targetLayer,
    });
  }
  const findings: HMoveNamingTuple[] = [];
  const mismatchesByLayer = new Map<string, number>();
  const docsByLayer = new Map<string, number>();
  const validByLayer = new Set<string>();
  for (const [targetPath, doc] of targetDocs) {
    docsByLayer.set(doc.targetLayer, (docsByLayer.get(doc.targetLayer) ?? 0) + 1);
    if (doc.changed && doc.mismatch) {
      findings.push({ kind: "test-design-naming", targetPath, sourcePath: doc.source });
      mismatchesByLayer.set(doc.targetLayer, (mismatchesByLayer.get(doc.targetLayer) ?? 0) + 1);
    } else if (!doc.mismatch) validByLayer.add(doc.targetLayer);
  }
  for (const layer of layers.targetCoverage) {
    const count = docsByLayer.get(layer) ?? 0;
    if (count > 0 && mismatchesByLayer.get(layer) === count && !validByLayer.has(layer)) {
      findings.push({ kind: "tdn.layer_uncovered", targetLayer: layer });
    }
  }
  return { ok: true, findings };
}

export function compareHMoveDoctorFindings(input: {
  phase: "H_move" | "H_partial" | "H_final";
  expectedD: readonly HMoveNamingTuple[];
  t0Findings: readonly HMoveFinding[];
  headFindings: readonly HMoveFinding[];
}): { ok: boolean; code?: string; newFindings: HMoveFinding[] } {
  const newFindings = subtract(input.headFindings, input.t0Findings);
  if (input.phase !== "H_move") {
    return newFindings.length === 0
      ? { ok: true, newFindings }
      : { ok: false, code: "new_findings_after_move", newFindings };
  }
  if (
    newFindings.some(
      (finding) => finding.kind !== "test-design-naming" && finding.kind !== "tdn.layer_uncovered",
    )
  ) {
    return { ok: false, code: "non_naming_finding", newFindings };
  }
  return sameMultiset(newFindings, input.expectedD)
    ? { ok: true, newFindings }
    : { ok: false, code: "naming_multiset_mismatch", newFindings };
}
