import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import type { Failure, Outcome, TreeHashInput } from "./tree-hash-types.ts";

export const SHA40 = /^[0-9a-f]{40}$/;
export const SHA64 = /^[0-9a-f]{64}$/;
export const MOVE_ROOT = "docs/governance/candidates/v4-roadmap/migration";
export const RESOLUTION_RE = /^issue[0-9]+-move-resolutions-[^/]+\.json$/;

/** 追跡 file の一覧は repo の大きさに比例するため、既定の 1 MiB では足りなくなる。 */
const GIT_MAX_BUFFER = 256 * 1024 * 1024;

export function cleanGitEnvironment(additions: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        !/^GIT_(?:DIR|COMMON_DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES)$/.test(
          key,
        ) && !/^GIT_CONFIG_(?:COUNT|KEY_[0-9]+|VALUE_[0-9]+)$/.test(key),
    ),
  );
  return { ...env, ...additions };
}

export function stableJson(value: unknown): string {
  const sort = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(sort)
      : v && typeof v === "object"
        ? Object.fromEntries(
            Object.keys(v as object)
              .sort()
              .map((key) => [key, sort((v as Record<string, unknown>)[key])]),
          )
        : v;
  return `${JSON.stringify(sort(value), null, 2)}\n`;
}

export function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

export function git(
  repo: string,
  args: readonly string[],
  options: { env?: NodeJS.ProcessEnv; input?: Buffer } = {},
): Buffer {
  return execFileSync("git", ["-C", repo, ...args], {
    env: {
      ...cleanGitEnvironment(),
      GIT_CONFIG_NOSYSTEM: "1",
      ...options.env,
    },
    input: options.input,
    encoding: "buffer",
    maxBuffer: GIT_MAX_BUFFER,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
}

export function failed(
  classification: Failure["classification"],
  missing: string[] = [],
  rule?: number,
): Outcome {
  const missingValue = missing.length === 1 ? missing[0] : missing;
  return {
    exit: 2,
    classification,
    ok: false,
    missing: missingValue,
    ...(rule ? { rule } : {}),
  };
}

export function checkObject(repo: string, value: unknown): boolean {
  if (typeof value !== "string" || !SHA40.test(value)) return false;
  try {
    git(repo, ["cat-file", "-e", `${value}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

export function isSha1(repo: string): boolean {
  try {
    return git(repo, ["rev-parse", "--show-object-format"]).toString("ascii").trim() === "sha1";
  } catch {
    return false;
  }
}

export function validateCommonInputs(input: TreeHashInput): Outcome | undefined {
  if (!input || typeof input !== "object") return failed("input_missing", ["input"]);
  if (!existsSync(input.repoDir)) return failed("input_missing", ["repoDir"]);
  if (!isSha1(input.repoDir))
    return { exit: 2, classification: "object_format_unsupported", ok: false, missing: [] };
  const missing = ["baseCommit", "codemodCommit", "exactHead"].filter(
    (key) => !checkObject(input.repoDir, input[key]),
  );
  if (missing.length) return failed("input_missing", missing);
  try {
    git(input.repoDir, ["merge-base", "--is-ancestor", input.baseCommit, input.exactHead]);
  } catch {
    return {
      exit: 2,
      classification: "base_not_ancestor_of_head",
      ok: false,
      missing: [],
    };
  }
  return undefined;
}
