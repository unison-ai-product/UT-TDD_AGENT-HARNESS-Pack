import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { beforeAll, describe, expect } from "vitest";
import type { ReleaseIdentity } from "../src/schema/release-manifest.ts";
import { buildCleanDistributionPlan } from "../src/setup/distribution.ts";
import {
  createLocalGitObjectReader,
  resolveReleaseArtifacts,
} from "../src/setup/release-artifact-resolver.ts";
import { materializeReleaseArtifacts } from "../src/setup/release-materializer.ts";
import { C2_GOLDEN } from "./fixtures/pack-c2-manifest-golden.ts";
import { heavyAfterAll, heavyBeforeAll, heavyIt } from "./support/hook-bounds.ts";
import { walkPackBytes } from "./support/pack-build-inputs-wiring-assertions.ts";
import { projectedBuildInputMappings } from "./support/pack-build-inputs-wiring-oracle.ts";
import {
  PACK_REFERENCE_BROKEN,
  PACK_REFERENCE_DIRS,
  PACK_REFERENCE_FIXTURE,
  PACK_REFERENCE_PACKAGE_JSON,
} from "./support/pack-reference-fixture.ts";
import { useSyntheticPrivacyHome } from "./support/privacy-denylist-home.ts";
import { removeTestTree } from "./support/temp-tree.ts";

// L7: dev/docs/test-design/harness/L7-unit/L7-pack-build-inputs-test-design.md CANDIDATE-U-PKBIN-033..035.
// The success of `distribution package` (035) waits for the two-layout node bootstrap (#2983).
const STAGE_RECORD = ".ut-tdd-pack-sync-manifest.json";
const RELEASE_MANIFEST = "release/manifest.yaml";
const EXECUTABLE = `${PACK_REFERENCE_DIRS.scripts}/pkref-legacy.js`;
const privacyHome = useSyntheticPrivacyHome();
let authorRoot = "";
let scratchRoot = "";
let sourceRoot = "";
let brokenRoot = "";

function git(cwd: string, args: string[]): string {
  const result = spawnSync("git", ["-c", "core.autocrlf=false", ...args], {
    cwd,
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
}

function write(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text, "utf8");
}

function initRepository(root: string): void {
  mkdirSync(root, { recursive: true });
  git(root, ["init", "-q", "-b", "main"]);
  git(root, ["config", "core.autocrlf", "false"]);
  git(root, ["config", "user.email", "test@example.invalid"]);
  git(root, ["config", "user.name", "PKBIN Test"]);
  git(root, ["config", "commit.gpgsign", "false"]);
}

function commitAll(root: string, message: string): string {
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", message]);
  return git(root, ["rev-parse", "HEAD"]);
}

/** Smallest source repository in the moved layout whose Pack plan and build inputs are complete. */
function createMovedSource(label: string, broken: boolean): string {
  const root = join(scratchRoot, label);
  initRepository(root);
  const moved: readonly (readonly [string, string])[] = [
    ["docs/governance/", "dev/docs/governance/"],
    ["product/parts/templates/state/", "product/parts/templates/state/"],
    ["product/parts/templates/prompts/", "product/parts/templates/prompts/"],
  ];
  for (const path of buildCleanDistributionPlan({ paths: [] }).missingRequired) {
    // This artifact is projected from a build-input template written below.
    if (path === "docs/templates/design/L6-function-spec-template.md") continue;
    const row = moved.find(([from]) => path.startsWith(from));
    const content = path.endsWith(".json") ? "{}\n" : path.endsWith(".ts") ? "export {};\n" : "x\n";
    write(root, row ? `${row[1]}${path.slice(row[0].length)}` : path, content);
  }
  for (const { sourcePath } of projectedBuildInputMappings())
    write(root, sourcePath, sourcePath.endsWith(".json") ? "{}\n" : `input ${sourcePath}\n`);
  for (const file of PACK_REFERENCE_FIXTURE) write(root, file.source, file.before);
  write(root, "package.json", PACK_REFERENCE_PACKAGE_JSON.source);
  if (broken) write(root, PACK_REFERENCE_BROKEN.source, PACK_REFERENCE_BROKEN.before);
  // Where core.filemode is true the checkout must carry the bit too: the copies take it from disk.
  chmodSync(join(root, "dev", EXECUTABLE), 0o755);
  git(root, ["add", "-A"]);
  git(root, ["update-index", "--chmod=+x", `dev/${EXECUTABLE}`]);
  git(root, ["commit", "-q", "-m", "moved source"]);
  return root;
}

function runDistribution(cwd: string, args: string[]) {
  return spawnSync(process.execPath, [join(authorRoot, "src", "cli.ts"), "distribution", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, HOME: privacyHome.path, USERPROFILE: privacyHome.path },
    timeout: 120_000,
    windowsHide: true,
  });
}

