import type { TargetPlacementRow, TransitionalPlacementRow } from "../schema/file-placement.ts";
import { canonicalPath, PROTECTED_ROOTS } from "../schema/file-placement.ts";

/**
 * 段階 3 の目標構造の行の整合・移動の生成・classify (Issue #2412)。
 * 正本の仕様: dev/docs/design/harness/L6-function-design/target-placement-registry.md §5・§6・§10。
 * 純関数だけを置く。git と file system は move-table-generation.ts が読む。
 */

export interface RowsViolation {
  code:
    | "target_overlap"
    | "source_overlap"
    | "transitional_overlap"
    | "keep_uncovered"
    | "tool_root_misplaced"
    | "path_form_invalid"
    | "owner_missing";
  ids: string[];
}

export interface GeneratedMove {
  from: string;
  to: string;
  kind: "file" | "dir";
}

export type RowsToMovesResult =
  | {
      ok: true;
      moves: GeneratedMove[];
      report: {
        transitional: { id: string; ownerIssue: number; files: number }[];
        emptyLayerRows: string[];
      };
    }
  | { ok: false; code: "source_missing" | "coverage_gap" | "coverage_overlap"; detail: string[] };

export interface TargetClassification {
  status: "placed" | "unplaced" | "outside-governed";
  suggestedPaths: readonly string[];
}

export const STAGE3_GOVERNED_ROOTS = ["product", "dev", "src", "docs", "tests", "scripts"] as const;
const GENERATED_ROOT_FILES = ["CLAUDE.md", "AGENTS.md"];

const isSubtree = (p: string): boolean => p.endsWith("/");
const strip = (p: string): string => (isSubtree(p) ? p.slice(0, -1) : p);
const norm = (p: string): string => canonicalPath(strip(p));
const byBytes = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));

