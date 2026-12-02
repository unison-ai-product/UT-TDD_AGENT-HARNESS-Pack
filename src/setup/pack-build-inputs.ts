/**
 * The tagged-source build inputs of a Pack: files the producer (`distribution package`) reads from
 * the C1 snapshot but that are not Pack artifacts. The one place that selects them
 * (docs/design/harness/L6-function-design/pack-build-inputs.md §3-§4).
 */
import type { LocalGitObjectReader } from "./release-artifact-resolver.ts";

export const PACK_BUILD_INPUT_FILES: readonly string[] = [
  "docs/governance/node-toolchain-provenance.json",
  "tsconfig.node.json",
  "docs/governance/vmodel-document-catalog.md",
];

export const PACK_BUILD_INPUT_TEMPLATE_RULE = {
  prefix: "docs/templates/vmodel/",
  suffix: ".md",
  excludePrefix: "docs/templates/vmodel/review-examples/",
};

export type PackBuildInputReason =
  | { code: "pack_build_input_missing" | "pack_build_input_untracked"; path: string }
  | { code: "pack_build_input_template_set_empty" };

export type PackBuildInputSelection =
  | { ok: true; paths: readonly string[] }
  | { ok: false; reasons: readonly PackBuildInputReason[] };

const { prefix, suffix, excludePrefix } = PACK_BUILD_INPUT_TEMPLATE_RULE;

const byPath = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

export function selectPackBuildInputs(
  treePaths: readonly string[],
  exists?: (path: string) => boolean,
): PackBuildInputSelection {
  const tree = new Set(treePaths.map((path) => path.replaceAll("\\", "/")));
  const templates = [...tree].filter(
    (path) => path.startsWith(prefix) && path.endsWith(suffix) && !path.startsWith(excludePrefix),
  );
  const reasons: PackBuildInputReason[] = PACK_BUILD_INPUT_FILES.filter((path) => !tree.has(path))
    .sort(byPath)
    .map((path) => ({
      code: exists?.(path) ? "pack_build_input_untracked" : "pack_build_input_missing",
      path,
    }));
  if (templates.length === 0) reasons.push({ code: "pack_build_input_template_set_empty" });
  if (reasons.length > 0) return { ok: false, reasons };
  const paths = [...new Set([...PACK_BUILD_INPUT_FILES, ...templates])].sort(byPath);
  return { ok: true, paths };
}

export interface PackBuildInputBindingReader {
  readonly sourceRepository: string;
  readonly packRepository: string;
  readonly listTree: LocalGitObjectReader["listTree"];
}

export interface PackBuildInputBindingRow {
  readonly path: string;
  readonly sourceOid: string | null;
  readonly packC1Oid: string | null;
  readonly matches: boolean;
}

export type BuildInputBindingResult =
  | {
      readonly ok: true;
      readonly sourceSha: string;
      readonly packC1Sha: string;
      readonly count: number;
      readonly paths: readonly PackBuildInputBindingRow[];
    }
  | {
      readonly ok: false;
      readonly sourceSha: string;
      readonly packC1Sha: string;
      readonly reason: "tree_unavailable" | "selector_rejected" | "blob_missing" | "oid_mismatch";
      readonly paths?: readonly PackBuildInputBindingRow[];
    };

type TreeEntry = { readonly type: "blob" | "commit"; readonly oid: string };

// ls-tree -r -z also emits gitlinks. They must not invalidate unrelated build inputs.
function parseBindingTree(records: Uint8Array): Map<string, TreeEntry> | null {
  const bytes = Buffer.from(records);
  if (bytes.length > 0 && bytes.at(-1) !== 0) return null;
  const entries = new Map<string, TreeEntry>();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let start = 0;
  while (start < bytes.length) {
    const end = bytes.indexOf(0, start);
    if (end <= start) return null;
    const record = bytes.subarray(start, end);
    const tab = record.indexOf(9);
    if (tab < 0) return null;
    if (record.subarray(0, tab).some((byte) => byte > 0x7f)) return null;
    const header = record.subarray(0, tab).toString("ascii");
    const match =
      /^(100644|100755|120000) blob ([a-f0-9]{40})$|^(160000) commit ([a-f0-9]{40})$/.exec(header);
    if (!match) return null;
    let path: string;
    try {
      path = decoder.decode(record.subarray(tab + 1));
    } catch {
      return null;
    }
    if (
      !path ||
      path.startsWith("/") ||
      path.includes("\\") ||
      path.split("/").some((part) => !part || part === "." || part === "..") ||
      entries.has(path)
    )
      return null;
    entries.set(
      path,
      match[2] ? { type: "blob", oid: match[2] } : { type: "commit", oid: match[4] },
    );
    start = end + 1;
  }
  return entries;
}

/** Compare only committed selected blobs; the working trees are never inspected. */
export async function checkPackBuildInputBinding(
  sourceSha: string,
  packC1Sha: string,
  git: PackBuildInputBindingReader,
): Promise<BuildInputBindingResult> {
  const identity = { sourceSha, packC1Sha };
  const unavailable = (): BuildInputBindingResult => ({
    ok: false,
    ...identity,
    reason: "tree_unavailable",
  });
  if (!/^[a-f0-9]{40}$/.test(sourceSha) || !/^[a-f0-9]{40}$/.test(packC1Sha)) return unavailable();
  try {
    const sourceRead = await git.listTree(git.sourceRepository, sourceSha);
    if (!sourceRead.ok) return unavailable();
    const packRead = await git.listTree(git.packRepository, packC1Sha);
    if (!packRead.ok) return unavailable();
    const source = parseBindingTree(sourceRead.records);
    const pack = parseBindingTree(packRead.records);
    if (!source || !pack) return unavailable();
    const selected = selectPackBuildInputs([...source.keys()]);
    if (!selected.ok) return { ok: false, ...identity, reason: "selector_rejected" };
    const paths = selected.paths.map((path) => {
      const sourceEntry = source.get(path);
      const packEntry = pack.get(path);
      const sourceOid = sourceEntry?.type === "blob" ? sourceEntry.oid : null;
      const packC1Oid = packEntry?.type === "blob" ? packEntry.oid : null;
      return { path, sourceOid, packC1Oid, matches: sourceOid !== null && sourceOid === packC1Oid };
    });
    if (paths.some((row) => row.sourceOid === null || row.packC1Oid === null))
      return { ok: false, ...identity, reason: "blob_missing", paths };
    if (paths.some((row) => !row.matches))
      return { ok: false, ...identity, reason: "oid_mismatch", paths };
    return { ok: true, ...identity, count: paths.length, paths };
  } catch {
    return unavailable();
  }
}
