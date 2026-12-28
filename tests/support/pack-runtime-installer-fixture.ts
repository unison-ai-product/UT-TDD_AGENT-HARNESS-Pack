import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import {
  deriveArtifactInventoryDigest,
  deriveReleaseId,
  deriveReleaseRecordDigest,
} from "../../src/schema/release-manifest.ts";
import {
  type ConsumerRuntimeRelease,
  validateConsumerRuntimeRelease,
} from "../../src/setup/consumer-runtime-release.ts";
import {
  digestConsumerRuntimeBytes,
  digestMaterializedReleaseEntries,
  releaseArtifactFileNames,
} from "../../src/setup/index.ts";
import { readFileWithBigStat, sortedDirents } from "./fs-handle.ts";
import { expect } from "./hook-bounds.ts";

const installerExecutionRoot = resolve(process.cwd());

export const revision = "a".repeat(40);
export const digest = digestMaterializedReleaseEntries([
  { path: "src/entry.ts", mode: "100644", content: Buffer.from("a", "utf8") },
]);
const compiledDigest = `sha256:${"b".repeat(64)}`;
export const releaseId = deriveReleaseId("1", revision, digest);
export const publicationArtifacts = [
  {
    sourcePath: "releases/canary/entry.ts",
    destinationPath: "src/entry.ts",
    mode: "100644" as const,
    size: 1,
    contentDigest: digestConsumerRuntimeBytes(Buffer.from("a", "utf8")),
  },
];
export const artifactInventoryDigest = deriveArtifactInventoryDigest(publicationArtifacts);
export const releaseRecordDigest = deriveReleaseRecordDigest({
  materializerVersion: "1",
  artifactSourceCommit: revision,
  artifactSetDigest: digest,
  artifactInventoryDigest,
  releaseAssetInventoryDigest: `sha256:${"c".repeat(64)}`,
});
export const manifest = {
  schema_version: "v2" as const,
  releases: {
    [releaseId]: {
      materializerVersion: "1",
      artifactSourceCommit: revision,
      artifactSetDigest: digest,
      artifactInventoryDigest,
      releaseAssetInventoryDigest: `sha256:${"c".repeat(64)}`,
      releaseRecordDigest,
      artifacts: publicationArtifacts,
    },
  },
  channels: { canary: releaseId, stable: releaseId },
  channelOrder: ["canary", "stable"],
};

