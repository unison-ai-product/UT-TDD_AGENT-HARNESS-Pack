import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  buildCleanDistributionPlan,
  cleanDistributionSourceResolver,
  transformCleanDistributionArtifact,
} from "../../src/setup/distribution.ts";
import { selectPackBuildInputs } from "../../src/setup/pack-build-inputs.ts";
import { createPackArtifactRenderer } from "../../src/setup/pack-reference-projection.ts";
import { readRegularFileSync } from "../../src/shared/fs.ts";

/**
 * Copies Pack artifact paths of `sourceRoot` into a fixture repository (the layout `sync-pack`
 * reads). After the restructure move the sources sit deeper than their Pack (C1) names, so the
 * references inside each file are projected by the same renderer the real Pack uses (#2868).
 * `transformPackageJson` rewrites `package.json`; true applies the real Pack transform.
 */
export function copyPackFiles(
  sourceRoot: string,
  targetRoot: string,
  artifactPaths: readonly string[],
  sourcePaths: readonly string[],
  transformPackageJson: boolean | ((path: string, text: string) => string) = false,
): void {
  const sourcePathOf = cleanDistributionSourceResolver(sourcePaths);
  const pairOf = (path: string) => ({ artifactPath: path, sourcePath: sourcePathOf(path) });
  const pairs = artifactPaths.map(pairOf);
  // References resolve against the whole Pack, as in sync-pack, even when only a part is copied.
  const plan = buildCleanDistributionPlan({ paths: sourcePaths, sourceTag: "fixture" });
  const packPairs = [...new Set([...plan.artifactPaths, ...artifactPaths])].map(pairOf);
  const keep = (_path: string, text: string): string => text;
  const transform =
    typeof transformPackageJson === "function"
      ? transformPackageJson
      : transformPackageJson
        ? transformCleanDistributionArtifact
        : keep;
  const renderer = createPackArtifactRenderer({
    treePaths: sourcePaths,
    pairs: packPairs,
    transform,
  });
  for (const pair of pairs) {
    const from = join(sourceRoot, ...pair.sourcePath.split("/"));
    const to = join(targetRoot, ...pair.artifactPath.split("/"));
    mkdirSync(dirname(to), { recursive: true });
    cpSync(from, to, { recursive: true });
    if (!renderer.renders(pair.artifactPath)) continue;
    const file = readRegularFileSync(from, { rejectSymlink: true });
    if (file.kind !== "file") continue;
    const rendered = renderer.render(pair, file.bytes);
    if (!rendered.ok)
      throw new Error(`fixture Pack references: ${JSON.stringify(rendered.reasons)}`);
    writeFileSync(to, rendered.bytes);
  }
}

/**
 * Copies the Pack build inputs (pack-build-inputs.md §3) of `sourceRoot` into a fixture repository
 * that stands in for a tagged source. The selection stays in `selectPackBuildInputs` (single
 * source); a fixture that lacks an input fails here, with the reason code.
 * The source may be before or after the restructure move: each input is read from its source path
 * and written under its Pack (C1) name, the same layout `copyPackFiles` writes (#2868).
 */
export function copyPackBuildInputs(
  sourceRoot: string,
  targetRoot: string,
  sourcePaths: readonly string[],
): void {
  const selection = selectPackBuildInputs(sourcePaths);
  if (!selection.ok) throw new Error(`fixture build inputs: ${JSON.stringify(selection.reasons)}`);
  for (const { sourcePath, c1Name } of selection.mappings) {
    const to = join(targetRoot, ...c1Name.split("/"));
    mkdirSync(dirname(to), { recursive: true });
    cpSync(join(sourceRoot, ...sourcePath.split("/")), to);
  }
}
