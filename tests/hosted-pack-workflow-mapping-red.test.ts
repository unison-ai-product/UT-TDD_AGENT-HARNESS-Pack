import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { stringify } from "yaml";
import {
  deriveArtifactInventoryDigest,
  deriveReleaseId,
  deriveReleaseRecordDigest,
} from "../src/schema/release-manifest.ts";
import {
  buildCleanDistributionPlan,
  cleanDistributionSourcePath,
} from "../src/setup/distribution.ts";
import { derivePackPublicationAssets } from "../src/setup/pack-publication-assets.ts";
import {
  auditPackPublication,
  buildPackPublicationStagingPlan,
} from "../src/setup/pack-publication-staging.ts";
import {
  digestMaterializedReleaseEntries,
  materializeReleaseArtifacts,
} from "../src/setup/release-materializer.ts";
import { gitChecked, gitTextRaw, gitTextTrimmed } from "./support/git.ts";
import { removeTestTree } from "./support/temp-tree.ts";
import { workspaceRead } from "./support/workspace-roots.ts";

const sourcePath = "docs/templates/github/common/pack-release-acceptance.yml";
const targetPath = ".github/workflows/release-acceptance.yml";
const wrongTarget = ".github/workflows/release-other.yml";
const template = "name: committed source template\n";
const decoy = "name: wrong destination\n";
const required = buildCleanDistributionPlan({ paths: [] }).missingRequired;

function commitTree(root: string, files: Record<string, string>, message = "Fixture"): string {
  mkdirSync(root, { recursive: true });
  if (!existsSync(join(root, ".git"))) {
    gitChecked(root, ["init", "--quiet", "--object-format=sha1"]);
    gitChecked(root, ["config", "core.autocrlf", "false"]);
  }
  for (const [path, content] of Object.entries(files)) {
    const fullPath = join(root, path);
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, content);
  }
  gitChecked(root, ["add", "--", ...Object.keys(files)]);
  gitChecked(root, [
    "-c",
    "user.name=Workflow Fixture",
    "-c",
    "user.email=workflow@example.test",
    "-c",
    "commit.gpgsign=false",
    "-c",
    `core.hooksPath=${join(root, ".git", "fixture-hooks")}`,
    "commit",
    "--quiet",
    "-m",
    message,
  ]);
  return gitTextTrimmed(root, ["rev-parse", "HEAD"]);
}

