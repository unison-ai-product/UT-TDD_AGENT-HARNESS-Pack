import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { stringify } from "yaml";
import { collectDistributionCandidatePaths } from "../../src/cli/distribution.ts";
import {
  deriveArtifactInventoryDigest,
  deriveReleaseId,
  deriveReleaseRecordDigest,
} from "../../src/schema/release-manifest.ts";
import {
  AUTHORING_TEMPLATE_ARTIFACT_PATHS,
  buildCleanDistributionPlan,
  cleanDistributionSourcePath,
  digestConsumerRuntimeBytes,
} from "../../src/setup/index.ts";
import {
  createLocalGitObjectReader,
  resolveReleaseArtifacts,
} from "../../src/setup/release-artifact-resolver.ts";
import { materializeReleaseArtifacts } from "../../src/setup/release-materializer.ts";
import { alignPackageVersion } from "./artifact-package-version.ts";
import { copyPackBuildInputs, copyPackFiles } from "./pack-build-input-fixture.ts";
import { seedPackWorkflow } from "./pack-consumer-workflow-oracles.ts";
import { fixtureGit } from "./pack-runtime-installer-fixture.ts";

export function commitFixtureArtifact(root: string): void {
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "artifact.ts"), "export const fixture = true;\n", "utf8");
  fixtureGit(root, ["init", "--quiet"]);
  fixtureGit(root, ["config", "user.email", "test@example.invalid"]);
  fixtureGit(root, ["config", "user.name", "UT test"]);
  fixtureGit(root, ["add", "--", "."]);
  fixtureGit(root, ["commit", "--quiet", "-m", "fixture artifact"]);
}

export interface ProducerFixture {
  root: string;
  tag: string;
  c1: string;
}

export async function createProducerFixture(
  fullInventory = true,
  tag = "v0.2.0-canary.2",
  includeReleaseManifest = true,
  includePackWorkflow = false,
  options: { packageVersion?: unknown } = {},
): Promise<ProducerFixture> {
  const root = mkdtempSync(join(tmpdir(), "ut-tdd-packrt-producer-"));
  const repositoryRoot = resolve(process.cwd());
  const sourcePaths = collectDistributionCandidatePaths(repositoryRoot);
  const artifactPaths = [
    "README.md",
    "LICENSE",
    "NOTICE",
    "package.json",
    ".node-version",
    "src/cli.ts",
    "src/setup/index.ts",
    "docs/governance/oracle-test-trace-baseline.json",
    "docs/governance/bun-debt-allowlist.json",
    "docs/templates/adapter/AGENTS.md",
    "docs/templates/adapter/CLAUDE.md",
    "docs/templates/adapter/.codex/config.toml",
    "docs/templates/adapter/.codex/hooks.json",
    "docs/templates/adapter/.claude/CLAUDE.md",
    "docs/templates/adapter/.claude/settings.json",
    "docs/templates/adapter/.claude/commands/build.md",
    "docs/templates/adapter/.claude/commands/code-simplify.md",
    "docs/templates/adapter/.claude/commands/sdd-plan.md",
    "docs/templates/adapter/.claude/commands/sdd-review.md",
    "docs/templates/adapter/.claude/commands/ship.md",
    "docs/templates/adapter/.claude/commands/spec.md",
    "docs/templates/adapter/.claude/commands/test.md",
    "docs/templates/adapter/.claude/commands/ut-tdd-status.md",
    "docs/templates/adapter/.claude/commands/ut-tdd-test.md",
    ...AUTHORING_TEMPLATE_ARTIFACT_PATHS,
  ];
  copyPackFiles(repositoryRoot, root, artifactPaths, sourcePaths);
  copyPackBuildInputs(repositoryRoot, root, sourcePaths);
  // #2272: the artifact source's package.json version must equal the release tag (without "v").
  const packagePath = join(root, "package.json");
  const packageText = readFileSync(packagePath, "utf8");
  writeFileSync(
    packagePath,
    "packageVersion" in options
      ? `${JSON.stringify({ ...JSON.parse(packageText), version: options.packageVersion }, null, 2)}
`
      : alignPackageVersion(packageText, tag),
    "utf8",
  );
  if (includePackWorkflow) seedPackWorkflow(root);
  rmSync(join(root, ".github", "workflows", "harness-check.yml"), { force: true });
  commitFixtureArtifact(root);
  const fixturePlan = buildCleanDistributionPlan({
    paths: collectDistributionCandidatePaths(root),
    sourceTag: "fixture",
  });
  if (!fixturePlan.ok)
    throw new Error(`producer fixture clean plan failed: ${fixturePlan.missingRequired.join(",")}`);
  const c1 = fixtureGit(root, ["rev-parse", "HEAD"]);
  if (!includeReleaseManifest) return { root, tag, c1 };
  const resolved = await resolveReleaseArtifacts(
    {
      repository: root,
      release: {
        releaseId: "fixture-release",
        materializerVersion: "1",
        artifactSourceCommit: c1,
        artifactSetDigest: `sha256:${"0".repeat(64)}`,
      },
    },
    { git: createLocalGitObjectReader(), materialize: materializeReleaseArtifacts },
  );
  if (!resolved.ok)
    throw new Error(`producer fixture artifact resolution failed: ${resolved.error}`);
  const artifactEntry = resolved.entries.find((entry) => entry.path === "src/artifact.ts");
  if (!artifactEntry) throw new Error("producer fixture artifact entry is missing");
  const publicationArtifacts = fullInventory
    ? resolved.entries.map((item) => {
        if (item.mode !== "100644" && item.mode !== "100755")
          throw new Error("publication fixture mode is not supported");
        return {
          sourcePath: cleanDistributionSourcePath(item.path, sourcePaths),
          destinationPath: item.path,
          mode: item.mode,
          size: item.content.length,
          contentDigest: digestConsumerRuntimeBytes(item.content),
        };
      })
    : [
        {
          sourcePath: "src/artifact.ts",
          destinationPath: artifactEntry.path,
          mode: "100644" as const,
          size: artifactEntry.content.length,
          contentDigest: digestConsumerRuntimeBytes(artifactEntry.content),
        },
      ];
  const publicationBase = {
    materializerVersion: "1",
    artifactSourceCommit: c1,
    artifactSetDigest: resolved.digest,
    artifactInventoryDigest: deriveArtifactInventoryDigest(publicationArtifacts),
    releaseAssetInventoryDigest: `sha256:${"c".repeat(64)}`,
    artifacts: publicationArtifacts,
  };
  const releaseId = deriveReleaseId("1", c1, resolved.digest);
  const manifest = {
    schema_version: "v2" as const,
    releases: {
      [releaseId]: {
        ...publicationBase,
        releaseRecordDigest: deriveReleaseRecordDigest(publicationBase),
      },
    },
    channels: { canary: releaseId, stable: releaseId },
    channelOrder: ["canary", "stable"],
  };
  mkdirSync(join(root, "release"), { recursive: true });
  writeFileSync(join(root, "release", "manifest.yaml"), stringify(manifest), "utf8");
  fixtureGit(root, ["add", "--", "release/manifest.yaml"]);
  fixtureGit(root, ["commit", "--quiet", "-m", "release manifest"]);
  fixtureGit(root, ["tag", tag]);
  return { root, tag, c1 };
}