function validForm(p: string): boolean {
  if (p.includes("\\") || p.includes("\u0000")) return false;
  const body = strip(p);
  if (body === "" || body.startsWith("/") || body.endsWith("/")) return false;
  return body.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

/** a と b が正規形で同じか、祖先・子孫の関係にある。 */
function related(a: string, b: string): boolean {
  const x = norm(a);
  const y = norm(b);
  return x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
}

/** path (repo 相対、末尾の / なし) が row の path (subtree か file) に当たる。 */
function covers(rowPath: string, path: string): boolean {
  const c = canonicalPath(path);
  if (!isSubtree(rowPath)) return c === canonicalPath(rowPath);
  // subtree 行は、その dir 自身 (末尾 / なし) と配下の path を覆う。
  return c === norm(rowPath) || c.startsWith(canonicalPath(rowPath));
}

const layerPrefix = (n: number): string => `L${n}-`;
const parentOf = (p: string): string =>
  p.includes("/") ? `${p.slice(0, p.lastIndexOf("/"))}/` : "";
const baseName = (p: string): string => p.slice(p.lastIndexOf("/") + 1);

function layerMatch(
  row: Extract<TargetPlacementRow, { form: "layer-files" }>,
  path: string,
): string | null {
  if (canonicalPath(parentOf(path)) !== canonicalPath(row.sourceDir)) return null;
  const name = baseName(path);
  if (!name.startsWith(layerPrefix(row.fromLayer))) return null;
  return `${row.target}${layerPrefix(row.toLayer)}${name.slice(layerPrefix(row.fromLayer).length)}`;
}

function rowSources(row: TargetPlacementRow): string[] {
  if (row.form === "layer-files") return [row.sourceDir];
  return row.source !== null && row.source !== row.target ? [row.source] : [];
}

type LayerRow = Extract<TargetPlacementRow, { form: "layer-files" }>;

/** layer-files の行の sourceDir の真の下にある path が、その行の L<n>- に当たらない (sourceDir の共有を許す) か。 */
function layerCompatible(layer: LayerRow, other: string): boolean {
  if (!covers(layer.sourceDir, strip(other))) return false;
  return isSubtree(other) || layerMatch(layer, other) === null;
}

export function checkTargetPlacementRows(input: {
  rows: readonly TargetPlacementRow[];
  transitional: readonly TransitionalPlacementRow[];
  selectedIds: readonly string[];
}): { ok: boolean; violations: RowsViolation[] } {
  const violations: RowsViolation[] = [];
  const add = (code: RowsViolation["code"], ...ids: string[]): void => {
    violations.push({ code, ids: [...ids].sort(byBytes) });
  };
  const { rows, transitional } = input;
  const selected = new Set(input.selectedIds);

  for (const row of rows) {
    const paths = row.form === "layer-files" ? [row.target, row.sourceDir] : [row.target];
    if (row.form === "path" && row.source !== null) paths.push(row.source);
    if (row.form === "path") paths.push(...(row.keep ?? []));
    const formOk =
      paths.every(validForm) &&
      (row.form === "layer-files"
        ? isSubtree(row.target) && isSubtree(row.sourceDir)
        : row.source === null || isSubtree(row.source) === isSubtree(row.target));
    if (!formOk) {
      add("path_form_invalid", row.id);
      continue;
    }
    const rootFile = !row.target.includes("/");
    const inProductOrDev = /^(product|dev)\//.test(row.target);
    if (row.placementClass === "tool-root" ? !rootFile : !inProductOrDev)
      add("tool_root_misplaced", row.id);
    if (row.form === "path") {
      for (const keep of row.keep ?? []) {
        const inside =
          row.source !== null &&
          isSubtree(row.source) &&
          isSubtree(keep) &&
          covers(row.source, strip(keep)) &&
          norm(keep) !== norm(row.source);
        if (!inside || !transitional.some((t) => norm(t.path) === norm(keep)))
          add("keep_uncovered", row.id);
      }
    }
  }
  for (const t of transitional) {
    if (!validForm(t.path)) add("path_form_invalid", t.id);
    if (!Number.isInteger(t.ownerIssue) || t.ownerIssue <= 0 || t.reason.trim() === "")
      add("owner_missing", t.id);
  }
  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      const a = rows[i] as TargetPlacementRow;
      const b = rows[j] as TargetPlacementRow;
      const bothLayers = a.form === "layer-files" && b.form === "layer-files";
      if (!(bothLayers && norm(a.target) === norm(b.target)) && related(a.target, b.target))
        add("target_overlap", a.id, b.id);
      if (
        a.form === "layer-files" &&
        b.form === "layer-files" &&
        norm(a.sourceDir) === norm(b.sourceDir)
      ) {
        // 同じ sourceDir の行は L<n>- の接頭辞で分ける (L6 §5)。fromLayer が重なると同じ file を二度動かす。
        if (a.fromLayer === b.fromLayer) add("source_overlap", a.id, b.id);
        continue;
      }
      for (const sa of rowSources(a)) {
        for (const sb of rowSources(b)) {
          if (!related(sa, sb)) continue;
          const ok =
            (a.form === "layer-files" && b.form === "path" && layerCompatible(a, sb)) ||
            (b.form === "layer-files" && a.form === "path" && layerCompatible(b, sa));
          if (!ok) add("source_overlap", a.id, b.id);
        }
      }
    }
  }
  for (let i = 0; i < transitional.length; i++) {
    for (let j = i + 1; j < transitional.length; j++) {
      const a = transitional[i] as TransitionalPlacementRow;
      const b = transitional[j] as TransitionalPlacementRow;
      if (related(a.path, b.path)) add("transitional_overlap", a.id, b.id);
    }
    const t = transitional[i] as TransitionalPlacementRow;
    for (const row of rows) {
      if (!selected.has(row.id)) continue;
      if (row.form === "path" && (row.keep ?? []).some((k) => norm(k) === norm(t.path))) continue;
      for (const s of rowSources(row)) {
        if (!related(s, t.path)) continue;
        if (row.form === "layer-files" && layerCompatible(row, t.path)) continue;
        add("transitional_overlap", row.id, t.id);
      }
    }
  }
  return { ok: violations.length === 0, violations };
}

function keepMoves(input: {
  row: Extract<TargetPlacementRow, { form: "path" }>;
  source: string;
  files: readonly string[];
  trees: ReadonlySet<string>;
}): GeneratedMove[] {
  const { row, source, files, trees } = input;
  const keeps = (row.keep ?? []).map(strip);
  const moves: GeneratedMove[] = [];
  const visit = (dir: string): void => {
    const children = new Set<string>();
    for (const f of files) {
      if (!f.startsWith(`${dir}/`)) continue;
      children.add(`${dir}/${f.slice(dir.length + 1).split("/")[0]}`);
    }
    for (const child of [...children].sort(byBytes)) {
      if (keeps.includes(child)) continue;
      const to = `${strip(row.target)}${child.slice(source.length)}`;
      if (keeps.some((k) => k.startsWith(`${child}/`))) visit(child);
      else moves.push({ from: child, to, kind: trees.has(child) ? "dir" : "file" });
    }
  };
  visit(source);
  return moves;
}

