import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  buildConsumerNodeRuntimeBundle,
  buildConsumerNodeRuntimePayloads,
  type ConsumerNodeRuntimeIdentity,
  digestConsumerRuntimeValue,
} from "../src/setup/consumer-node-runtime.ts";
import type { ConsumerRuntimeRelease } from "../src/setup/consumer-runtime-release.ts";
import { isConsumerRuntimeReleaseTag } from "../src/setup/package-semver.ts";
import {
  checkForUpdate,
  renderUpdateLine,
  type UpdateCheckDeps,
} from "../src/setup/update-check.ts";
import { describe, expect, heavyAfterAll, heavyBeforeAll, it } from "./support/hook-bounds.ts";
import {
  consumerActivePointer,
  copyInstallerCase,
  createRuntimeInstallerFixture,
  expectUnboundRepositorySetup,
  fileTreeSnapshot,
  isolatedConsumerEnv,
  type RuntimeInstallerFixture,
  removeInstallerFixtureTree,
  runInstallerIn,
  writeRuntimeInstallerAssets,
} from "./support/pack-runtime-installer-fixture.ts";
import { greenOracle } from "./support/red-pair.ts";

const installerExecutionRoot = resolve(process.cwd());
const UPDATE_ROOT = "/harness";

function readInstalledBundle(root: string): {
  readonly bundlePath: string;
  readonly manifestPath: string;
  readonly manifest: Record<string, unknown>;
} {
  const active = consumerActivePointer(root);
  const manifestPath = join(active.bundlePath, "bundle-manifest.json");
  return {
    bundlePath: active.bundlePath,
    manifestPath,
    manifest: JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>,
  };
}

