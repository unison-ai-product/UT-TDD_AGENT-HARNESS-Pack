/**
 * `merged_clean` の実 byte 証拠 (L6 §6.2 / §6.3、L7 U-WTLIFE-052(g)/060/061/062)。
 * 実 index には一切書かない: index は byte コピーに対してだけ読み、write-tree もコピーに行う。
 * worktree が trash にあって admin entry が無くても同じ手順で再計算できるよう、
 * GIT_DIR (common dir)・GIT_WORK_TREE・GIT_INDEX_FILE を明示する。
 */
import { createHash } from "node:crypto";
import {
  copyFileSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmdirSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ContentEvidence } from "../domain/auto-purge.ts";
import { git } from "./git-exec.ts";

export interface EvidenceInput {
  /** git common dir (GIT_DIR として使う)。 */
  readonly commonDir: string;
  readonly workTree: string;
  /** 実 index file の path。読み取りだけで、書かない。 */
  readonly indexFile: string;
  /** 比較に使う HEAD の oid (HEAD そのものを引かない)。 */
  readonly headOid: string;
}

export interface ByteCheck {
  readonly matchesHead: boolean;
  readonly mismatchPaths: readonly string[];
}

function sha256(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

/** index を一時コピーして fn に渡し、必ず一時コピーを消す。 */
export function withIndexCopy<T>(indexFile: string, fn: (copy: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "ut-tdd-index-copy-"));
  const copy = join(dir, "index");
  try {
    copyFileSync(indexFile, copy);
    return fn(copy);
  } finally {
    for (const name of readdirSync(dir)) unlinkSync(join(dir, name));
    rmdirSync(dir);
  }
}

function env(input: EvidenceInput, indexCopy: string): Record<string, string> {
  return {
    GIT_DIR: input.commonDir,
    GIT_WORK_TREE: input.workTree,
    GIT_INDEX_FILE: indexCopy,
  };
}

function splitZ(text: string): string[] {
  return text.split("\0").filter((entry) => entry !== "");
}

function fileDigest(workTree: string, path: string): string {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(join(workTree, path));
  } catch {
    return "MISSING";
  }
  if (stat.isSymbolicLink()) return `symlink:${sha256(readlinkSync(join(workTree, path)))}`;
  if (!stat.isFile()) return "NOT_A_FILE";
  return sha256(readFileSync(join(workTree, path)));
}

/** git が書き戻さない読み取りだけの evidence。`index_tree_oid` は write-tree (コピー) の結果。 */
export function computeContentEvidence(input: EvidenceInput): ContentEvidence {
  return withIndexCopy(input.indexFile, (copy) => {
    const opts = { cwd: input.workTree, env: env(input, copy) };
    const tracked = splitZ(git(["ls-files", "-z"], opts)).sort();
    const trackedLines = tracked.map((path) => `${path}\0${fileDigest(input.workTree, path)}\n`);
    const nonIgnored = [
      ...new Set(
        splitZ(git(["ls-files", "-z", "--cached", "--others", "--exclude-standard"], opts)),
      ),
    ].sort();
    return {
      trackedDigest: `sha256:${sha256(trackedLines.join(""))}`,
      untrackedDigest: `sha256:${sha256(nonIgnored.join("\0"))}`,
      indexTreeOid: git(["write-tree"], opts).trim(),
    };
  });
}

function headBlobs(input: EvidenceInput, copy: string): Map<string, { mode: string; oid: string }> {
  const out = git(["ls-tree", "-r", "-z", input.headOid], {
    cwd: input.workTree,
    env: env(input, copy),
  });
  const blobs = new Map<string, { mode: string; oid: string }>();
  for (const entry of splitZ(out)) {
    const tab = entry.indexOf("\t");
    const [mode, , oid] = entry.slice(0, tab).split(" ");
    if (mode !== undefined && oid !== undefined) blobs.set(entry.slice(tab + 1), { mode, oid });
  }
  return blobs;
}

/** 追跡内容・index の tree・非 ignored 集合が、全て HEAD と一致するか (L6 §6.2 merged_clean (4))。 */
export function checkBytesAgainstHead(input: EvidenceInput): ByteCheck {
  return withIndexCopy(input.indexFile, (copy) => {
    const opts = { cwd: input.workTree, env: env(input, copy) };
    const head = headBlobs(input, copy);
    const mismatch = new Set<string>();
    const tracked = splitZ(git(["ls-files", "-z"], opts)).sort();
    const hashable: string[] = [];
    for (const path of tracked) {
      const expected = head.get(path);
      const stat = lstatSync(join(input.workTree, path), { throwIfNoEntry: false });
      // 通常ファイル以外 (symlink / submodule / 欠落) は検証できないので不一致 (安全側)。
      if (expected === undefined || expected.mode === "160000" || !stat?.isFile()) {
        mismatch.add(path);
      } else if (/[\r\n]/u.test(path)) mismatch.add(path);
      else hashable.push(path);
    }
    if (hashable.length > 0) {
      const hashes = git(["hash-object", "--stdin-paths"], {
        ...opts,
        input: `${hashable.join("\n")}\n`,
      })
        .split(/\r?\n/u)
        .filter((line) => line !== "");
      hashable.forEach((path, i) => {
        if (hashes[i] !== head.get(path)?.oid) mismatch.add(path);
      });
    }
    const headTree = git(["rev-parse", `${input.headOid}^{tree}`], opts).trim();
    const indexTree = git(["write-tree"], opts).trim();
    const nonIgnored = new Set(
      splitZ(git(["ls-files", "-z", "--cached", "--others", "--exclude-standard"], opts)),
    );
    for (const path of nonIgnored) if (!head.has(path)) mismatch.add(path);
    for (const path of head.keys()) if (!nonIgnored.has(path)) mismatch.add(path);
    const treeOk = headTree === indexTree;
    return { matchesHead: mismatch.size === 0 && treeOk, mismatchPaths: [...mismatch].sort() };
  });
}

/**
 * index に assume-unchanged / skip-worktree の flag が 1 件でもあるか (L6 §6.3(c))。
 * `ls-files -v` の先頭 tag が `H` (通常) 以外 (小文字 = assume-unchanged、`S` = skip-worktree) なら true。
 * 観測できない (git 失敗) ときは true (fail-close)。実 index には触れず、コピーだけを読む。
 */
export function flagsPresent(input: EvidenceInput): boolean {
  try {
    return withIndexCopy(input.indexFile, (copy) => {
      const out = git(["ls-files", "-v", "-z"], { cwd: input.workTree, env: env(input, copy) });
      return splitZ(out).some((entry) => entry[0] !== "H" || entry[1] !== " ");
    });
  } catch {
    return true;
  }
}
