/**
 * The tagged-source build inputs of a Pack: files the producer (`distribution package`) reads from
 * the C1 snapshot but that are not Pack artifacts. The one place that selects them
 * (dev/docs/design/harness/L6-function-design/pack-build-inputs.md §3-§4).
 */

import { withoutHookCompat } from "../git/logical-root-placement.ts";
import { PRODUCTION_ROW_IDS, TARGET_PLACEMENT_ROWS } from "../schema/file-placement.ts";
import type { LocalGitObjectReader } from "./release-artifact-resolver.ts";
import { VMODEL_TEMPLATE_C1_NAMES } from "./vmodel-template-assets.ts";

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
  | { code: "pack_build_input_template_set_empty" }
  | {
      code: "pack_build_input_mapping_missing" | "pack_build_input_mapping_duplicate";
      path: string;
    };

export type PackBuildInputSelection =
  | {
      ok: true;
      mappings: readonly { sourcePath: string; c1Name: string }[];
      paths: readonly string[];
    }
  | { ok: false; reasons: readonly PackBuildInputReason[] };

const { prefix, suffix, excludePrefix } = PACK_BUILD_INPUT_TEMPLATE_RULE;

const byPath = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

export type PackBuildInputMapping = { readonly sourcePath: string; readonly c1Name: string };

function sourceCandidatesForC1Name(
  c1Name: string,
  rows: typeof TARGET_PLACEMENT_ROWS,
  selected: ReadonlySet<string>,
): string[] {
  const candidates = new Set([c1Name]);
  for (const row of rows) {
    if (!selected.has(row.id)) continue;
    if (row.form === "layer-files") {
      if (!c1Name.startsWith(row.sourceDir)) continue;
      const name = c1Name.slice(row.sourceDir.length);
      const from = `L${row.fromLayer}-`;
      if (name.includes("/") || !name.startsWith(from)) continue;
      candidates.add(`${row.target}L${row.toLayer}-${name.slice(from.length)}`);
      continue;
    }
    if (row.source === null || row.source === row.target) continue;
    if ((row.keep ?? []).some((keep) => c1Name === keep.slice(0, -1) || c1Name.startsWith(keep)))
      continue;
    if (row.source.endsWith("/")) {
      if (c1Name.startsWith(row.source))
        candidates.add(`${row.target}${c1Name.slice(row.source.length)}`);
    } else if (c1Name === row.source) {
      candidates.add(row.target);
    }
  }
  return [...candidates].sort(byPath);
}

/** Reusable indexed resolver for source paths; the tree is normalized once per plan. */
export function createPackSourceMappingResolver(input: {
  treePaths: readonly string[];
  rows?: typeof TARGET_PLACEMENT_ROWS;
  selectedIds?: readonly string[];
}): {
  resolve(
    c1Names: readonly string[],
  ):
    | { ok: true; mappings: readonly PackBuildInputMapping[] }
    | { ok: false; reasons: readonly PackBuildInputReason[] };
  hasSource(c1Name: string): boolean;
} {
  const tree = new Set(
    withoutHookCompat(input.treePaths.map((path) => path.replaceAll("\\", "/"))),
  );
  const rows = input.rows ?? TARGET_PLACEMENT_ROWS;
  const selected = new Set(input.selectedIds ?? PRODUCTION_ROW_IDS);
  const candidates = (c1Name: string) => sourceCandidatesForC1Name(c1Name, rows, selected);
  return {
    hasSource(c1Name) {
      return candidates(c1Name).some((path) => tree.has(path));
    },
    resolve(c1Names) {
      const reasons: PackBuildInputReason[] = [];
      const mappings: PackBuildInputMapping[] = [];
      const c1Counts = new Map<string, number>();
      for (const c1Name of c1Names) c1Counts.set(c1Name, (c1Counts.get(c1Name) ?? 0) + 1);
      for (const [c1Name, count] of c1Counts) {
        if (count > 1) reasons.push({ code: "pack_build_input_mapping_duplicate", path: c1Name });
      }
      for (const c1Name of [...c1Counts.keys()].sort(byPath)) {
        const present = candidates(c1Name).filter((path) => tree.has(path));
        if (present.length === 0) {
          reasons.push({ code: "pack_build_input_mapping_missing", path: c1Name });
        } else if (present.length > 1) {
          reasons.push({ code: "pack_build_input_mapping_duplicate", path: c1Name });
        } else {
          mappings.push({ sourcePath: present[0] as string, c1Name });
        }
      }
      const c1NamesBySource = new Map<string, string[]>();
      for (const mapping of mappings) {
        const names = c1NamesBySource.get(mapping.sourcePath) ?? [];
        names.push(mapping.c1Name);
        c1NamesBySource.set(mapping.sourcePath, names);
      }
      for (const [sourcePath, mappedNames] of c1NamesBySource) {
        if (mappedNames.length > 1)
          reasons.push({ code: "pack_build_input_mapping_duplicate", path: sourcePath });
      }
      if (reasons.length > 0)
        return {
          ok: false as const,
          reasons: reasons.sort((left, right) => {
            const pathOrder = byPath(
              "path" in left ? left.path : "",
              "path" in right ? right.path : "",
            );
            return pathOrder || byPath(left.code, right.code);
          }),
        };
      return {
        ok: true as const,
        mappings: mappings.sort((left, right) => byPath(left.c1Name, right.c1Name)),
      };
    },
  };
}

