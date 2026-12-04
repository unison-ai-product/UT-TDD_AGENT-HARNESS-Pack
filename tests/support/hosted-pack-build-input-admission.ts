import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createLocalGitObjectReader } from "../../src/setup/release-artifact-resolver.ts";
import { gitChecked, gitTextTrimmed } from "./git.ts";
import { removeTestTree } from "./temp-tree.ts";

// Independent list from the frozen build-input contract; not the production selector.
export const HOSTED_BUILD_INPUT_PATHS = [
  "docs/governance/node-toolchain-provenance.json",
  "docs/governance/vmodel-document-catalog.md",
  "docs/templates/vmodel/fixture.md",
  "tsconfig.node.json",
] as const;
export const HOSTED_BUILD_INPUT_CHANGED_PATH = "tsconfig.node.json";
export type HostedBuildInputVariant = "match" | "mismatch" | "missing" | "unselectable";

function blobOid(bytes: Buffer): string {
  return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

function commitTree(root: string, files: ReadonlyMap<string, Buffer>, message: string): string {
  mkdirSync(root);
  gitChecked(root, ["init", "--quiet", "--object-format=sha1"]);
  for (const [path, bytes] of files) {
    const fullPath = join(root, path);
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, bytes);
  }
  gitChecked(root, ["add", "--", ...files.keys()]);
  gitChecked(root, [
    "-c",
    "user.name=Hosted Build Fixture",
    "-c",
    "user.email=hosted-build@example.test",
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

/** Separate local committed trees; the mismatch checkout is restored to source bytes. */
export function createHostedBuildInputFixture(variant: HostedBuildInputVariant) {
  const root = mkdtempSync(join(tmpdir(), "ut-hosted-build-input-"));
  try {
    const sourceRepository = join(root, "source");
    const packRepository = join(root, "pack");
    const source = new Map(
      HOSTED_BUILD_INPUT_PATHS.map((path) => [path, Buffer.from(`source:${path}\n`)]),
    );
    const pack = new Map([...source].map(([path, bytes]) => [path, Buffer.from(bytes)]));
    if (variant === "unselectable") source.delete(HOSTED_BUILD_INPUT_CHANGED_PATH);
    if (variant === "missing") pack.delete(HOSTED_BUILD_INPUT_CHANGED_PATH);
    if (variant === "mismatch")
      pack.set(HOSTED_BUILD_INPUT_CHANGED_PATH, Buffer.from("different committed Pack bytes\n"));
    const sourceSha = commitTree(sourceRepository, source, "source fixture");
    const packC1Sha = commitTree(
      packRepository,
      pack,
      `pack fixture\n\nSource-Commit: ${sourceSha}`,
    );
    const releasePath = join(packRepository, "release", "manifest.yaml");
    mkdirSync(dirname(releasePath), { recursive: true });
    writeFileSync(releasePath, "fixture: hosted-build-input\n");
    gitChecked(packRepository, ["add", "--", "release/manifest.yaml"]);
    gitChecked(packRepository, [
      "-c",
      "user.name=Hosted Build Fixture",
      "-c",
      "user.email=hosted-build@example.test",
      "-c",
      "commit.gpgsign=false",
      "-c",
      `core.hooksPath=${join(packRepository, ".git", "fixture-hooks")}`,
      "commit",
      "--quiet",
      "-m",
      "pack release fixture",
    ]);
    const packC2Sha = gitTextTrimmed(packRepository, ["rev-parse", "HEAD"]);
    const expected = HOSTED_BUILD_INPUT_PATHS.map((path) => {
      const sourceBytes = source.get(path);
      const packBytes = pack.get(path);
      const sourceOid = sourceBytes ? blobOid(sourceBytes) : null;
      const packC1Oid = packBytes ? blobOid(packBytes) : null;
      return { path, sourceOid, packC1Oid, matches: sourceOid !== null && sourceOid === packC1Oid };
    });
    if (variant === "mismatch") {
      const checkoutBytes = source.get(HOSTED_BUILD_INPUT_CHANGED_PATH);
      if (!checkoutBytes) throw new Error("mismatch fixture source missing");
      writeFileSync(join(packRepository, HOSTED_BUILD_INPUT_CHANGED_PATH), checkoutBytes);
    }
    const sourceCheckoutBytes = source.has(HOSTED_BUILD_INPUT_CHANGED_PATH)
      ? readFileSync(join(sourceRepository, HOSTED_BUILD_INPUT_CHANGED_PATH))
      : null;
    const packCheckoutBytes = pack.has(HOSTED_BUILD_INPUT_CHANGED_PATH)
      ? readFileSync(join(packRepository, HOSTED_BUILD_INPUT_CHANGED_PATH))
      : null;
    return {
      root,
      sourceRepository,
      packRepository,
      sourceSha,
      packC1Sha,
      packC2Sha,
      selected: [...HOSTED_BUILD_INPUT_PATHS],
      expected,
      sourceCheckoutBytes,
      packCheckoutBytes,
    };
  } catch (error) {
    removeTestTree(root);
    throw error;
  }
}

export function disposeHostedBuildInputFixture(
  fixture: ReturnType<typeof createHostedBuildInputFixture>,
): void {
  removeTestTree(fixture.root);
}

export type HostedEvidenceProjection = {
  schema_version: string;
  eventName: string;
  runId: string;
  runAttempt: number;
  tag: string;
  packC2Sha: string;
  sourceSha: string;
  packC1Sha: string;
  count: number;
  paths: readonly {
    path: string;
    sourceOid: string | null;
    packC1Oid: string | null;
    matches: boolean;
  }[];
  ok: boolean;
};

/** Observe persisted bytes at package entry; the workflow owns its path and format. */
export function observePackageEntry(
  fixture: ReturnType<typeof createHostedBuildInputFixture>,
  readPersisted: () => Uint8Array | undefined,
  project: (bytes: Uint8Array) => HostedEvidenceProjection,
  input: HostedBuildInput,
) {
  let raw: Uint8Array | undefined;
  try {
    raw = readPersisted();
  } catch {
    return { valid: false, reason: "read_failed" as const };
  }
  if (!raw || raw.byteLength === 0) return { valid: false, reason: "missing" as const };
  let value: HostedEvidenceProjection;
  try {
    value = project(raw);
  } catch {
    return { valid: false, reason: "invalid" as const };
  }
  const expected = fixture.expected;
  if (
    !value ||
    !Array.isArray(value.paths) ||
    value.paths.some((row) => !row || typeof row !== "object")
  )
    return { valid: false, reason: "invalid" as const, bytes: Buffer.from(raw) };
  const byPath = new Map(value.paths.map((row) => [row.path, row]));
  const complete =
    value.ok === true &&
    value.schema_version === "ut-tdd.hosted-build-input-binding/v1" &&
    value.eventName === input.eventName &&
    value.runId === input.runId &&
    value.runAttempt === input.runAttempt &&
    value.tag === input.tag &&
    value.packC2Sha === fixture.packC2Sha &&
    value.sourceSha === fixture.sourceSha &&
    value.packC1Sha === fixture.packC1Sha &&
    value.count === expected.length &&
    Array.isArray(value.paths) &&
    value.paths.length === expected.length &&
    byPath.size === expected.length &&
    expected.every((row) => {
      const observed = byPath.get(row.path);
      return (
        observed?.sourceOid === row.sourceOid &&
        observed?.packC1Oid === row.packC1Oid &&
        observed?.matches === row.matches &&
        row.matches === true
      );
    });
  return complete
    ? { valid: true, value, bytes: Buffer.from(raw) }
    : { valid: false, reason: "mismatch" as const, value, bytes: Buffer.from(raw) };
}

export type HostedBuildInput = {
  eventName: "push" | "workflow_dispatch";
  runId: string;
  runAttempt: number;
  tag: string;
  sourceSha: string;
  packC1Sha: string;
  packC2Sha: string;
  sourceRoot: string;
  packRoot: string;
  evidenceDir: string;
  outDir: string;
};

export function makeHostedBuildInput(
  fixture: ReturnType<typeof createHostedBuildInputFixture>,
  eventName: HostedBuildInput["eventName"],
): HostedBuildInput {
  const evidenceDir = join(fixture.root, "evidence", "run-42", "attempt-1");
  const outDir = join(fixture.root, "output");
  mkdirSync(evidenceDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });
  return {
    eventName,
    runId: "42",
    runAttempt: 1,
    tag: "v0.2.0-canary.11",
    sourceSha: fixture.sourceSha,
    packC1Sha: fixture.packC1Sha,
    packC2Sha: fixture.packC2Sha,
    sourceRoot: fixture.sourceRepository,
    packRoot: fixture.packRepository,
    evidenceDir,
    outDir,
  };
}

export type EvidenceFault =
  | "none"
  | "write_error"
  | "write_missing"
  | "read_error"
  | "read_missing"
  | "package_failure";

export type HostedPackageCall = { cwd: string; command: string; args: string[] };

/** Closed test ports: actual Git trees and real local evidence; package is observed, not run. */
export function createHostedBuildPorts(
  fixture: ReturnType<typeof createHostedBuildInputFixture>,
  input: HostedBuildInput,
  options: { fault?: EvidenceFault; mutateRead?: (bytes: Buffer) => Buffer } = {},
) {
  const trace: Array<{ operation: string; args?: unknown[] }> = [];
  const evidencePath = join(input.evidenceDir, "build-input-binding.json");
  const snapshots: ReturnType<typeof observePackageEntry>[] = [];
  const project = (bytes: Uint8Array) =>
    JSON.parse(Buffer.from(bytes).toString("utf8")) as HostedEvidenceProjection;
  const readActual = () => {
    try {
      return readFileSync(evidencePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  };
  const assertPath = (path: string) => {
    if (path !== evidencePath) throw new Error("fixture evidence path mismatch");
  };
  const gitReader = createLocalGitObjectReader();
  const ports = {
    git: {
      sourceRepository: fixture.sourceRepository,
      packRepository: fixture.packRepository,
      listTree: (...args: Parameters<typeof gitReader.listTree>) => {
        trace.push({ operation: "git", args });
        return gitReader.listTree(...args);
      },
    },
    writeEvidence: (path: string, bytes: Uint8Array | string) => {
      trace.push({ operation: "write", args: [path] });
      assertPath(path);
      if (options.fault === "write_error" || options.fault === "write_missing") {
        trace.push({ operation: "fault", args: [options.fault] });
        if (options.fault === "write_error") throw new Error("injected evidence write failure");
        return;
      }
      writeFileSync(path, bytes, { flag: "wx" });
    },
    readEvidence: (path: string) => {
      trace.push({ operation: "read", args: [path] });
      assertPath(path);
      if (options.fault === "read_error" || options.fault === "read_missing") {
        trace.push({ operation: "fault", args: [options.fault] });
        if (options.fault === "read_error") throw new Error("injected evidence read failure");
        return undefined;
      }
      const bytes = readActual();
      if (bytes && options.mutateRead) {
        trace.push({ operation: "fault", args: ["mutate_read"] });
        return options.mutateRead(bytes);
      }
      return bytes;
    },
    runPackage: (call: HostedPackageCall) => {
      trace.push({ operation: "package", args: [call] });
      snapshots.push(observePackageEntry(fixture, readActual, project, input));
      if (options.fault === "package_failure") {
        trace.push({ operation: "fault", args: ["package_failure"] });
        return { status: 1, stdout: "", stderr: "injected package failure" };
      }
      return { status: 0, stdout: "fixture package", stderr: "" };
    },
  };
  return {
    ports,
    trace,
    evidencePath,
    snapshots,
    observeAfter: () => observePackageEntry(fixture, readActual, project, input),
  };
}