function runConsumerVersion(root: string, entry: string, environment: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, [entry, "--version"], {
    cwd: root,
    encoding: "utf8",
    env: { ...isolatedConsumerEnv(dirname(root)), ...environment },
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
}

function writeNearbyVersionDecoy(directory: string): void {
  mkdirSync(directory, { recursive: true });
  const name = process.platform === "win32" ? "Package.json" : "package.json";
  writeFileSync(join(directory, name), JSON.stringify({ version: "9.9.9" }));
}

function removeFixtureManifest(installed: ReturnType<typeof readInstalledBundle>): void {
  // Unlink needs a writable directory on POSIX and a writable file on Windows.
  chmodSync(installed.bundlePath, 0o755);
  chmodSync(installed.manifestPath, 0o644);
  rmSync(installed.manifestPath);
}

function materializeLegacyConsumerBundle(root: string, fixture: RuntimeInstallerFixture) {
  const active = consumerActivePointer(root);
  const current = readInstalledBundle(root);
  const currentIdentity = current.manifest.identity as ConsumerNodeRuntimeIdentity & {
    release_tag?: string;
  };
  const { release_tag: _releaseTag, ...legacyFields } = currentIdentity;
  // Before release_tag exists, the fixture would otherwise reuse the installed bundle path.
  const identity: ConsumerNodeRuntimeIdentity = {
    ...legacyFields,
    operation_id: `${legacyFields.operation_id}-legacy`,
  };
  const payloads = buildConsumerNodeRuntimePayloads({
    identity,
    compiled_esm: fixture.compiledBytes,
    node_bootstrap_receipt: readFileSync(join(current.bundlePath, "node-bootstrap-receipt.json")),
  });
  const bundle = buildConsumerNodeRuntimeBundle({ identity, ...payloads });
  mkdirSync(dirname(bundle.bundle_path), { recursive: true });
  mkdirSync(bundle.bundle_path);
  const payloadFiles: Readonly<Record<string, Uint8Array>> = {
    "ut-tdd.mjs": payloads.compiled_esm,
    "node-bootstrap-receipt.json": payloads.node_bootstrap_receipt,
    "marker.json": payloads.marker,
    "consumer-receipt.json": payloads.consumer_receipt,
    "history.jsonl": payloads.history,
    "operation-state.json": payloads.operation_state,
  };
  for (const [name, bytes] of Object.entries(payloadFiles))
    writeFileSync(join(bundle.bundle_path, name), bytes);
  writeFileSync(join(bundle.bundle_path, "bundle-manifest.json"), JSON.stringify(bundle));
  chmodSync(active.path, 0o600);
  writeFileSync(
    active.path,
    JSON.stringify({
      bundle_path: bundle.bundle_path,
      entry_path: join(bundle.bundle_path, "ut-tdd.mjs"),
      bundle_digest: bundle.bundle_digest,
    }),
  );
  return {
    bundlePath: bundle.bundle_path,
    entry: join(bundle.bundle_path, "ut-tdd.mjs"),
    launcher: join(root, ".ut-tdd", "bin", "ut-tdd.mjs"),
    manifestPath: join(bundle.bundle_path, "bundle-manifest.json"),
    pointerPath: active.path,
  };
}

function mockDeps(
  over: Partial<UpdateCheckDeps> & {
    version?: string;
    repository?: unknown;
    tags?: string[] | null;
  } = {},
): UpdateCheckDeps & {
  files: Map<string, string>;
  remoteCalls: string[];
  readPaths: string[];
  writtenPaths: string[];
} {
  const files = new Map<string, string>();
  if (over.version !== undefined || over.repository !== undefined) {
    files.set(
      join(UPDATE_ROOT, "package.json"),
      JSON.stringify({
        ...(over.version !== undefined ? { version: over.version } : {}),
        ...(over.repository !== undefined ? { repository: over.repository } : {}),
      }),
    );
  }
  const remoteCalls: string[] = [];
  const readPaths: string[] = [];
  const writtenPaths: string[] = [];
  const { version: _v, repository: _r, tags, ...rest } = over;
  return {
    files,
    remoteCalls,
    readPaths,
    writtenPaths,
    harnessRoot: UPDATE_ROOT,
    nowMs: () => 1_000_000,
    readText: (p) => {
      readPaths.push(p);
      return files.get(p) ?? null;
    },
    writeText: (p, c) => {
      writtenPaths.push(p);
      files.set(p, c);
    },
    hasOwnGit: () => true,
    listRemoteTags: (remote) => {
      remoteCalls.push(remote);
      return tags === undefined ? [] : tags;
    },
    ...rest,
  };
}

describe("Release version identity", () => {
  let fixture: RuntimeInstallerFixture;

  heavyBeforeAll(["pack", 120_000], async () => {
    fixture = await createRuntimeInstallerFixture("v0.2.0-canary.8");
  });

  heavyAfterAll("teardown", () => {
    if (fixture) removeInstallerFixtureTree(fixture.root);
  });

  it("accepts exact v-prefixed canonical SemVer tags including build metadata", () => {
    expect(isConsumerRuntimeReleaseTag("v1.2.3+build.7")).toBe(true);
    expect(isConsumerRuntimeReleaseTag("1.2.3+build.7")).toBe(false);
    expect(isConsumerRuntimeReleaseTag("v1.2.3+build.7\n")).toBe(false);
  });

  greenOracle("U-RELVER-010: installed sealed consumer prints its Release tag", (t) => {
    const testCase = copyInstallerCase(fixture);
    try {
      expectUnboundRepositorySetup(
        runInstallerIn(fixture, testCase.releaseDir, testCase.consumerRoot, fixture.anchor),
      );
      const launcher = join(testCase.consumerRoot, ".ut-tdd", "bin", "ut-tdd.mjs");
      const version = runConsumerVersion(testCase.consumerRoot, launcher);
      expect(version.status, `${version.stdout}\n${version.stderr}`).toBe(0);
      t.expect(version.stdout).toBe("0.2.0-canary.8\n");
      t.expect(version.stdout).not.toContain("0.0.0");
    } finally {
      removeInstallerFixtureTree(testCase.root);
    }
  });

  greenOracle("U-RELVER-015: sealed version remains available after Release removal", (t) => {
    const testCase = copyInstallerCase(fixture);
    try {
      expectUnboundRepositorySetup(
        runInstallerIn(fixture, testCase.releaseDir, testCase.consumerRoot, fixture.anchor),
      );
      rmSync(testCase.releaseDir, { recursive: true, force: true });
      const launcher = join(testCase.consumerRoot, ".ut-tdd", "bin", "ut-tdd.mjs");
      const version = runConsumerVersion(testCase.consumerRoot, launcher, {
        UT_TDD_UPDATE_CHECK_REMOTE: "",
      });
      expect(version.status, `${version.stdout}\n${version.stderr}`).toBe(0);
      t.expect(version.stdout).toBe("0.2.0-canary.8\n");
    } finally {
      removeInstallerFixtureTree(testCase.root);
    }
  });

  it("U-RELVER-011: source checkout version ignores a nearby bundle manifest", () => {
    const root = mkdtempSync(join(tmpdir(), "ut-tdd-relver-source-"));
    const testCase = copyInstallerCase(fixture);
    try {
      expectUnboundRepositorySetup(
        runInstallerIn(fixture, testCase.releaseDir, testCase.consumerRoot, fixture.anchor),
      );
      const source = join(root, "src");
      cpSync(join(installerExecutionRoot, "src"), source, { recursive: true });
      writeFileSync(
        join(root, "package.json"),
        JSON.stringify({ type: "module", version: "9.8.7-canary.3" }),
      );
      symlinkSync(
        join(installerExecutionRoot, "node_modules"),
        join(root, "node_modules"),
        process.platform === "win32" ? "junction" : "dir",
      );
      const installed = readInstalledBundle(testCase.consumerRoot);
      const identity = {
        ...(installed.manifest.identity as ConsumerNodeRuntimeIdentity),
        release_tag: "v9.9.9",
      };
      const payloads = buildConsumerNodeRuntimePayloads({
        identity,
        compiled_esm: fixture.compiledBytes,
        node_bootstrap_receipt: readFileSync(
          join(installed.bundlePath, "node-bootstrap-receipt.json"),
        ),
      });
      const decoy = buildConsumerNodeRuntimeBundle({ identity, ...payloads });
      writeFileSync(join(source, "bundle-manifest.json"), JSON.stringify(decoy));
      const run = spawnSync(process.execPath, [join(source, "cli.ts"), "--version"], {
        cwd: root,
        encoding: "utf8",
        env: isolatedConsumerEnv(root),
        windowsHide: true,
        maxBuffer: 64 * 1024 * 1024,
      });
      expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
      expect(run.stdout).toBe("9.8.7-canary.3\n");
    } finally {
      rmSync(root, { recursive: true, force: true });
      removeInstallerFixtureTree(testCase.root);
    }
  });

  greenOracle("U-RELVER-012: an unverified or absent sealed manifest resolves to unknown", (t) => {
    const testCase = copyInstallerCase(fixture);
    try {
      expectUnboundRepositorySetup(
        runInstallerIn(fixture, testCase.releaseDir, testCase.consumerRoot, fixture.anchor),
      );
      const installed = readInstalledBundle(testCase.consumerRoot);
      const original = readFileSync(installed.manifestPath);
      writeNearbyVersionDecoy(dirname(dirname(installed.bundlePath)));
      const entry = join(installed.bundlePath, "ut-tdd.mjs");
      for (const mutation of ["missing", "invalid-json"] as const) {
        if (mutation === "missing") removeFixtureManifest(installed);
        else writeFileSync(installed.manifestPath, "{not json");
        const run = runConsumerVersion(testCase.consumerRoot, entry);
        expect(run.status, `${mutation}: ${run.stdout}\n${run.stderr}`).toBe(0);
        t.expect(run.stdout, mutation).toBe("unknown\n");
        writeFileSync(installed.manifestPath, original);
      }

      const orphanDirectory = join(testCase.root, "orphan-bundle", "generation");
      mkdirSync(orphanDirectory, { recursive: true });
      const orphanEntry = join(orphanDirectory, "ut-tdd.mjs");
      writeFileSync(orphanEntry, fixture.compiledBytes);
      writeNearbyVersionDecoy(testCase.root);
      const orphan = runConsumerVersion(testCase.consumerRoot, orphanEntry);
      expect(orphan.status, `${orphan.stdout}\n${orphan.stderr}`).toBe(0);
      t.expect(orphan.stdout).toBe("unknown\n");
    } finally {
      removeInstallerFixtureTree(testCase.root);
    }
  });

  greenOracle("U-RELVER-013: digest-invalid tag and release ID are never displayed", (t) => {
    const testCase = copyInstallerCase(fixture);
    try {
      expectUnboundRepositorySetup(
        runInstallerIn(fixture, testCase.releaseDir, testCase.consumerRoot, fixture.anchor),
      );
      const installed = readInstalledBundle(testCase.consumerRoot);
      const original = readFileSync(installed.manifestPath, "utf8");
      writeNearbyVersionDecoy(dirname(dirname(installed.bundlePath)));
      const entry = join(installed.bundlePath, "ut-tdd.mjs");
      const taggedManifest = JSON.parse(original) as Record<string, unknown>;
      (taggedManifest.identity as Record<string, unknown>).release_tag = "v9.9.9";
      chmodSync(installed.manifestPath, 0o600);
      writeFileSync(installed.manifestPath, JSON.stringify(taggedManifest));
      const badTag = runConsumerVersion(testCase.consumerRoot, entry);
      expect(badTag.status, `${badTag.stdout}\n${badTag.stderr}`).toBe(0);
      t.expect(badTag.stdout).toBe("unknown\n");

      writeFileSync(installed.manifestPath, original);
      const legacy = materializeLegacyConsumerBundle(testCase.consumerRoot, fixture);
      const legacyManifest = JSON.parse(readFileSync(legacy.manifestPath, "utf8")) as Record<
        string,
        unknown
      >;
      (legacyManifest.identity as Record<string, unknown>).release_id =
        `rel-sha256:${"f".repeat(64)}`;
      writeFileSync(legacy.manifestPath, JSON.stringify(legacyManifest));
      const badReleaseId = runConsumerVersion(testCase.consumerRoot, legacy.entry);
      expect(badReleaseId.status, `${badReleaseId.stdout}\n${badReleaseId.stderr}`).toBe(0);
      t.expect(badReleaseId.stdout).toBe("unknown\n");
    } finally {
      removeInstallerFixtureTree(testCase.root);
    }
  });

  greenOracle("U-RELVER-014: installed identity binds the verified Release tag", (t) => {
    const testCase = copyInstallerCase(fixture);
    try {
      expectUnboundRepositorySetup(
        runInstallerIn(fixture, testCase.releaseDir, testCase.consumerRoot, fixture.anchor),
      );
      const installed = readInstalledBundle(testCase.consumerRoot);
      const manifest = installed.manifest;
      const identity = manifest.identity as Record<string, unknown>;
      t.expect(identity.release_tag).toBe("v0.2.0-canary.8");
      const digestInput = {
        identity,
        files: manifest.files,
        history_sequence: manifest.history_sequence,
        prior_bundle_digest: manifest.prior_bundle_digest,
        prior_history_tip_digest: manifest.prior_history_tip_digest,
      };
      t.expect(manifest.bundle_digest).toBe(digestConsumerRuntimeValue(digestInput));
      t.expect(
        digestConsumerRuntimeValue({
          ...digestInput,
          identity: { ...identity, release_tag: "v0.2.0-canary.9" },
        }),
      ).not.toBe(manifest.bundle_digest);
    } finally {
      removeInstallerFixtureTree(testCase.root);
    }
  });

  greenOracle("U-RELVER-014: a mismatched Release tag is denied before consumer writes", (t) => {
    const testCase = copyInstallerCase(fixture);
    try {
      const mismatchedRuntime: ConsumerRuntimeRelease = {
        ...fixture.runtime,
        release: { ...fixture.runtime.release, tag: "0.2.0-canary.8" },
      };
      const mismatchedAnchor = writeRuntimeInstallerAssets({
        releaseDir: testCase.releaseDir,
        tag: fixture.tag,
        compiledBytes: fixture.compiledBytes,
        runtime: mismatchedRuntime,
      });
      const before = fileTreeSnapshot(testCase.consumerRoot);
      const run = runInstallerIn(
        fixture,
        testCase.releaseDir,
        testCase.consumerRoot,
        mismatchedAnchor,
      );
      expect(run.error).toBeUndefined();
      t.expect(run.status, `${run.stdout}\n${run.stderr}`).not.toBe(0);
      t.expect(`${run.stdout}\n${run.stderr}`).toContain("consumer_runtime_identity_mismatch");
      t.expect(fileTreeSnapshot(testCase.consumerRoot)).toEqual(before);
    } finally {
      removeInstallerFixtureTree(testCase.root);
    }
  });

  it("U-RELVER-018: launcher continues to deny corrupt sealed manifests", () => {
    const testCase = copyInstallerCase(fixture);
    try {
      expectUnboundRepositorySetup(
        runInstallerIn(fixture, testCase.releaseDir, testCase.consumerRoot, fixture.anchor),
      );
      const installed = readInstalledBundle(testCase.consumerRoot);
      const original = readFileSync(installed.manifestPath);
      const launcher = join(testCase.consumerRoot, ".ut-tdd", "bin", "ut-tdd.mjs");
      const assertDenied = (reason: string) => {
        const run = runConsumerVersion(testCase.consumerRoot, launcher);
        expect(run.status, `${run.stdout}\n${run.stderr}`).not.toBe(0);
        expect(run.stdout).toBe("");
        expect(run.stderr).toContain(reason);
      };

      removeFixtureManifest(installed);
      assertDenied("consumer_runtime_absent");
      writeFileSync(installed.manifestPath, "{not json");
      assertDenied("consumer_runtime_absent");

      const tampered = JSON.parse(original.toString("utf8")) as Record<string, unknown>;
      const identity = tampered.identity as Record<string, unknown>;
      identity.release_tag = "v9.9.9";
      writeFileSync(installed.manifestPath, JSON.stringify(tampered));
      assertDenied("consumer_runtime_digest_mismatch");
    } finally {
      removeInstallerFixtureTree(testCase.root);
    }
  });

  greenOracle("U-RELVER-019: verified legacy generations show their release ID", (t) => {
    const testCase = copyInstallerCase(fixture);
    try {
      expectUnboundRepositorySetup(
        runInstallerIn(fixture, testCase.releaseDir, testCase.consumerRoot, fixture.anchor),
      );
      const legacy = materializeLegacyConsumerBundle(testCase.consumerRoot, fixture);
      writeNearbyVersionDecoy(dirname(dirname(legacy.bundlePath)));
      const pointerBefore = readFileSync(legacy.pointerPath);
      const manifestBefore = readFileSync(legacy.manifestPath);
      const bundleBefore = fileTreeSnapshot(legacy.bundlePath);
      const id = (
        JSON.parse(manifestBefore.toString("utf8")) as {
          identity: { release_id: string };
        }
      ).identity.release_id;
      expect(id).toMatch(/^rel-sha256:[a-f0-9]{64}$/);

      for (const entry of [legacy.entry, legacy.launcher]) {
        const run = runConsumerVersion(testCase.consumerRoot, entry);
        expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
        t.expect(run.stdout).toBe(`unknown (release_id=${id})\n`);
      }
      expect(readFileSync(legacy.pointerPath)).toEqual(pointerBefore);
      expect(readFileSync(legacy.manifestPath)).toEqual(manifestBefore);
      expect(fileTreeSnapshot(legacy.bundlePath)).toEqual(bundleBefore);
    } finally {
      removeInstallerFixtureTree(testCase.root);
    }
  });
});

describe("Release version update comparison", () => {
  greenOracle("U-RELVER-016(a): sealed identity tag is normalized for update comparison", (t) => {
    const canary = checkForUpdate(
      mockDeps({
        localVersion: "v0.2.0-canary.8",
        localVersionIsReleaseTag: true,
        tags: ["v0.2.0"],
      }),
    );
    t.expect(canary).toMatchObject({
      checked: true,
      localVersion: "0.2.0-canary.8",
      latestVersion: "v0.2.0",
      updateAvailable: true,
    });
  });

  greenOracle("U-RELVER-016(b/c): unknown identity skips update comparison", (t) => {
    for (const localVersion of ["unknown (release_id=rel-sha256:abc)", "unknown"]) {
      const result = checkForUpdate(mockDeps({ localVersion, tags: ["v0.2.0"] }));
      t.expect(result).toMatchObject({ checked: false, detail: "harness version unknown" });
      t.expect(renderUpdateLine(result)).not.toContain("v0.0.0");
    }
  });

  it("sealed update checks use only explicit remotes and never write an implicit cache", () => {
    const offline = mockDeps({
      localVersion: "0.2.0-canary.8",
      version: "9.9.9",
      repository: "https://decoy.example/repo.git",
      tags: ["v0.2.0"],
    });
    offline.remoteOverrideOnly = true;
    offline.cacheEnabled = false;
    expect(checkForUpdate(offline)).toMatchObject({
      checked: false,
      detail: "no canonical remote (package.json repository missing and harness root has no .git)",
    });
    expect(offline.readPaths).toEqual([]);
    expect(offline.remoteCalls).toEqual([]);
    expect(offline.writtenPaths).toEqual([]);

    const explicit = mockDeps({
      localVersion: "0.2.0-canary.8",
      version: "9.9.9",
      repository: "https://decoy.example/repo.git",
      tags: ["v0.2.0"],
    });
    explicit.remoteOverrideOnly = true;
    explicit.cacheEnabled = false;
    explicit.remoteOverride = () => "https://configured.example/repo.git";
    expect(checkForUpdate(explicit)).toMatchObject({
      checked: true,
      localVersion: "0.2.0-canary.8",
      updateAvailable: true,
    });
    expect(explicit.remoteCalls).toEqual(["https://configured.example/repo.git"]);
    expect(explicit.readPaths).toEqual([]);
    expect(explicit.writtenPaths).toEqual([]);
  });
});