/** Pure mapping seam for §5.2; tests inject consumer names and registry rows. */
export function resolvePackBuildInputMappings(input: {
  c1Names: readonly string[];
  treePaths: readonly string[];
  rows?: typeof TARGET_PLACEMENT_ROWS;
  selectedIds?: readonly string[];
}):
  | { ok: true; mappings: readonly PackBuildInputMapping[] }
  | { ok: false; reasons: readonly PackBuildInputReason[] } {
  return createPackSourceMappingResolver(input).resolve(input.c1Names);
}

export function selectPackBuildInputs(
  treePaths: readonly string[],
  exists?: (path: string) => boolean,
): PackBuildInputSelection {
  const templateNameSet = new Set(
    VMODEL_TEMPLATE_C1_NAMES.filter(
      (path) => path.startsWith(prefix) && path.endsWith(suffix) && !path.startsWith(excludePrefix),
    ),
  );
  for (const path of treePaths) {
    const normalized = path.replaceAll("\\", "/");
    if (
      normalized.startsWith(prefix) &&
      normalized.endsWith(suffix) &&
      !normalized.startsWith(excludePrefix)
    )
      templateNameSet.add(normalized);
  }
  const templateNames = [...templateNameSet].sort(byPath);
  const resolver = createPackSourceMappingResolver({ treePaths });
  const templates = resolver.resolve(templateNames);
  const fixed = resolver.resolve(PACK_BUILD_INPUT_FILES);
  const hasTemplateSource = templateNames.some((c1Name) => resolver.hasSource(c1Name));
  const reasons: PackBuildInputReason[] = [];
  if (!fixed.ok) {
    for (const reason of fixed.reasons) {
      reasons.push(
        reason.code === "pack_build_input_mapping_missing"
          ? {
              code: exists?.(reason.path)
                ? "pack_build_input_untracked"
                : "pack_build_input_missing",
              path: reason.path,
            }
          : reason,
      );
    }
  }
  if (templateNames.length === 0 || !hasTemplateSource)
    reasons.push({ code: "pack_build_input_template_set_empty" });
  else if (!templates.ok) reasons.push(...templates.reasons);
  if (reasons.length > 0)
    return {
      ok: false,
      reasons: reasons.sort((a, b) => {
        if ("path" in a && "path" in b) return byPath(a.path, b.path) || byPath(a.code, b.code);
        if ("path" in a) return -1;
        if ("path" in b) return 1;
        return byPath(a.code, b.code);
      }),
    };
  const mappings = [
    ...(fixed.ok ? fixed.mappings : []),
    ...(templates.ok ? templates.mappings : []),
  ].sort((left, right) => byPath(left.c1Name, right.c1Name));
  return { ok: true, mappings, paths: mappings.map(({ c1Name }) => c1Name) };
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
    const paths = selected.mappings.map(({ sourcePath, c1Name }) => {
      const sourceEntry = source.get(sourcePath);
      const packEntry = pack.get(c1Name);
      const sourceOid = sourceEntry?.type === "blob" ? sourceEntry.oid : null;
      const packC1Oid = packEntry?.type === "blob" ? packEntry.oid : null;
      return {
        path: c1Name,
        sourceOid,
        packC1Oid,
        matches: sourceOid !== null && sourceOid === packC1Oid,
      };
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
