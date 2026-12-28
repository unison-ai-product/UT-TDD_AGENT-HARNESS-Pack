import type { TreeEntry } from "./git-tree.ts";
import { blobsByOid, destinationOf, sourceOf } from "./independent-check-inputs.ts";
import type {
  AdmittedReport,
  Check6FailureReason,
  ReportOccurrence,
} from "./independent-check-types.ts";
import { type KeepLineage, proveKeep } from "./independent-keep-lineage.ts";
import { expectedHeadOffsets } from "./independent-offset-map.ts";
import { provePinnedEntryHit } from "./independent-pinned-entry.ts";
import { type RawHit, scanOldPaths } from "./independent-raw-scan.ts";
import {
  bindTemplateDesignations,
  type TemplateBindingOccurrence,
} from "./independent-template-binding.ts";

// §4 の除外 (閉じたリスト)。
const EXCLUDED_PREFIXES = [
  "docs/archive/",
  "docs/governance/candidates/v4-roadmap/migration/",
  ".ut-tdd/",
  "docs/handover/",
  "docs/migration/",
];

export interface HeadScanInput {
  dir: string;
  admitted: AdmittedReport;
  t0: Map<string, TreeEntry>;
  /** T0′ (有効 tree が無ければ T0 と同じ)。 */
  source: Map<string, TreeEntry>;
  head: Map<string, TreeEntry>;
  rootCanonical?: string;
}

export interface HeadScanResult {
  reasons: Set<Check6FailureReason>;
  evidence: Record<string, unknown>;
}

const under = (path: string): boolean => EXCLUDED_PREFIXES.some((p) => path.startsWith(p));
const same = (a: TreeEntry | undefined, b: TreeEntry): boolean =>
  !!a && a.oid === b.oid && a.mode === b.mode;

type Classification = "excluded" | "scan" | "lineage_mismatch";

/** exact head の file が §4 の除外か。移動された除外は source lineage の不変な blob だけが引き継ぐ。 */
function classify(input: {
  path: string;
  entry: TreeEntry;
  scan: HeadScanInput;
  lineage: Record<string, unknown>[];
}): Classification {
  const { path, entry, scan, lineage } = input;
  const origin = sourceOf(path, scan.admitted.moves);
  if (origin === null || !under(origin)) return "scan";
  const reference = scan.source.get(origin);
  if (origin === path) {
    if (!reference) return "scan";
    return same(reference, entry) ? "excluded" : "lineage_mismatch";
  }
  if (!scan.t0.has(origin) && !reference) return "scan";
  if (!same(scan.t0.get(origin), entry) || !same(reference, entry)) return "lineage_mismatch";
  lineage.push({ source_file: origin, head_file: path, blob: entry.oid, mode: entry.mode });
  return "excluded";
}

type Normalized = "hit" | "unresolved";

function normalize(hit: RawHit, root: string | undefined): Normalized {
  if (hit.absolutePrefix === undefined) return "hit";
  if (root === undefined) return "unresolved";
  const prefix = hit.absolutePrefix.replaceAll("\\", "/");
  const canonicalRoot = root.replaceAll("\\", "/");
  const rootBoundary = canonicalRoot.endsWith("/") ? canonicalRoot : `${canonicalRoot}/`;
  return prefix === rootBoundary ? "hit" : "unresolved";
}

function consumeNoOps(input: {
  hits: RawHit[];
  entries: readonly ReportOccurrence[];
  used: Set<RawHit>;
  reasons: Set<Check6FailureReason>;
  members: ReadonlySet<string>;
}): void {
  const { hits, entries, used, reasons, members } = input;
  for (const o of entries) {
    const head = o.head;
    if (!head || members.has(o.file)) continue;
    const exact = hits.find((h) => h.offset === head.offset);
    if (exact && exact.end === head.end && exact.text === o.text && !used.has(exact)) {
      used.add(exact);
    } else if (hits.some((h) => h.offset < head.end && h.end > head.offset)) {
      reasons.add("no_op_span_not_raw_path_occurrence");
    }
  }
}

function scanFile(input: {
  path: string;
  bytes: Buffer;
  scan: HeadScanInput;
  keeps: readonly KeepLineage[];
  reasons: Set<Check6FailureReason>;
  members: ReadonlySet<string>;
  templateBindings: readonly TemplateBindingOccurrence[];
  pinned?: { start: number; end: number; value: string };
}): number {
  const { path, bytes, scan, keeps, reasons, members, templateBindings, pinned } = input;
  const hits: RawHit[] = [];
  for (const hit of scanOldPaths(bytes, scan.admitted.moves, scan.admitted.urls)) {
    if (
      path === "src/github/design-protection.ts" &&
      pinned &&
      hit.offset === pinned.start &&
      hit.end === pinned.end &&
      hit.text === pinned.value
    )
      continue;
    if (
      templateBindings.some(
        (binding) =>
          binding.file === path && binding.offset === hit.offset && binding.end === hit.end,
      )
    )
      continue;
    if (hit.urlUnresolved) {
      reasons.add("url_occurrence_unresolved");
      continue;
    }
    const verdict = normalize(hit, scan.rootCanonical);
    if (verdict === "unresolved") reasons.add("absolute_path_unresolved");
    if (verdict === "hit") hits.push(hit);
  }
  const used = new Set<RawHit>();
  const noOps = scan.admitted.noOps.filter((o) => o.head?.file === path);
  consumeNoOps({ hits, entries: noOps, used, reasons, members });
  for (const keep of keeps.filter((k) => k.head_file === path)) {
    for (const hit of hits) {
      if (hit.offset >= keep.head_offset && hit.offset < keep.head_end) used.add(hit);
    }
  }
  const leftover = hits.filter((h) => !used.has(h)).length;
  if (leftover > 0) reasons.add("unpermitted_old_path_occurrence");
  return leftover;
}

