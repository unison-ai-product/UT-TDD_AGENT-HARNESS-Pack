import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, normalize, relative } from "node:path";
import { digestConsumerRuntimeBytes } from "./consumer-node-runtime.ts";
import { OVERRIDES_DIR } from "./consumer-overrides.ts";

/** 配布 file の版上げ書き込みと digest 照合 (#2484)。差し替え (`.ut-tdd/overrides/`) は配布物ではない。 */

export interface DistributedFile {
  path: string;
  content: Uint8Array;
}
export interface DistributedFileDeps {
  writeFile(path: string, content: Uint8Array): void;
  readFile(path: string): Uint8Array | undefined;
}
export const nodeDistributedFileDeps: DistributedFileDeps = {
  writeFile(path, content) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  },
  readFile(path) {
    try {
      return readFileSync(path);
    } catch {
      return undefined;
    }
  },
};

export type PathProblem = "distributed_path_in_overrides" | "distributed_path_invalid";

/** 区切り・`.`・`..`・大文字小文字を正規化してから、overrides 配下か root の外かを判定する。 */
export function classifyDistributedPath(root: string, path: string): PathProblem | undefined {
  if (path === "" || isAbsolute(path) || /^[A-Za-z]:/.test(path)) return "distributed_path_invalid";
  const rel = relative(root, join(root, normalize(path.replaceAll("\\", "/"))));
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return "distributed_path_invalid";
  const lower = rel.replaceAll("\\", "/").toLowerCase();
  const dir = OVERRIDES_DIR.replaceAll("\\", "/").toLowerCase();
  return lower === dir || lower.startsWith(`${dir}/`) ? "distributed_path_in_overrides" : undefined;
}

export type ApplyResult =
  | { ok: true; written: string[] }
  | { ok: false; reason: PathProblem; path: string };

/** 全 path を検査してから書く。1 件でも拒否なら 1 byte も書かない。 */
export function applyDistributedFiles(
  root: string,
  files: readonly DistributedFile[],
  deps: DistributedFileDeps = nodeDistributedFileDeps,
): ApplyResult {
  for (const file of files) {
    const problem = classifyDistributedPath(root, file.path);
    if (problem) return { ok: false, reason: problem, path: file.path };
  }
  const written: string[] = [];
  for (const file of files) {
    deps.writeFile(join(root, file.path), file.content);
    written.push(file.path);
  }
  return { ok: true, written };
}

export interface ExpectedDigest {
  path: string;
  digest: string;
  /** true のとき、managed block (marker を含む) の digest を照合する。block の外は consumer 所有。 */
  block?: true;
}

const BLOCK_START = "<!-- UT-TDD:managed:start -->";
const BLOCK_END = "<!-- UT-TDD:managed:end -->";

/** managed block の bytes。block が 1 つで marker が対になっていなければ undefined。 */
function extractManagedBlock(bytes: Uint8Array): Uint8Array | undefined {
  const text = Buffer.from(bytes).toString("utf8");
  const start = text.indexOf(BLOCK_START);
  const end = text.indexOf(BLOCK_END);
  if (start < 0 || end < start) return undefined;
  if (text.indexOf(BLOCK_START, start + 1) >= 0 || text.indexOf(BLOCK_END, end + 1) >= 0) {
    return undefined;
  }
  return Buffer.from(text.slice(start, end + BLOCK_END.length), "utf8");
}
export interface VerifyFinding {
  path: string;
  reason: "digest_mismatch" | "missing" | "managed_block_missing" | PathProblem;
  expected: string;
  actual?: string;
}
export interface VerifyResult {
  ok: boolean;
  findings: VerifyFinding[];
}

/** 配った file の現在の digest を期待値と照合する (直接書き換えの検出)。 */
export function verifyDistributedFiles(
  root: string,
  expected: readonly ExpectedDigest[],
  deps: DistributedFileDeps = nodeDistributedFileDeps,
): VerifyResult {
  const findings: VerifyFinding[] = [];
  for (const item of expected) {
    const problem = classifyDistributedPath(root, item.path);
    if (problem) {
      findings.push({ path: item.path, reason: problem, expected: item.digest });
      continue;
    }
    const bytes = deps.readFile(join(root, item.path));
    if (bytes === undefined) {
      findings.push({ path: item.path, reason: "missing", expected: item.digest });
      continue;
    }
    let target = bytes;
    if (item.block) {
      const block = extractManagedBlock(bytes);
      if (block === undefined) {
        findings.push({ path: item.path, reason: "managed_block_missing", expected: item.digest });
        continue;
      }
      target = block;
    }
    const actual = digestConsumerRuntimeBytes(target);
    if (actual !== item.digest) {
      findings.push({ path: item.path, reason: "digest_mismatch", expected: item.digest, actual });
    }
  }
  return { ok: findings.length === 0, findings };
}
