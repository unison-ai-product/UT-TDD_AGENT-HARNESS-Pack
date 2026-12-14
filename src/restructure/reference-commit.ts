import { mkdtempSync, rmdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
