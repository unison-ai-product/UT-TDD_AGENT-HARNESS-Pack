import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { SystemGitCommandPort } from "../git/system-command.ts";
import type { GitTreeEntry } from "./reference-commit.ts";
import { mapMovedPath, type RewriteMove } from "./reference-rewrite.ts";

export type MovedAttributeCheck =
  | { ok: true }
  | { ok: false; reason: "attribute_change"; paths: readonly [string, string] };

function removeTemporaryRoot(path: string): void {
  const absolutePath = resolve(path);
  if (
    dirname(absolutePath) !== resolve(tmpdir()) ||
    !basename(absolutePath).startsWith("ut-tdd-attribute-check-")
  ) {
    throw new Error("refusing to remove an unexpected attribute-check directory");
  }
  rmSync(absolutePath, { recursive: true, force: true });
}

function runGit(
  args: readonly string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv; input?: Uint8Array },
): Buffer {
  return Buffer.from(
    new SystemGitCommandPort(options.cwd).run(args, {
      ...(options.env ? { env: options.env } : {}),
      ...(options.input ? { input: options.input } : {}),
    }),
  );
}

/** Parse and validate `git check-attr -z -a --stdin` output. */
export function parseBaseTreeAttributeOutput(
  output: Uint8Array,
  requestedPaths: readonly string[],
): ReadonlyMap<string, readonly string[]> {
  const bytes = Buffer.from(output);
  if (bytes.length > 0 && bytes[bytes.length - 1] !== 0) {
    throw new Error("git check-attr returned unterminated NUL output");
  }
  const fields = bytes.toString("utf8").split("\0");
  if (fields.at(-1) === "") fields.pop();
  if (fields.length % 3 !== 0) throw new Error("git check-attr returned malformed NUL output");

  const valuesByPath = new Map(requestedPaths.map((path) => [path, [] as string[]]));
  const attributesByPath = new Map<string, Set<string>>();
  for (let index = 0; index < fields.length; index += 3) {
    const path = fields[index];
    const attribute = fields[index + 1];
    const value = fields[index + 2];
    const values = path === undefined ? undefined : valuesByPath.get(path);
    if (!values || !attribute || value === undefined) {
      throw new Error("git check-attr returned an unexpected record");
    }
    let seenAttributes = attributesByPath.get(path as string);
    if (!seenAttributes) {
      seenAttributes = new Set();
      attributesByPath.set(path as string, seenAttributes);
    }
    if (seenAttributes.has(attribute)) {
      throw new Error("git check-attr returned a duplicate attribute record");
    }
    seenAttributes.add(attribute);
    values.push(`${attribute}\0${value}`);
  }
  for (const values of valuesByPath.values()) {
    values.sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
  }
  return valuesByPath;
}

/** Read attributes for paths in one isolated, NUL-delimited Git invocation. */
export function readBaseTreeAttributes(input: {
  repo: string;
  baseCommit: string;
  paths: readonly string[];
}): ReadonlyMap<string, readonly string[]> {
  const paths = [...new Set(input.paths)];
  if (paths.some((path) => path.length === 0 || path.includes("\0"))) {
    throw new Error("git check-attr path list contains an invalid path");
  }
  if (paths.length === 0) return new Map();
  const gitPaths = [...paths].sort();

  let temporaryRoot: string | undefined;
  try {
    const objectDirectory = runGit(
      ["rev-parse", "--path-format=absolute", "--git-path", "objects"],
      { cwd: input.repo },
    )
      .toString("utf8")
      .trim();
    temporaryRoot = mkdtempSync(join(tmpdir(), "ut-tdd-attribute-check-"));
    const gitDirectory = join(temporaryRoot, "gitdir");
    const emptyAttributesFile = join(temporaryRoot, "attributes");
    writeFileSync(emptyAttributesFile, Buffer.alloc(0));
    runGit(["init", "--bare", "--template=", gitDirectory], { cwd: input.repo });
    const isolatedEnv: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_DIR: gitDirectory,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: objectDirectory,
      GIT_ATTR_NOSYSTEM: "1",
    };
    delete isolatedEnv.GIT_WORK_TREE;
    delete isolatedEnv.GIT_COMMON_DIR;
    delete isolatedEnv.GIT_INDEX_FILE;
    const output = runGit(
      [
        "-c",
        `core.attributesFile=${emptyAttributesFile}`,
        "check-attr",
        `--source=${input.baseCommit}`,
        "-z",
        "-a",
        "--stdin",
      ],
      {
        cwd: input.repo,
        env: isolatedEnv,
        input: Buffer.concat(gitPaths.map((path) => Buffer.from(`${path}\0`, "utf8"))),
      },
    );
    return parseBaseTreeAttributeOutput(output, paths);
  } finally {
    if (temporaryRoot) removeTemporaryRoot(temporaryRoot);
  }
}

/** Compare move attributes from only base-tree .gitattributes, isolated from ambient sources. */
export function checkMovedAttributes(input: {
  repo: string;
  baseCommit: string;
  moves: readonly RewriteMove[];
  entries: readonly GitTreeEntry[];
}): MovedAttributeCheck {
  const comparisons: { source: string; destination: string }[] = [];
  const paths: string[] = [];
  for (const entry of input.entries) {
    const destination = mapMovedPath(entry.path, input.moves);
    if (!destination || destination === entry.path) continue;
    comparisons.push({ source: entry.path, destination });
    paths.push(entry.path, destination);
  }
  const attributes = readBaseTreeAttributes({
    repo: input.repo,
    baseCommit: input.baseCommit,
    paths,
  });
  for (const { source, destination } of comparisons) {
    const sourceAttributes = attributes.get(source);
    const destinationAttributes = attributes.get(destination);
    if (!sourceAttributes || !destinationAttributes) {
      throw new Error("git check-attr result omitted a requested path");
    }
    if (
      sourceAttributes.length !== destinationAttributes.length ||
      sourceAttributes.some((value, index) => value !== destinationAttributes[index])
    ) {
      return { ok: false, reason: "attribute_change", paths: [source, destination] };
    }
  }
  return { ok: true };
}
