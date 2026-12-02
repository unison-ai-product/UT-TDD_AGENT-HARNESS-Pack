import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { runHookReadOnlyGit } from "../../git/hook-read-only-git.ts";
import type { TargetRegistry } from "../domain/target-resolver.ts";
import { parseStrictMarkdownTable } from "./strict-markdown-table.ts";

export function buildTrackedTargetRegistry(
  repoRoot: string,
  familyRefs: readonly string[],
): TargetRegistry {
  const paths = trackedPaths(repoRoot);
  const tracked = new Set(paths);
  const pathAliases: Record<string, string[]> = {};
  for (const path of paths) addAlias(pathAliases, basename(path), path);
  const familyMembers = Object.fromEntries(
    [...new Set(familyRefs)].map((family) => [
      family,
      paths.filter((path) => path.startsWith(family) && path !== family),
    ]),
  );
  const catalogPath = "docs/governance/vmodel-document-catalog.md";
  const parsed = parseStrictMarkdownTable(readFileSync(join(repoRoot, catalogPath)), {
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
