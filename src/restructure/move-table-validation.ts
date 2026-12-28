import { Buffer } from "node:buffer";
import type { TreeEntry } from "./git-tree.ts";

export interface MoveTableMove {
  from: string;
  to: string;
  kind: "file" | "dir";
}

export interface MoveTableViolation {
  rule: 1 | 2 | 3 | 4 | 5 | 6 | 7;
  reason: string;
  paths: readonly string[];
}

export function normalizeMovePath(path: string): string {
  return path
    .split("/")
    .map((part) => part.toLowerCase())
    .join("/");
}

const norm = normalizeMovePath;

function validPath(path: string): boolean {
  return (
    path.length > 0 &&
    !path.startsWith("/") &&
    !path.endsWith("/") &&
    !path.includes("\\") &&
    !path.includes("\0") &&
    Buffer.from(path).toString("utf8") === path &&
    !path.split("/").some((part) => part === "" || part === "." || part === "..")
  );
}

function ancestors(path: string): string[] {
  const parts = path.split("/");
  return parts.slice(1).map((_part, index) => parts.slice(0, index + 1).join("/"));
}

function overlaps(left: string, right: string): boolean {
  const a = norm(left);
  const b = norm(right);
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/** Pure RP §4.1 rules 2–7 validation over one base commit tree. Rule 1's
 * origin/main ancestry and minimum Git version are checked at the CLI edge. */
export function validateMoveTable(input: {
  baseCommit: string;
  moves: readonly MoveTableMove[];
  tree: readonly TreeEntry[];
  moveTablePath?: string;
}): readonly MoveTableViolation[] {
  const violations: MoveTableViolation[] = [];
  const add = (
    rule: MoveTableViolation["rule"],
    reason: string,
    paths: readonly string[] = [],
  ): void => {
    violations.push({ rule, reason, paths });
  };
  const { moves, tree } = input;
  const filePaths = new Set(
    tree
      .filter((entry) => entry.type === "blob" || entry.type === "commit")
      .map((entry) => entry.path),
  );
  const filePathOrder = new Map([...filePaths].map((path, index) => [path, index]));
  const dirs = new Set<string>();
  for (const path of filePaths) for (const dir of ancestors(path)) dirs.add(dir);
  const allPaths = new Set([...filePaths, ...dirs]);
  const pathsByNorm = new Map<string, string[]>();
  for (const path of allPaths) {
    const key = norm(path);
    const list = pathsByNorm.get(key) ?? [];
    list.push(path);
    pathsByNorm.set(key, list);
  }
  if (!/^[0-9a-f]{40}$/.test(input.baseCommit))
    add(1, "base_commit must be a full lowercase 40-character SHA");
  if (moves.length === 0) add(6, "moves must not be empty");
  let previous: string | undefined;
  for (const move of moves) {
    if (!validPath(move.from) || !validPath(move.to))
      add(2, "paths must be normalized POSIX repository-relative paths", [move.from, move.to]);
    if (move.kind !== "file" && move.kind !== "dir")
      add(2, "kind must be file or dir", [move.from]);
    if (
      previous !== undefined &&
      Buffer.compare(Buffer.from(previous), Buffer.from(move.from)) >= 0
    ) {
      add(6, "moves must be strictly sorted by from-path UTF-8 bytes", [previous, move.from]);
    }
    previous = move.from;
    const sourceNorm = norm(move.from);
    const sourceEntry = tree.find((entry) => entry.path === move.from && entry.type === "blob");
    const hasSourceDir = dirs.has(move.from);
    if (
      (move.kind === "file" && !sourceEntry?.mode.startsWith("100")) ||
      (move.kind === "dir" && !hasSourceDir)
    ) {
      add(3, "from path does not exist with the required ordinary file or tree kind", [move.from]);
    }
    if (
      [".git", ".ut-tdd", ".claude", ".codex", ".github"].some(
        (blocked) =>
          sourceNorm === blocked ||
          sourceNorm.startsWith(`${blocked}/`) ||
          norm(move.to) === blocked ||
          norm(move.to).startsWith(`${blocked}/`),
      )
    ) {
      add(7, "from or to is inside a protected path", [move.from, move.to]);
    }
    if (
      input.moveTablePath &&
      (overlaps(move.from, input.moveTablePath) || overlaps(move.to, input.moveTablePath))
    ) {
      add(7, "move table file must not be a move source or destination", [
        input.moveTablePath,
        move.from,
        move.to,
      ]);
    }
    const targetNorm = norm(move.to);
    for (const existing of pathsByNorm.get(targetNorm) ?? []) {
      add(4, "to collides with an existing tree path", [move.to, existing]);
    }
    const existingFileAncestors = ancestors(move.to)
      .flatMap((ancestor) => pathsByNorm.get(norm(ancestor)) ?? [])
      .filter((path) => filePaths.has(path))
      .sort((left, right) => (filePathOrder.get(left) ?? 0) - (filePathOrder.get(right) ?? 0));
    for (const existing of existingFileAncestors) {
      add(4, "to has an existing blob ancestor", [move.to, existing]);
    }
    for (const ancestor of ancestors(move.to)) {
      for (const existingDir of pathsByNorm.get(norm(ancestor)) ?? []) {
        if (dirs.has(existingDir) && existingDir !== ancestor)
          add(4, "to ancestor differs in case from an existing tree", [ancestor, existingDir]);
      }
    }
  }
  const targets = new Map<string, string>();
  for (const move of moves) {
    for (const path of [move.to, ...ancestors(move.to)]) {
      const key = norm(path);
      const existing = targets.get(key);
      if (existing && existing !== path)
        add(4, "move targets contain a case collision", [existing, path]);
      targets.set(key, path);
    }
  }
  for (let leftIndex = 0; leftIndex < moves.length; leftIndex += 1) {
    const left = moves[leftIndex];
    if (!left) continue;
    for (let rightIndex = leftIndex + 1; rightIndex < moves.length; rightIndex += 1) {
      const right = moves[rightIndex];
      if (!right) continue;
      if ([left.from, left.to].some((a) => [right.from, right.to].some((b) => overlaps(a, b)))) {
        add(5, "moves overlap by equality, ancestry, or descent", [
          left.from,
          left.to,
          right.from,
          right.to,
        ]);
      }
    }
  }
  return violations;
}