const canonical = (value: unknown): string => {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
    .join(",")}}`;
};

export const receiptUnsigned = {
  schema_version: 2,
  generation_id: "node-fixture",
  subject_revision: revision,
  runtime: "node",
  node: { path: "C:/toolchain/node.exe", version: "v24.13.0", sha256: "c".repeat(64) },
  npm: { cli_path: "C:/toolchain/npm-cli.js", version: "11.6.2", sha256: "d".repeat(64) },
  toolchain_provenance_sha256: "e".repeat(64),
  package_lock_sha256: "f".repeat(64),
  tsconfig_node: { path: "tsconfig.node.json", sha256: "0".repeat(64) },
  builder: {
    path: "dev/scripts/build-node.mjs",
    policy: "compiled-esm-only",
    sha256: "1".repeat(64),
  },
  compiled_cli: { path: "ut-tdd.mjs", sha256: "b".repeat(64), local_version: "0.0.0" },
  source_graph_sha256: "3".repeat(64),
  source_files: [],
  external_dependencies: [],
  external_dependency_closure_sha256: "4".repeat(64),
};
export const receipt = Buffer.from(
  JSON.stringify({
    ...receiptUnsigned,
    receipt_digest: createHash("sha256").update(canonical(receiptUnsigned)).digest("hex"),
  }),
);

export function fixtureGit(root: string, args: readonly string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}

export function sealReceipt(unsigned: Record<string, unknown>): Buffer {
  return Buffer.from(
    JSON.stringify({
      ...unsigned,
      receipt_digest: createHash("sha256").update(canonical(unsigned)).digest("hex"),
    }),
    "utf8",
  );
}

export function validDocument(): ConsumerRuntimeRelease {
  return {
    schema_version: "ut-tdd.consumer-runtime.v1",
    release: {
      tag: "v0.2.0-canary.2",
      source_revision: revision,
      materializer_version: "1",
      product_id: "ut-tdd",
    },
    generation: {
      generation_id: "node-fixture",
      subject_revision: revision,
      artifact_digest: digest,
      compiled_esm_digest: compiledDigest,
      node_bootstrap_receipt_base64: receipt.toString("base64"),
    },
    admission_input: {
      aggregate_input: {
        repository: "fixture/pack",
        channel: "canary",
        final_tree: {
          manifestEntries: [{ path: "release/manifest.yaml", value: manifest }],
          sourcePaths: ["releases/canary/entry.ts"],
          cleanPackAllowlist: ["release/manifest.yaml", "src/entry.ts"],
          channelMappings: [
            {
              channel: "canary",
              releaseId,
              sourceRevision: revision,
              sourcePath: "releases/canary/entry.ts",
              destinationPath: "src/entry.ts",
            },
          ],
        },
        attestation: {
          status: "attested",
          releaseId,
          artifactSourceCommit: revision,
          expectedDigest: digest,
          actualDigest: digest,
          entries: [{ path: "src/entry.ts", mode: "100644", content_base64: "YQ==" }],
        },
      },
      control_manifest_base64: Buffer.from(JSON.stringify(manifest), "utf8").toString("base64"),
    },
  };
}

export interface RuntimeInstallerFixture {
  readonly root: string;
  readonly releaseDir: string;
  readonly consumerRoot: string;
  readonly tag: string;
  readonly anchor: string;
  readonly compiledBytes: Buffer;
  readonly runtime: ConsumerRuntimeRelease;
}

export function hashHex(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

export function checksumLine(bytes: Uint8Array, name: string): string {
  return `${hashHex(bytes)}  ${name}\n`;
}

export function writeRuntimeInstallerAssets(input: {
  readonly releaseDir: string;
  readonly tag: string;
  readonly compiledBytes: Uint8Array;
  readonly runtime: ConsumerRuntimeRelease;
  readonly tarballBytes?: Uint8Array;
}): string {
  const names = releaseArtifactFileNames(input.tag);
  const tarball = Buffer.from(input.tarballBytes ?? Buffer.from("fixture source archive\n"));
  const compiled = Buffer.from(input.compiledBytes);
  const runtimeBytes = Buffer.from(`${canonical(input.runtime)}\n`, "utf8");
  const consumerChecksum = Buffer.from(
    `${checksumLine(compiled, names.compiledEsm)}${checksumLine(runtimeBytes, names.consumerRuntime)}`,
    "utf8",
  );
  writeFileSync(join(input.releaseDir, names.tarball), tarball);
  writeFileSync(join(input.releaseDir, names.checksum), checksumLine(tarball, names.tarball));
  writeFileSync(join(input.releaseDir, names.compiledEsm), compiled);
  writeFileSync(join(input.releaseDir, names.consumerRuntime), runtimeBytes);
  writeFileSync(join(input.releaseDir, names.consumerChecksum), consumerChecksum);
  return `sha256:${hashHex(consumerChecksum)}`;
}

export async function createRuntimeInstallerFixture(
  tag = "v0.2.0-canary.2",
): Promise<RuntimeInstallerFixture> {
  const root = mkdtempSync(join(tmpdir(), "ut-tdd-packrt-installer-"));
  const releaseDir = join(root, "release");
  const consumerRoot = join(root, "consumer");
  mkdirSync(releaseDir, { recursive: true });
  mkdirSync(consumerRoot, { recursive: true });
  fixtureGit(consumerRoot, ["init", "--quiet"]);

  const names = releaseArtifactFileNames(tag);
  const compiledPath = join(releaseDir, names.compiledEsm);
  const metafilePath = `${compiledPath}.metafile.json`;
  execFileSync(
    process.execPath,
    [join(installerExecutionRoot, "dev/scripts", "build-node.mjs"), compiledPath, metafilePath],
    { cwd: installerExecutionRoot, encoding: "utf8", windowsHide: true },
  );
  const compiledBytes = readFileSync(compiledPath);
  const executableDigest = hashHex(compiledBytes);
  const receiptBytes = sealReceipt({
    ...receiptUnsigned,
    compiled_cli: { ...receiptUnsigned.compiled_cli, sha256: executableDigest },
  });
  const base = validDocument();
  const runtime: ConsumerRuntimeRelease = {
    ...base,
    release: { ...base.release, tag },
    generation: {
      ...base.generation,
      compiled_esm_digest: `sha256:${executableDigest}`,
      node_bootstrap_receipt_base64: receiptBytes.toString("base64"),
    },
  };
  validateConsumerRuntimeRelease(runtime);
  const anchor = writeRuntimeInstallerAssets({
    releaseDir,
    tag: runtime.release.tag,
    compiledBytes,
    runtime,
  });
  rmSync(metafilePath, { force: true });
  return {
    root,
    releaseDir,
    consumerRoot,
    tag: runtime.release.tag,
    anchor,
    compiledBytes,
    runtime,
  };
}

function runRuntimeInstaller(
  fixture: RuntimeInstallerFixture,
  options: {
    readonly releaseDir?: string;
    readonly consumerRoot?: string;
    readonly anchor?: string;
  } = {},
) {
  const releaseDir = options.releaseDir ?? fixture.releaseDir;
  const consumerRoot = options.consumerRoot ?? fixture.consumerRoot;
  const testRoot = dirname(consumerRoot);
  const installer = join(releaseDir, releaseArtifactFileNames(fixture.tag).compiledEsm);
  const args = [installer, "setup", "--solo", "--consumer-runtime-release", releaseDir];
  if (options.anchor !== "") {
    args.push("--expected-consumer-digest", options.anchor ?? fixture.anchor);
  }
  return spawnSync(process.execPath, args, {
    cwd: consumerRoot,
    encoding: "utf8",
    env: isolatedConsumerEnv(testRoot),
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
}

export function expectUnboundRepositorySetup(run: {
  status: number | null;
  stdout: string;
  stderr: string;
}): void {
  expect(run.status, `stdout:\n${run.stdout}\nstderr:\n${run.stderr}`).toBe(2);
  expect(run.stderr).toContain("identity: denied (identity_repository_unbound)");
  expect(run.stderr).toContain("recovery:");
}

export function fileTreeSnapshot(root: string): string[] {
  const entries: string[] = [];
  const visit = (directory: string) => {
    for (const entry of sortedDirents(directory)) {
      const path = join(directory, entry.name);
      const rel = path.slice(root.length + 1).replaceAll("\\", "/");
      if (entry.isDirectory()) {
        const info = statSync(path, { bigint: true });
        entries.push(`dir:${rel}:${info.mode}:${info.mtimeNs}:${info.ctimeNs}`);
        visit(path);
      } else {
        const { bytes, stat: info } = readFileWithBigStat(path);
        entries.push(
          `file:${rel}:${info.mode}:${info.size}:${info.mtimeNs}:${info.ctimeNs}:${hashHex(bytes)}`,
        );
      }
    }
  };
  visit(root);
  return entries;
}

const ISOLATED_USER_STATE_PATHS = [
  "home",
  "appdata",
  "localappdata",
  "gh-config",
  "claude-sessions",
  "codex-sessions",
  "codex-home",
] as const;

export function isolatedConsumerEnv(testRoot: string): NodeJS.ProcessEnv {
  const home = join(testRoot, "home");
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(testRoot, "appdata"),
    LOCALAPPDATA: join(testRoot, "localappdata"),
    GH_CONFIG_DIR: join(testRoot, "gh-config"),
    CLAUDE_PROJECT_DIR: "",
    UT_TDD_PROJECT_DIR: "",
    UT_TDD_CLAUDE_SESSIONS_DIR: join(testRoot, "claude-sessions"),
    UT_TDD_CODEX_SESSIONS_DIR: join(testRoot, "codex-sessions"),
    CODEX_HOME: join(testRoot, "codex-home"),
  };
}

export function consumerTreeSnapshot(root: string): string[] {
  const environmentState = ISOLATED_USER_STATE_PATHS.flatMap((name) => {
    const path = join(dirname(root), name);
    return existsSync(path)
      ? fileTreeSnapshot(path).map((entry) => `isolated:${name}:${entry}`)
      : [];
  });
  return [...fileTreeSnapshot(root), ...environmentState];
}

export function consumerActivePointer(root: string): {
  readonly path: string;
  readonly bundlePath: string;
  readonly bytes: Buffer;
} {
  const path = join(root, ".ut-tdd", "runtime", "activation", "active.json");
  const bytes = readFileSync(path);
  const pointer = JSON.parse(bytes.toString("utf8")) as { bundle_path: string };
  return { path, bundlePath: pointer.bundle_path, bytes };
}

export function copyInstallerCase(fixture: RuntimeInstallerFixture): {
  readonly root: string;
  readonly releaseDir: string;
  readonly consumerRoot: string;
} {
  const root = mkdtempSync(join(tmpdir(), "ut-tdd-packrt-installer-case-"));
  const releaseDir = join(root, "release");
  const consumerRoot = join(root, "consumer");
  mkdirSync(releaseDir, { recursive: true });
  mkdirSync(consumerRoot, { recursive: true });
  for (const name of readdirSync(fixture.releaseDir))
    cpSync(join(fixture.releaseDir, name), join(releaseDir, name));
  fixtureGit(consumerRoot, ["init", "--quiet"]);
  return { root, releaseDir, consumerRoot };
}

export function runInstallerIn(
  fixture: RuntimeInstallerFixture,
  releaseDir: string,
  consumerRoot: string,
  anchor: string | undefined,
) {
  return runRuntimeInstaller(fixture, {
    releaseDir,
    consumerRoot,
    ...(anchor === undefined ? { anchor: "" } : { anchor }),
  });
}

export function makeInstallerFixtureWritable(path: string): void {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (stat.isSymbolicLink()) {
    unlinkSync(path);
    return;
  }
  if (stat.isDirectory()) {
    chmodSync(path, (stat.mode & 0o777) | 0o700);
    for (const name of readdirSync(path)) makeInstallerFixtureWritable(join(path, name));
  } else if (stat.isFile()) {
    chmodSync(path, (stat.mode & 0o777) | 0o200);
  }
}

export function removeInstallerFixtureTree(root: string): void {
  const resolvedRoot = resolve(root);
  const relativeRoot = relative(resolve(tmpdir()), resolvedRoot);
  if (
    !relativeRoot ||
    relativeRoot === ".." ||
    relativeRoot.startsWith(`..${sep}`) ||
    dirname(relativeRoot) !== "." ||
    !basename(relativeRoot).startsWith("ut-tdd-packrt-installer-")
  )
    throw new Error("installer fixture cleanup target is outside its owned temp root");
  makeInstallerFixtureWritable(resolvedRoot);
  rmSync(resolvedRoot, { recursive: true, force: true });
}
