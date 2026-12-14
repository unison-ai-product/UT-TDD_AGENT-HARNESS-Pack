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
  options: { cwd: string; env?: NodeJS.ProcessEnv },
): Buffer {
  return Buffer.from(new SystemGitCommandPort(options.cwd).run(args, { env: options.env }));
}

function attributeValues(input: {
  repo: string;
  gitDirectory: string;
  emptyAttributesFile: string;
  objectDirectory: string;
  baseCommit: string;
  path: string;
}): string[] {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_DIR: input.gitDirectory,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: input.objectDirectory,
    GIT_ATTR_NOSYSTEM: "1",
  };
  delete env.GIT_WORK_TREE;
  delete env.GIT_COMMON_DIR;
  delete env.GIT_INDEX_FILE;
  const output = runGit(
    [
      "-c",
      `core.attributesFile=${input.emptyAttributesFile}`,
      "check-attr",
      `--source=${input.baseCommit}`,
      "-z",
      "-a",
      "--",
      input.path,
    ],
    { cwd: input.repo, env },
  );
  const fields = output.toString("utf8").split("\0");
  fields.pop();
  if (fields.length % 3 !== 0) throw new Error("git check-attr returned malformed NUL output");
  const values: string[] = [];
  for (let index = 0; index < fields.length; index += 3) {
    const foundPath = fields[index];
    const attribute = fields[index + 1];
    const value = fields[index + 2];
    if (foundPath !== input.path || attribute === undefined || value === undefined) {
      throw new Error("git check-attr returned an unexpected record");
    }
    values.push(`${attribute}\0${value}`);
  }
  return values.sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
}

/** Compare move attributes from only base-tree .gitattributes, isolated from ambient sources. */
export function checkMovedAttributes(input: {
  repo: string;
  baseCommit: string;
  moves: readonly RewriteMove[];
  entries: readonly GitTreeEntry[];
}): MovedAttributeCheck {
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

    for (const entry of input.entries) {
      const destination = mapMovedPath(entry.path, input.moves);
      if (!destination || destination === entry.path) continue;
      const sourceAttributes = attributeValues({
        repo: input.repo,
        gitDirectory,
        emptyAttributesFile,
        objectDirectory,
        baseCommit: input.baseCommit,
        path: entry.path,
      });
      const destinationAttributes = attributeValues({
        repo: input.repo,
        gitDirectory,
        emptyAttributesFile,
        objectDirectory,
        baseCommit: input.baseCommit,
        path: destination,
      });
      if (
        sourceAttributes.length !== destinationAttributes.length ||
        sourceAttributes.some((value, index) => value !== destinationAttributes[index])
      ) {
        return { ok: false, reason: "attribute_change", paths: [entry.path, destination] };
      }
    }
    return { ok: true };
  } finally {
    if (temporaryRoot) removeTemporaryRoot(temporaryRoot);
  }
}