const syncPack = (source: string, packDir: string) =>
  runDistribution(source, ["sync-pack", "--repo-dir", packDir, "--prune-local", "--json"]);
const syncStage = (source: string, outDir: string) =>
  runDistribution(source, ["sync-stage", "--out", outDir, "--json"]);

function materialize(repository: string, commit: string) {
  const release: ReleaseIdentity = {
    releaseId: "unused",
    materializerVersion: "1",
    artifactSourceCommit: commit,
    artifactSetDigest: `sha256:${"0".repeat(64)}`,
  };
  return resolveReleaseArtifacts(
    { repository, release },
    { git: createLocalGitObjectReader(), materialize: materializeReleaseArtifacts },
  );
}

/** `path -> [mode, blob id]` of every entry of a commit. */
function commitEntries(root: string, commit: string): Map<string, string> {
  const lines = git(root, ["ls-tree", "-r", commit]).split(/\r?\n/).filter(Boolean);
  return new Map(
    lines.map((line) => {
      const [meta = "", path = ""] = line.split("\t");
      return [path, meta];
    }),
  );
}

/** Commits a synced directory with the executable bits of the source (L6 pack-exec-mode.md). */
function commitSynced(root: string): string {
  git(root, ["add", "-A"]);
  git(root, ["update-index", "--chmod=+x", EXECUTABLE]);
  git(root, ["commit", "-q", "-m", "synced"]);
  return git(root, ["rev-parse", "HEAD"]);
}

const withoutRecord = (files: Map<string, string>) =>
  [...files].filter(([path]) => path !== STAGE_RECORD);