describe("U-HPR-021 source-to-Pack workflow mapping", () => {
  let root: string;
  let entries: { path: string; mode: "100644"; content: Uint8Array }[];
  let sourceBytes: string;
  let goodC1Bytes: string;
  let badC1Bytes: string;
  let materialized: ReturnType<typeof materializeReleaseArtifacts>;
  let trackedTemplate: string | null;
  let sourceSha: string;

  beforeAll(() => {
    const headRoot = workspaceRead({
      id: "U-HPR-021",
      mode: "head_snapshot",
      reason: "read the committed workflow template",
    });
    const tracked = gitTextRaw(headRoot, "ls-tree", "HEAD", "--", sourcePath);
    trackedTemplate = tracked ? gitTextRaw(headRoot, "show", `HEAD:${sourcePath}`) : null;
    root = mkdtempSync(join(tmpdir(), "ut-hpr021-"));
    const source = join(root, "source");
    const sourceFiles = Object.fromEntries(
      required.map((path) => [path, path === "package.json" ? '{"name":"fixture"}' : path]),
    );
    Object.assign(sourceFiles, {
      [sourcePath]: template,
      [targetPath]: decoy,
      [wrongTarget]: decoy,
    });
    sourceSha = commitTree(source, sourceFiles);
    sourceBytes = gitTextRaw(source, "show", `${sourceSha}:${sourcePath}`);
    const goodSha = commitTree(source, { [targetPath]: template }, "Pack C1 good");
    const badSha = commitTree(source, { [targetPath]: decoy }, "Pack C1 bad");
    goodC1Bytes = gitTextRaw(source, "show", `${goodSha}:${targetPath}`);
    badC1Bytes = gitTextRaw(source, "show", `${badSha}:${targetPath}`);
    entries = Object.keys(sourceFiles).map((path) => ({
      path,
      mode: "100644",
      content: Buffer.from(
        [sourcePath, targetPath, wrongTarget].includes(path)
          ? gitTextRaw(source, "show", `${sourceSha}:${path}`)
          : sourceFiles[path],
      ),
    }));
    materialized = materializeReleaseArtifacts({ materializerVersion: "1", entries });
  });

  afterAll(() => removeTestTree(root));

  it("establishes independent committed source and Pack C1 controls", () => {
    expect(sourceBytes).toBe(template);
    expect(goodC1Bytes).toBe(sourceBytes);
    expect(badC1Bytes).toBe(decoy);
    expect(badC1Bytes).not.toBe(sourceBytes);
    expect(materialized.ok).toBe(true);
    // source の一覧が空なら配布名 (旧配置) が返る。再編の変換が書き換えないよう、断片の結合で作る。
    expect(cleanDistributionSourcePath(".github/workflows/harness-check.yml", [])).toBe(
      ["docs", "templates", "github", "common", "pack-harness-check.yml"].join("/"),
    );
    expect(
      buildCleanDistributionPlan({ paths: entries.map(({ path }) => path) }).artifactPaths,
    ).not.toContain(wrongTarget);
  });

  it.fails("requires a nonempty committed source workflow template", () => {
    expect(trackedTemplate).not.toBeNull();
    expect(trackedTemplate?.length).toBeGreaterThan(0);
  });

  it.fails("allows the exact Pack target", () => {
    const paths = entries.map(({ path }) => path);
    expect(buildCleanDistributionPlan({ paths }).artifactPaths).toContain(targetPath);
  });

  it.fails("maps the exact Pack target to the committed source template", () => {
    const paths = entries.map(({ path }) => path);
    expect(cleanDistributionSourcePath(targetPath, paths)).toBe(sourcePath);
  });

  it.fails("materializes the Pack target from a source tree without either target decoy", () => {
    const sourceOnly = entries.filter(
      (entry) => entry.path !== targetPath && entry.path !== wrongTarget,
    );
    const paths = sourceOnly.map((entry) => entry.path);
    expect(paths).toContain(sourcePath);
    expect(paths).not.toContain(targetPath);
    expect(paths).not.toContain(wrongTarget);
    expect(buildCleanDistributionPlan({ paths }).artifactPaths).toContain(targetPath);
    expect(cleanDistributionSourcePath(targetPath, paths)).toBe(sourcePath);
    const result = materializeReleaseArtifacts({ materializerVersion: "1", entries: sourceOnly });
    expect(result.ok).toBe(true);
    const targets = result.ok ? result.entries.filter((entry) => entry.path === targetPath) : [];
    expect(targets).toHaveLength(1);
    expect(targets[0]?.mode).toBe("100644");
    expect(Buffer.from(targets[0]?.content ?? []).toString()).toBe(sourceBytes);
  });

  it.fails("materializes the source bytes at the exact target and distinguishes divergent C1", () => {
    const entries = materialized.ok ? materialized.entries : [];
    const target = entries.find((entry) => entry.path === targetPath);
    expect(target).toBeDefined();
    expect(target?.mode).toBe("100644");
    expect(Buffer.from(target?.content ?? []).toString()).toBe(goodC1Bytes);
    expect(Buffer.from(target?.content ?? []).toString()).not.toBe(badC1Bytes);
    expect(entries.some((entry) => entry.path === wrongTarget)).toBe(false);
  });

  it("audits committed Pack C1 bytes against the expected workflow", async () => {
    const entry = (materialized.ok &&
      materialized.entries.find((row) => row.path === targetPath)) || {
      path: targetPath,
      mode: "100644" as const,
      content: Buffer.from(sourceBytes),
    };
    const content = entry.content;
    const digest = (bytes: Uint8Array) =>
      `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    const artifact = {
      sourcePath,
      destinationPath: targetPath,
      mode: "100644" as const,
      size: content.length,
      contentDigest: digest(content),
    };
    const sealed = { ...artifact, content };
    const artifactSetDigest = digestMaterializedReleaseEntries([entry]);
    const releaseId = deriveReleaseId("1", sourceSha, artifactSetDigest);
    const base = {
      materializerVersion: "1",
      artifactSourceCommit: sourceSha,
      artifactSetDigest,
      artifactInventoryDigest: deriveArtifactInventoryDigest([artifact]),
      releaseAssetInventoryDigest: `sha256:${"0".repeat(64)}`,
      releaseRecordDigest: `sha256:${"0".repeat(64)}`,
      artifacts: [artifact],
    };
    const assets = derivePackPublicationAssets({
      release: { releaseId, ...base },
      entries: [sealed],
    });
    expect(assets.ok).toBe(true);
    if (!assets.ok) return;
    const release = {
      ...base,
      releaseAssetInventoryDigest: assets.value.releaseAssetInventoryDigest,
    };
    const manifest = {
      schema_version: "v2" as const,
      releases: {
        [releaseId]: { ...release, releaseRecordDigest: deriveReleaseRecordDigest(release) },
      },
      channels: { canary: releaseId, stable: releaseId },
      channelOrder: ["canary", "stable"],
    };
    const built = buildPackPublicationStagingPlan({
      manifestInput: manifest,
      releaseId,
      controlManifestBytes: Buffer.from(stringify(manifest)),
      entries: [sealed],
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const plan = built.plan;
    const observe = (bytes: string) => ({
      controlManifestSnapshotDigest: plan.controlManifestSnapshotDigest,
      releaseAssets: plan.releaseAssets,
      commitEntries: plan.commitEntries.map((row) =>
        row.path === targetPath
          ? {
              ...row,
              bytes: Buffer.from(bytes),
              size: Buffer.byteLength(bytes),
              contentDigest: digest(Buffer.from(bytes)),
            }
          : row,
      ),
    });
    expect(await auditPackPublication(plan, { observe: () => observe(goodC1Bytes) })).toMatchObject(
      { status: "attested" },
    );
    expect(await auditPackPublication(plan, { observe: () => observe(badC1Bytes) })).toEqual({
      status: "partial_publication",
      reason: "commit_entries_mismatch",
    });
    const wrongPathObservation = observe(goodC1Bytes);
    expect(
      await auditPackPublication(plan, {
        observe: () => ({
          ...wrongPathObservation,
          commitEntries: wrongPathObservation.commitEntries.map((row) =>
            row.path === targetPath ? { ...row, path: wrongTarget } : row,
          ),
        }),
      }),
    ).toEqual({ status: "partial_publication", reason: "commit_entries_mismatch" });
  });
});
