/**
 * The filesystem part of `distribution sync-pack` / `stage`: copy of Pack artifacts and of the
 * tagged-source build inputs (dev/docs/design/harness/L6-function-design/pack-build-inputs.md §5).
 * Artifacts are rendered (§5.3) before the first write; build inputs keep their source bytes.
 * `distribution.ts` only calls into this module.
 */
import { copyFileSync, cpSync, lstatSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type PackAuthoringSmokeResult, runPackAuthoringSmoke } from "../setup/index.ts";
import type { PackBuildInputMapping } from "../setup/pack-build-inputs.ts";
import {
  createPackArtifactRenderer,
  type PackArtifactPair,
  type PackReferenceReason,
} from "../setup/pack-reference-projection.ts";
import { ensureDir, readRegularFileSync } from "../shared/fs.ts";

export function copyCleanDistributionArtifact(input: {
  sourceRoot: string;
  sourcePath: string;
  targetRoot: string;
  artifactPath: string;
}): void {
  const from = join(input.sourceRoot, ...input.sourcePath.split("/"));
  const to = join(input.targetRoot, ...input.artifactPath.split("/"));
  ensureDir(dirname(to), { recursive: true });
  // 通常ファイルは copyFileSync で直接コピーする。cpSync は 1 ファイルごとに
  // パス検査 (cpSyncCheckPaths) と chmod を行い、Windows CI では数百件で数十秒かかる。
  if (lstatSync(from).isFile()) {
    rmSync(to, { force: true }); // 旧 cpSync(force) と同じく dest を置換し、ハードリンク先を書き潰さない
    copyFileSync(from, to);
    return;
  }
  cpSync(from, to, { recursive: true });
}

/** Content of every artifact whose bytes differ from its source; writes nothing. */
function renderArtifacts(input: {
  repoRoot: string;
  sourcePaths: readonly string[];
  copyPlan: readonly PackArtifactPair[];
}): { contents: Map<string, Uint8Array>; reasons: PackReferenceReason[] } {
  const renderer = createPackArtifactRenderer({
    treePaths: input.sourcePaths,
    pairs: input.copyPlan,
  });
  const contents = new Map<string, Uint8Array>();
  const reasons: PackReferenceReason[] = [];
  for (const pair of input.copyPlan) {
    if (!renderer.renders(pair.artifactPath)) continue;
    const file = readRegularFileSync(join(input.repoRoot, ...pair.sourcePath.split("/")), {
      rejectSymlink: true,
    });
    if (file.kind === "absent") throw new Error(`Pack source is missing: ${pair.sourcePath}`);
    if (file.kind !== "file") continue;
    const rendered = renderer.render(pair, file.bytes);
    if (!rendered.ok) reasons.push(...rendered.reasons);
    else if (rendered.bytes !== file.bytes) contents.set(pair.artifactPath, rendered.bytes);
  }
  return { contents, reasons };
}

/**
 * When `run`, render every artifact, prune (optional), then copy the artifacts and build inputs into
 * `repoDir`. A rejected reference stops before the prune. Build inputs keep their C1 names and source
 * bytes (pack-build-inputs.md §5.2); an artifact with the same path wins.
 */
export function applyPackSync(input: {
  run: boolean;
  repoRoot: string;
  repoDir: string;
  copyPlan: readonly PackArtifactPair[];
  sourcePaths: readonly string[];
  buildInputMappings: readonly PackBuildInputMapping[];
  prunePaths: readonly string[];
}): {
  /** Every artifact and build input was written; false when `run` is false. */
  copied: boolean;
  referenceReasons: PackReferenceReason[];
  prunedPaths: string[];
  pruneError: string | null;
  copyError: string | null;
  authoringSmoke: PackAuthoringSmokeResult;
} {
  const prunedPaths: string[] = [];
  let pruneError: string | null = null;
  let copyError: string | null = null;
  let copied = false;
  let authoringSmoke: PackAuthoringSmokeResult = { ok: false, checked: [], errors: ["not-run"] };
  let referenceReasons: PackReferenceReason[] = [];
  const result = () => ({
    copied,
    referenceReasons,
    prunedPaths,
    pruneError,
    copyError,
    authoringSmoke,
  });
  if (!input.run) return result();
  let contents: Map<string, Uint8Array>;
  try {
    const rendered = renderArtifacts(input);
    contents = rendered.contents;
    referenceReasons = rendered.reasons;
  } catch (error) {
    copyError = error instanceof Error ? error.message : String(error);
    return result();
  }
  if (referenceReasons.length > 0) return result();
  try {
    for (const rel of input.prunePaths) {
      rmSync(join(input.repoDir, ...rel.split("/")), { force: true });
      prunedPaths.push(rel);
    }
  } catch (error) {
    pruneError = error instanceof Error ? error.message : String(error);
  }
  if (pruneError !== null) return result();
  try {
    const artifacts = new Set<string>();
    for (const { sourcePath, artifactPath } of input.copyPlan) {
      artifacts.add(artifactPath);
      copyCleanDistributionArtifact({
        sourceRoot: input.repoRoot,
        sourcePath,
        targetRoot: input.repoDir,
        artifactPath,
      });
      // The copy above keeps the source mode; only the bytes are replaced.
      const content = contents.get(artifactPath);
      if (content) writeFileSync(join(input.repoDir, ...artifactPath.split("/")), content);
    }
    for (const { sourcePath, c1Name } of input.buildInputMappings) {
      if (artifacts.has(c1Name)) continue;
      copyCleanDistributionArtifact({
        sourceRoot: input.repoRoot,
        sourcePath,
        targetRoot: input.repoDir,
        artifactPath: c1Name,
      });
    }
    copied = true;
  } catch (error) {
    copyError = error instanceof Error ? error.message : String(error);
  }
  if (copied) authoringSmoke = runPackAuthoringSmoke(input.repoDir);
  return result();
}