export function rowsToMoves(input: {
  rows: readonly TargetPlacementRow[];
  transitional: readonly TransitionalPlacementRow[];
  selectedIds: readonly string[];
  trackedFiles: readonly string[];
  trackedTrees: readonly string[];
}): RowsToMovesResult {
  const selected = new Set(input.selectedIds);
  const files = [...input.trackedFiles].sort(byBytes);
  const fileSet = new Set(files);
  const trees = new Set(input.trackedTrees);
  const rows = [...input.rows]
    .sort((a, b) => byBytes(a.id, b.id))
    .filter((r) => selected.has(r.id));
  const moves: GeneratedMove[] = [];
  const emptyLayerRows: string[] = [];
  const missing: string[] = [];
  for (const row of rows) {
    if (row.form === "layer-files") {
      const found = files.flatMap((f) => {
        const to = layerMatch(row, f);
        return to === null ? [] : [{ from: f, to, kind: "file" as const }];
      });
      if (found.length === 0) emptyLayerRows.push(row.id);
      moves.push(...found);
      continue;
    }
    if (row.source === null || row.source === row.target) continue;
    const source = strip(row.source);
    if (isSubtree(row.source) ? !trees.has(source) : !fileSet.has(source)) {
      missing.push(row.id);
      continue;
    }
    if (!isSubtree(row.source)) moves.push({ from: source, to: row.target, kind: "file" });
    else if ((row.keep ?? []).length === 0)
      moves.push({ from: source, to: strip(row.target), kind: "dir" });
    else moves.push(...keepMoves({ row, source, files, trees }));
  }
  if (missing.length > 0)
    return { ok: false, code: "source_missing", detail: missing.sort(byBytes) };

  const toolRoot = input.rows.filter((r) => r.placementClass === "tool-root").map((r) => r.target);
  const gaps: string[] = [];
  const overlaps: string[] = [];
  const counts = new Map<string, number>();
  for (const file of files) {
    let hits = 0;
    for (const m of moves) if (file === m.from || file.startsWith(`${m.from}/`)) hits++;
    for (const t of input.transitional) {
      if (covers(t.path, file)) {
        hits++;
        counts.set(t.id, (counts.get(t.id) ?? 0) + 1);
      }
    }
    if (toolRoot.includes(file)) hits++;
    const top = file.split("/")[0] as string;
    if ((PROTECTED_ROOTS as readonly string[]).includes(top) || GENERATED_ROOT_FILES.includes(file))
      hits++;
    if (hits === 0) gaps.push(file);
    if (hits > 1) overlaps.push(file);
  }
  if (gaps.length > 0) return { ok: false, code: "coverage_gap", detail: gaps };
  if (overlaps.length > 0) return { ok: false, code: "coverage_overlap", detail: overlaps };
  return {
    ok: true,
    moves: moves.sort((a, b) => byBytes(a.from, b.from)),
    report: {
      transitional: [...input.transitional]
        .filter((t) => counts.has(t.id))
        .sort((a, b) => byBytes(a.id, b.id))
        .map((t) => ({ id: t.id, ownerIssue: t.ownerIssue, files: counts.get(t.id) ?? 0 })),
      emptyLayerRows: emptyLayerRows.sort(byBytes),
    },
  };
}

export function classifyTargetPlacement(input: {
  rows: readonly TargetPlacementRow[];
  transitional: readonly TransitionalPlacementRow[];
  selectedIds: readonly string[];
  isIgnored: (path: string) => boolean;
}): { classify(path: string): TargetClassification } {
  const selected = new Set(input.selectedIds);
  const placedPaths = [
    ...input.rows.filter((r) => r.placementClass !== "tool-root").map((r) => r.target),
    ...input.transitional.map((t) => t.path),
  ];
  const classifyOnly = (path: string): TargetClassification["status"] => {
    if (input.isIgnored(path)) return "outside-governed";
    const top = canonicalPath(path.split("/")[0] as string);
    if (!path.includes("/") || !(STAGE3_GOVERNED_ROOTS as readonly string[]).includes(top))
      return "outside-governed";
    return placedPaths.some((p) => covers(p, path)) ? "placed" : "unplaced";
  };
  const suggest = (path: string): string[] => {
    const out = new Set<string>();
    for (const row of input.rows) {
      if (!selected.has(row.id)) continue;
      if (row.form === "layer-files") {
        const to = layerMatch(row, path);
        if (to !== null) out.add(to);
        continue;
      }
      if (row.source === null || row.source === row.target || !covers(row.source, path)) continue;
      if ((row.keep ?? []).some((k) => covers(k, path))) continue;
      out.add(isSubtree(row.source) ? `${row.target}${path.slice(row.source.length)}` : row.target);
    }
    return [...out].filter((p) => p !== path && classifyOnly(p) === "placed").sort(byBytes);
  };
  return {
    classify(path: string): TargetClassification {
      const status = classifyOnly(path);
      return { status, suggestedPaths: status === "unplaced" ? suggest(path) : [] };
    },
  };
}
