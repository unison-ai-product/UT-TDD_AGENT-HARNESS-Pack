import type { TreeEntry } from "./git-tree.ts";
import { destinationOf } from "./independent-check-inputs.ts";
import type { AdmittedReport, ResolutionRow } from "./independent-check-types.ts";
import { expectedHeadOffsets } from "./independent-offset-map.ts";

export interface KeepTrees {
  /** T0′ (有効 tree があればそれ、無ければ T0)。 */
  source: Map<string, TreeEntry>;
  head: Map<string, TreeEntry>;
  blobs: Map<string, Buffer>;
}

export interface KeepLineage {
  file: string;
  head_file: string;
  source_blob: string;
  source_offset: number;
  source_end: number;
  text: string;
  delta: number;
  head_blob: string;
  head_offset: number;
  head_end: number;
}

const len = (text: string): number => Buffer.byteLength(text);

function equalsAt(bytes: Buffer | undefined, offset: number, text: string): boolean {
  const want = Buffer.from(text, "utf8");
  return !!bytes && bytes.subarray(offset, offset + want.length).equals(want);
}

/** keep の source tuple (T0′ 上) と exact head の対応 span を検証する。証明できなければ null。 */
export function proveKeep(input: {
  row: ResolutionRow;
  trees: KeepTrees;
  admitted: AdmittedReport;
  mappedOffsets?: Map<number, number> | null;
}): KeepLineage | null {
  const { row, trees, admitted, mappedOffsets } = input;
  const entry = trees.source.get(row.file);
  const source = trees.blobs.get(row.blob);
  if (!entry || entry.oid !== row.blob || !source || !equalsAt(source, row.offset, row.text)) {
    return null;
  }
  const headFile = destinationOf(row.file, admitted.moves);
  const headEntry = trees.head.get(headFile);
  const sameRows = admitted.resolution.rows.filter((r) => r.file === row.file);
  const noOps = admitted.noOps.filter((o) => o.file === row.file);
  const expected =
    mappedOffsets === undefined && headEntry
      ? expectedHeadOffsets({
          sourceFile: row.file,
          sourcePaths: new Set(trees.source.keys()),
          source,
          head: trees.blobs.get(headEntry.oid) ?? Buffer.alloc(0),
          moves: admitted.moves,
          rows: sameRows,
          noOps,
          anchors: [row.offset],
          urls: admitted.urls,
        })
      : mappedOffsets;
  const headOffset = expected?.get(row.offset);
  if (headOffset === undefined) return null;
  const delta = headOffset - row.offset;
  if (!headEntry || !equalsAt(trees.blobs.get(headEntry.oid), headOffset, row.text)) return null;
  return {
    file: row.file,
    head_file: headFile,
    source_blob: row.blob,
    source_offset: row.offset,
    source_end: row.offset + len(row.text),
    text: row.text,
    delta,
    head_blob: headEntry.oid,
    head_offset: headOffset,
    head_end: headOffset + len(row.text),
  };
}