function proveKeeps(input: HeadScanInput, reasons: Set<Check6FailureReason>): KeepLineage[] {
  const rows = input.admitted.resolution.rows.filter((r) => r.action === "keep");
  const oids = rows.flatMap((r) => {
    const target = input.head.get(destinationOf(r.file, input.admitted.moves));
    return [r.blob, ...(target ? [target.oid] : [])];
  });
  const trees = {
    source: input.source,
    head: input.head,
    blobs: blobsByOid(input.dir, oids),
  };
  const offsetsByFile = new Map<string, Map<number, number> | null>();
  for (const file of new Set(rows.map((row) => row.file))) {
    const fileRows = input.admitted.resolution.rows.filter((row) => row.file === file);
    const first = fileRows[0];
    const headEntry = input.head.get(destinationOf(file, input.admitted.moves));
    const source = first ? trees.blobs.get(first.blob) : undefined;
    const head = headEntry ? trees.blobs.get(headEntry.oid) : undefined;
    offsetsByFile.set(
      file,
      source && head
        ? expectedHeadOffsets({
            sourceFile: file,
            sourcePaths: new Set(input.source.keys()),
            source,
            head,
            moves: input.admitted.moves,
            rows: fileRows,
            noOps: input.admitted.noOps.filter((entry) => entry.file === file),
            anchors: rows.filter((row) => row.file === file).map((row) => row.offset),
            urls: input.admitted.urls,
          })
        : null,
    );
  }
  const proven: KeepLineage[] = [];
  for (const row of rows) {
    const lineage = proveKeep({
      row,
      trees,
      admitted: input.admitted,
      mappedOffsets: offsetsByFile.get(row.file) ?? null,
    });
    if (lineage) proven.push(lineage);
    else reasons.add("keep_source_head_lineage_mismatch");
  }
  return proven;
}

/** exact head の Git blob bytes を独立に走査し、許可されない旧 path の残存を数える。 */
export function scanHead(input: HeadScanInput): HeadScanResult {
  const reasons = new Set<Check6FailureReason>();
  const lineage: Record<string, unknown>[] = [];
  const templateBindings = bindTemplateDesignations({
    dir: input.dir,
    t0: input.t0,
    source: input.source,
    head: input.head,
    moves: input.admitted.moves,
  });
  if (templateBindings.active && !templateBindings.valid) reasons.add("absolute_path_unresolved");
  const keeps = proveKeeps(input, reasons);
  const targets: [string, TreeEntry][] = [];
  for (const [path, entry] of input.head) {
    if (entry.type !== "blob") continue;
    const verdict = classify({ path, entry, scan: input, lineage });
    if (verdict === "lineage_mismatch") reasons.add("excluded_blob_lineage_mismatch");
    if (verdict !== "excluded") targets.push([path, entry]);
  }
  const sourcePin = input.source.get("src/github/design-protection.ts");
  const blobs = blobsByOid(input.dir, [
    ...targets.map(([, e]) => e.oid),
    ...(sourcePin ? [sourcePin.oid] : []),
  ]);
  const pinned = provePinnedEntryHit({
    source: input.source,
    head: input.head,
    blobs,
    moves: input.admitted.moves,
    reportPins: input.admitted.reportPins,
    urls: input.admitted.urls,
  });
  const members = new Set(input.admitted.mPaths);
  for (const m of ["AGENTS.md", "CLAUDE.md", ".claude/CLAUDE.md", "docs/governance/README.md"]) {
    members.add(m);
  }
  let leftover = 0;
  for (const [path, entry] of targets) {
    const bytes = blobs.get(entry.oid);
    if (bytes)
      leftover += scanFile({
        path,
        bytes,
        scan: input,
        keeps,
        reasons,
        members,
        templateBindings: templateBindings.occurrences,
        ...(pinned ? { pinned } : {}),
      });
  }
  return {
    reasons,
    evidence: {
      scanned_file_count: targets.length,
      unpermitted_count: leftover,
      keep_lineage: keeps,
      excluded_lineage: lineage,
      no_op_spans: input.admitted.noOps.map((o) => ({
        file: o.file,
        head_file: o.head?.file,
        head_blob: o.head?.blob,
        head_offset: o.head?.offset,
        head_end: o.head?.end,
        text: o.text,
        class: o.head?.klass,
      })),
    },
  };
}
