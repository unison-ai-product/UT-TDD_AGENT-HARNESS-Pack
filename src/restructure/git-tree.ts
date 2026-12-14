import { execFileSync } from "node:child_process";
import { TextDecoder } from "node:util";

export interface TreeEntry {
  mode: string;
  type: "blob" | "commit" | "tree" | string;
  oid: string;
  path: string;
  pathBytes: Buffer;
}

function git(repo: string, args: readonly string[], input?: Buffer): Buffer {
  return execFileSync("git", [...args], {
    cwd: repo,
    input,
    maxBuffer: 512 * 1024 * 1024,
    encoding: "buffer",
    windowsHide: true,
  });
}

/** Enumerate tracked leaves from a commit's Git tree without consulting the worktree. */
export function listTreeFiles(repo: string, commit: string): TreeEntry[] {
  if (!/^[0-9a-f]{40}$/.test(commit))
    throw new Error("base commit must be a full 40-character lowercase SHA");
  const output = git(repo, ["ls-tree", "-r", "-z", "--full-tree", commit]);
  const entries: TreeEntry[] = [];
  const pathDecoder = new TextDecoder("utf-8", { fatal: true });
  let cursor = 0;
  while (cursor < output.length) {
    const end = output.indexOf(0, cursor);
    if (end < 0) throw new Error("git ls-tree returned an unterminated record");
    if (end === cursor) {
      cursor = end + 1;
      continue;
    }
    const record = output.subarray(cursor, end);
    const separator = record.indexOf(9);
    if (separator < 0) throw new Error("git ls-tree returned a malformed record");
    const [mode, type, oid] = record.subarray(0, separator).toString("ascii").split(" ");
    const pathBytes = Buffer.from(record.subarray(separator + 1));
    let path: string;
    try {
      path = pathDecoder.decode(pathBytes);
    } catch {
      throw new Error("git tree contains a path that is not valid UTF-8");
    }
    if (!mode || !type || !oid || !path)
      throw new Error("git ls-tree returned an incomplete record");
    entries.push({ mode, type, oid, path, pathBytes });
    cursor = end + 1;
  }
  return entries.sort((left, right) => Buffer.compare(left.pathBytes, right.pathBytes));
}

/** Read blob bytes by object id. Git's batch protocol avoids filters and checkout transforms. */
export function readBlobs(repo: string, entries: readonly TreeEntry[]): Map<string, Buffer> {
  const blobs = new Map<string, Buffer>();
  const oids = [
    ...new Set(entries.filter((entry) => entry.type === "blob").map((entry) => entry.oid)),
  ];
  if (oids.length === 0) return blobs;
  const output = git(repo, ["cat-file", "--batch"], Buffer.from(`${oids.join("\n")}\n`, "ascii"));
  let cursor = 0;
  for (const oid of oids) {
    const headerEnd = output.indexOf(10, cursor);
    if (headerEnd < 0) throw new Error(`git cat-file omitted header for ${oid}`);
    const header = output.subarray(cursor, headerEnd).toString("ascii").split(" ");
    if (header[0] !== oid || header[1] !== "blob")
      throw new Error(`git cat-file returned an unexpected object for ${oid}`);
    const size = Number(header[2]);
    if (!Number.isSafeInteger(size) || size < 0)
      throw new Error(`git cat-file returned an invalid size for ${oid}`);
    const start = headerEnd + 1;
    const end = start + size;
    if (end >= output.length || output[end] !== 10)
      throw new Error(`git cat-file returned truncated bytes for ${oid}`);
    blobs.set(oid, output.subarray(start, end));
    cursor = end + 1;
  }
  return blobs;
}