describe("Pack artifact reference projection wiring", () => {
  beforeAll(() => {
    authorRoot = process.cwd();
    scratchRoot = mkdtempSync(join(tmpdir(), "pkbin-ref-"));
  });
  heavyBeforeAll(["pack", 180_000], () => {
    sourceRoot = createMovedSource("source", false);
    brokenRoot = createMovedSource("broken", true);
  });
  heavyAfterAll(["teardown", 120_000], () => {
    if (scratchRoot) removeTestTree(scratchRoot);
  });

  heavyIt(
    "CANDIDATE-U-PKBIN-033: 参照の拒否は prune と copy の前に止まり、既存の file を変えない",
    ["pack", 180_000],
    async () => {
      const reasons = [{ code: "pack_reference_unresolved", path: PACK_REFERENCE_BROKEN.source }];
      const packDir = join(scratchRoot, "c033-pack");
      write(packDir, "README.md", "existing\n");
      write(packDir, "stale/old.txt", "stale\n");
      const packBefore = walkPackBytes(packDir);
      const pack = syncPack(brokenRoot, packDir);
      expect(pack.status, pack.stderr).toBe(1);
      expect(JSON.parse(pack.stdout).pack).toMatchObject({
        referenceReasons: reasons,
        prunedPaths: [],
        copiedArtifacts: 0,
      });
      expect(walkPackBytes(packDir)).toEqual(packBefore);

      const stageDir = join(scratchRoot, "c033-stage");
      write(stageDir, "README.md", "existing\n");
      write(stageDir, "stale/old.txt", "stale\n");
      // The record of an earlier run is updated by a failing rerun; every other file is kept.
      write(stageDir, STAGE_RECORD, "earlier run\n");
      const stageBefore = withoutRecord(walkPackBytes(stageDir));
      const stage = syncStage(brokenRoot, stageDir);
      expect(stage.status, stage.stderr).toBe(1);
      expect(JSON.parse(stage.stdout).stage).toMatchObject({
        referenceReasons: reasons,
        copiedArtifacts: 0,
      });
      expect(withoutRecord(walkPackBytes(stageDir))).toEqual(stageBefore);
      expect(JSON.parse(readFileSync(join(stageDir, STAGE_RECORD), "utf8")).ok).toBe(false);

      const result = await materialize(brokenRoot, git(brokenRoot, ["rev-parse", "HEAD"]));
      expect(result).toEqual({ ok: false, error: "invalid_artifact" });
    },
  );

  heavyIt(
    "CANDIDATE-U-PKBIN-034 / CANDIDATE-U-PKBIN-035: 3 経路の artifact が一致し、C1 の再入力で変わらない",
    ["pack", 300_000],
    async () => {
      const sourceCommit = git(sourceRoot, ["rev-parse", "HEAD"]);
      const packDir = join(scratchRoot, "c034-pack");
      const stageDir = join(scratchRoot, "c034-stage");
      initRepository(packDir);
      write(packDir, RELEASE_MANIFEST, C2_GOLDEN);
      const previous = commitAll(packDir, "previous release");
      initRepository(stageDir);
      const pack = syncPack(sourceRoot, packDir);
      expect(pack.status, `${pack.stdout.slice(0, 2000)}${pack.stderr}`).toBe(0);
      const stage = syncStage(sourceRoot, stageDir);
      expect(stage.status, `${stage.stdout.slice(0, 2000)}${stage.stderr}`).toBe(0);
      for (const file of PACK_REFERENCE_FIXTURE)
        expect(readFileSync(join(packDir, file.c1), "utf8"), file.c1).toBe(
          file.after ?? file.before,
        );

      const c1 = commitSynced(packDir);
      const packEntries = commitEntries(packDir, c1);
      const stageEntries = commitEntries(stageDir, commitSynced(stageDir));
      const artifactPaths = JSON.parse(pack.stdout).export.artifactPaths as string[];
      const artifacts = (entries: Map<string, string>) =>
        artifactPaths.map((path) => [path, entries.get(path)]);
      expect(artifacts(stageEntries)).toEqual(artifacts(packEntries));

      // Source commit and C1 materialize to the same artifact set; nothing here is excluded by v1.
      expect(artifactPaths).not.toContain(RELEASE_MANIFEST);
      for (const [root, commit] of [
        [sourceRoot, sourceCommit],
        [packDir, c1],
      ] as const) {
        const result = await materialize(root, commit);
        expect(result.ok).toBe(true);
        if (!result.ok) continue;
        expect(result.entries.map((entry) => entry.path).sort()).toEqual([...artifactPaths].sort());
        for (const entry of result.entries) {
          const blob = readFileSync(join(packDir, entry.path));
          expect(Buffer.from(entry.content).equals(blob), entry.path).toBe(true);
          expect(packEntries.get(entry.path)?.split(" ")[0], entry.path).toBe(entry.mode);
        }
      }

      // Build inputs that are not artifacts keep the blob of the source commit.
      const sourceEntries = commitEntries(sourceRoot, sourceCommit);
      const buildInputs = projectedBuildInputMappings().filter(
        ({ c1Name }) => !artifactPaths.includes(c1Name),
      );
      expect(buildInputs.length).toBeGreaterThan(0);
      for (const { sourcePath, c1Name } of buildInputs)
        expect(packEntries.get(c1Name), c1Name).toBe(sourceEntries.get(sourcePath));

      const c2 = runDistribution(packDir, [
        "c2-manifest",
        "--c1",
        c1,
        "--tag",
        "v0.3.0-canary.1",
        "--previous",
        previous,
        "--json",
      ]);
      expect(c2.status, `${c2.stdout}${c2.stderr}`).toBe(0);
      const changed = git(packDir, ["diff", "--name-only", c1, commitAll(packDir, "manifest")]);
      expect(changed).toBe(RELEASE_MANIFEST);
    },
  );
});
