import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { runHookReadOnlyGit } from "../../git/hook-read-only-git.ts";
import { isHarnessSourceCheckout } from "../../git/hooks-path.ts";
import { placedAuthoringSourcePath } from "../../shared/design-root.ts";
import { resolveUniqueDualRootDoc } from "../../shared/dual-root-docs.ts";
import type { TargetRegistry } from "../domain/target-resolver.ts";
import { parseStrictMarkdownTable } from "./strict-markdown-table.ts";

export function buildTrackedTargetRegistry(
  repoRoot: string,
  familyRefs: readonly string[],
  pathRefs: readonly string[] = [],
): TargetRegistry {
  const paths = trackedPaths(repoRoot);
  const tracked = new Set(paths);
  const pathAliases: Record<string, string[]> = {};
  for (const path of paths) addAlias(pathAliases, basename(path), path);
  const harness = isHarnessSourceCheckout(repoRoot);
  const familyMembers = Object.fromEntries(
    [...new Set(familyRefs)].map((family) => {
      // 本体では、旧配置の名前の family に移動先の文書も含める。
      const moved = harness ? placedAuthoringSourcePath(family) : null;
      const under = (path: string): boolean =>
        [family, moved].some((dir) => dir !== null && path.startsWith(dir) && path !== dir);
      return [family, paths.filter(under)];
    }),
  );
  const catalogPath = "docs/governance/vmodel-document-catalog.md";
  const catalogFile = harness
    ? (resolveUniqueDualRootDoc(repoRoot, catalogPath) ?? catalogPath)
    : catalogPath;
  const parsed = parseStrictMarkdownTable(readFileSync(join(repoRoot, catalogFile)), {
    subjectId: catalogPath,
    expectedHeaders: [
      "doc_type_id",
      "layer",
      "sub_doc",
      "category",
      "requirement_class",
      "applicability",
      "default_status",
      "source_doc_family",
      "authoring_source_path",
      "projection_table",
      "profile_controlled",
      "skip_reason_required",
    ],
  });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.findings));
  // catalog の path は consumer 向けの名前のまま残る。移動後は写した path への別名にする (vmodel-root-dual-candidate.md §4.1)。
  // 移動先への別名は本体だけに作る。導入先は配布名だけを引く (logical-path-roots.md §4)。
  const catalogRefs = parsed.rows.map((row) => row.authoring_source_path ?? "");
  for (const catalogRef of harness ? new Set([...catalogRefs, ...pathRefs]) : []) {
    const placed = placedAuthoringSourcePath(catalogRef);
    if (placed && !tracked.has(catalogRef) && tracked.has(placed))
      addAlias(pathAliases, catalogRef, placed);
  }
  return Object.freeze({
    pathAliases: Object.freeze(pathAliases),
    trackedPaths: tracked,
    familyMembers: Object.freeze(familyMembers),
    targetSlots: new Set(parsed.rows.map((row) => row.doc_type_id)),
  });
}

function trackedPaths(repoRoot: string): string[] {
  return runHookReadOnlyGit(["-C", repoRoot, "ls-files", "-z"], { encoding: "utf8" })
    .split("\0")
    .filter(Boolean)
    .map((path) => path.replaceAll("\\", "/"))
    .sort(compareBytes);
}

function addAlias(aliases: Record<string, string[]>, alias: string, canonical: string): void {
  aliases[alias] = [...new Set([...(aliases[alias] ?? []), canonical])].sort(compareBytes);
}

function compareBytes(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}
