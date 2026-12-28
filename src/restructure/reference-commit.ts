import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { SystemGitCommandPort } from "../git/system-command.ts";

export interface GitTreeEntry {
  mode: string;
  oid: string;
  path: string;
}

export interface WriteGitTreeCommitInput {
  repo: string;
  baseCommit: string;
  baseEntries: readonly GitTreeEntry[];
  targetEntries: readonly GitTreeEntry[];
  message: string;
}

export type WriteGitTreeCommitResult =
  | { ok: true; treeOid: string; commitOid: string }
  | { ok: false; reason: "git_object_write_failed" };

export type WriteGitBlobResult =
  | { ok: true; oid: string }
  | { ok: false; reason: "git_object_write_failed" };
export interface WriteGitBlobsInput {
  repo: string;
  blobs: readonly Buffer[];
  tempRoot?: string;
}
export type WriteGitBlobsResult =
  | { ok: true; oids: readonly string[] }
  | { ok: false; reason: "git_object_write_failed" };

const OID = /^[0-9a-f]{40}$/;
const MODE = /^(?:100644|100755|120000|160000)$/;
const ZERO_OID = "0".repeat(40);

function validEntry(entry: GitTreeEntry): boolean {
  return (
    MODE.test(entry.mode) &&
    OID.test(entry.oid) &&
    entry.path.length > 0 &&
    !entry.path.startsWith("/") &&
    !entry.path.includes("\\") &&
    !entry.path.includes("\0") &&
    !entry.path.split("/").some((part) => part === "" || part === "." || part === "..")
  );
}

function git(options: {
  repo: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  input?: Buffer;
}): Buffer {
  return Buffer.from(
    new SystemGitCommandPort(options.repo).run(["-c", "core.splitIndex=false", ...options.args], {
      env: options.env,
      input: options.input,
    }),
  );
}

function indexInfo(entries: readonly GitTreeEntry[], remove: boolean): Buffer {
  return Buffer.concat(
    entries.map((entry) =>
      Buffer.from(
        `${remove ? "0" : entry.mode} ${remove ? ZERO_OID : entry.oid}\t${entry.path}\0`,
        "utf8",
      ),
    ),
  );
}

function uniqueEntries(entries: readonly GitTreeEntry[]): boolean {
  return new Set(entries.map((entry) => entry.path)).size === entries.length;
}

function within(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function gitBlobOid(bytes: Buffer): string {
  return createHash("sha1")
    .update(Buffer.from(`blob ${bytes.length}\0`, "utf8"))
    .update(bytes)
    .digest("hex");
}

/** Store exact source bytes in one bounded hash-object process, preserving input/OID order. */
export function writeGitBlobs(input: WriteGitBlobsInput): WriteGitBlobsResult {
  if (input.blobs.length === 0) return { ok: true, oids: [] };
  let directory: string | undefined;
  try {
    const repoRoot = realpathSync(input.repo);
    directory = mkdtempSync(join(input.tempRoot ?? tmpdir(), "ut-tdd-reference-blobs-"));
    const canonicalDirectory = realpathSync(directory);
    if (within(repoRoot, canonicalDirectory) || /[\r\n]/.test(canonicalDirectory)) {
      return { ok: false, reason: "git_object_write_failed" };
    }
    const paths = input.blobs.map((bytes, index) => {
      const filePath = join(directory as string, String(index).padStart(8, "0"));
      writeFileSync(filePath, bytes);
      return filePath;
    });
    const stdin = Buffer.from(`${paths.join("\n")}\n`, "utf8");
    const output = Buffer.from(
      new SystemGitCommandPort(repoRoot).run(
        ["-c", "core.splitIndex=false", "hash-object", "-w", "--no-filters", "--stdin-paths"],
        { input: stdin, timeout: 120_000 },
      ),
    ).toString("ascii");
    if (!output.endsWith("\n")) return { ok: false, reason: "git_object_write_failed" };
    const oids = output.slice(0, -1).split(/\r?\n/);
    if (oids.length !== input.blobs.length || !oids.every((oid) => OID.test(oid))) {
      return { ok: false, reason: "git_object_write_failed" };
    }
    if (oids.some((oid, index) => oid !== gitBlobOid(input.blobs[index]))) {
      return { ok: false, reason: "git_object_write_failed" };
    }
    return { ok: true, oids };
  } catch {
    return { ok: false, reason: "git_object_write_failed" };
  } finally {
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
}

/** Build an exact tree and one parented commit using a disposable Git index. */
export function writeGitTreeCommit(input: WriteGitTreeCommitInput): WriteGitTreeCommitResult {
  if (
    !OID.test(input.baseCommit) ||
    !uniqueEntries(input.baseEntries) ||
    !uniqueEntries(input.targetEntries) ||
    !input.baseEntries.every(validEntry) ||
    !input.targetEntries.every(validEntry)
  ) {
    return { ok: false, reason: "git_object_write_failed" };
  }

  let indexDirectory: string | undefined;
  try {
    indexDirectory = mkdtempSync(join(tmpdir(), "ut-tdd-reference-index-"));
    const indexPath = join(indexDirectory, "index");
    const env = { ...process.env, GIT_INDEX_FILE: indexPath };
    git({ repo: input.repo, args: ["read-tree", input.baseCommit], env });
    const changes = Buffer.concat([
      indexInfo(input.baseEntries, true),
      indexInfo(input.targetEntries, false),
    ]);
    git({ repo: input.repo, args: ["update-index", "-z", "--index-info"], env, input: changes });
    const treeOid = git({ repo: input.repo, args: ["write-tree"], env })
      .toString("ascii")
      .trim();
    if (!OID.test(treeOid)) return { ok: false, reason: "git_object_write_failed" };
    const commitOid = git({
      repo: input.repo,
      args: ["-c", "commit.gpgsign=false", "commit-tree", treeOid, "-p", input.baseCommit],
      env,
      input: Buffer.from(input.message, "utf8"),
    })
      .toString("ascii")
      .trim();
    if (!OID.test(commitOid)) return { ok: false, reason: "git_object_write_failed" };
    return { ok: true, treeOid, commitOid };
  } catch {
    return { ok: false, reason: "git_object_write_failed" };
  } finally {
    if (indexDirectory) {
      rmSync(join(indexDirectory, "index.lock"), { force: true });
      rmSync(join(indexDirectory, "index"), { force: true });
      rmdirSync(indexDirectory);
    }
  }
}

/** Store exact source bytes as a blob without path filters or checkout transforms. */
export function writeGitBlob(repo: string, bytes: Buffer): WriteGitBlobResult {
  try {
    const oid = Buffer.from(
      new SystemGitCommandPort(repo).run(
        ["-c", "core.splitIndex=false", "hash-object", "-w", "--no-filters", "--stdin"],
        { input: bytes },
      ),
    )
      .toString("ascii")
      .trim();
    return OID.test(oid) ? { ok: true, oid } : { ok: false, reason: "git_object_write_failed" };
  } catch {
    return { ok: false, reason: "git_object_write_failed" };
  }
}
