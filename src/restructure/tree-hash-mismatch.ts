import { listTreeFiles, type TreeEntry } from "./git-tree.ts";
import type { MoveTableMove } from "./move-table-validation.ts";
import { git } from "./tree-hash-support.ts";
import type { MismatchEntry, MismatchReport } from "./tree-hash-types.ts";

interface TreeSide {
  mode: string;
  blob: string;
  kind: "file" | "symlink" | "gitlink";
}
export interface MismatchInput {
  repoDir: string;
  baseCommit: string;
  expectedTree: string;
  actualTree: string;
  moves: readonly MoveTableMove[];
  rewrittenFiles: readonly string[];
}

function treeSide(entries: readonly TreeEntry[]): Map<string, TreeSide> {
  return new Map(
    entries
      .filter((entry) => entry.type === "blob" || entry.type === "commit")
      .map((entry) => [
        entry.path,
        {
          mode: entry.mode,
          blob: entry.oid,
          kind: entry.mode === "120000" ? "symlink" : entry.mode === "160000" ? "gitlink" : "file",
        },
      ]),
  );
}

function rawChangedPaths(repo: string, expectedTree: string, actualTree: string): string[] {
  const raw = git(repo, [
    "diff-tree",
    "-r",
    "--raw",
    "--no-renames",
    "--no-abbrev",
    "-z",
    expectedTree,
    actualTree,
  ]);
  const fields = raw.toString("utf8").split("\0");
  const paths: string[] = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const header = fields[index];
    const path = fields[index + 1];
    if (header?.startsWith(":") && path) paths.push(path);
  }
  return paths.sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
}

function movedPath(path: string, move: MoveTableMove): string | undefined {
  if (move.kind === "file") return path === move.from ? move.to : undefined;
  return path.startsWith(`${move.from}/`) ? move.to + path.slice(move.from.length) : undefined;
}

function isEolOnly(left: Buffer, right: Buffer): boolean {
  const normalize = (bytes: Buffer): Buffer =>
    Buffer.from(bytes.toString("binary").replace(/\r\n/g, "\n"), "binary");
  return !left.equals(right) && normalize(left).equals(normalize(right));
}

function blob(repo: string, side: TreeSide | null): Buffer | undefined {
  if (!side || side.kind === "gitlink") return undefined;
  try {
    return git(repo, ["cat-file", "blob", side.blob]);
  } catch {
    return undefined;
  }
}

function unifiedDiff(before: Buffer, after: Buffer): string {
  const left = before.toString("utf8").replace(/\r\n/g, "\n").split("\n");
  const right = after.toString("utf8").replace(/\r\n/g, "\n").split("\n");
  let start = 0;
  while (start < left.length && start < right.length && left[start] === right[start]) start += 1;
  let leftEnd = left.length;
  let rightEnd = right.length;
  while (leftEnd > start && rightEnd > start && left[leftEnd - 1] === right[rightEnd - 1]) {
    leftEnd -= 1;
    rightEnd -= 1;
  }
  const oldCount = leftEnd - start;
  const newCount = rightEnd - start;
  return [
    `@@ -${Math.max(1, start + 1)},${oldCount} +${Math.max(1, start + 1)},${newCount} @@`,
    ...left.slice(start, leftEnd).map((line) => `-${line}`),
    ...right.slice(start, rightEnd).map((line) => `+${line}`),
  ].join("\n");
}

function moveSets(baseEntries: readonly TreeEntry[], moves: readonly MoveTableMove[]) {
  const from = new Set<string>();
  const destination = new Set<string>();
  for (const entry of baseEntries) {
    for (const move of moves) {
      if (move.kind === "file" && entry.path === move.from) {
        from.add(entry.path);
        destination.add(move.to);
      } else {
        const target = movedPath(entry.path, move);
        if (target) {
          from.add(entry.path);
          destination.add(target);
        }
      }
    }
  }
  return { from, destination };
}

function pairMovedDestinations(
  paths: readonly string[],
  sides: { expected: Map<string, TreeSide>; actual: Map<string, TreeSide> },
  movePaths: { from: ReadonlySet<string>; destination: ReadonlySet<string> },
): Map<string, string> {
  const { expected, actual } = sides;
  const { from, destination } = movePaths;
  const onlyExpected = paths.filter((path) => expected.has(path) && !actual.has(path));
  const onlyActual = paths.filter(
    (path) => actual.has(path) && !expected.has(path) && !from.has(path),
  );
  const paired = new Map<string, string>();
  const used = new Set<string>();
  for (const actualPath of onlyActual) {
    const side = actual.get(actualPath);
    const expectedPath = onlyExpected.find((candidate) => {
      const expectedSide = expected.get(candidate);
      return (
        destination.has(candidate) &&
        !used.has(candidate) &&
        side?.mode === expectedSide?.mode &&
        side?.blob === expectedSide?.blob
      );
    });
    if (expectedPath) {
      paired.set(actualPath, expectedPath);
      used.add(expectedPath);
    }
  }
  return paired;
}

export function classifyTreeMismatch(input: MismatchInput): MismatchReport {
  const expected = treeSide(listTreeFiles(input.repoDir, input.expectedTree));
  const actual = treeSide(listTreeFiles(input.repoDir, input.actualTree));
  const base = listTreeFiles(input.repoDir, input.baseCommit);
  const { from, destination } = moveSets(base, input.moves);
  const changed = rawChangedPaths(input.repoDir, input.expectedTree, input.actualTree);
  const unexpectedPairs = pairMovedDestinations(
    changed,
    { expected, actual },
    { from, destination },
  );
  const rewritten = new Set(input.rewrittenFiles);
  const entries: MismatchEntry[] = changed.map((path) => {
    const expectedSide = expected.get(path) ?? null;
    const actualSide = actual.get(path) ?? null;
    let classification: string;
    let role: string | undefined;
    let modeAlsoDiffers: boolean | undefined;
    let eolOnly: boolean | undefined;
    let diff: string | undefined;
    if (expectedSide && actualSide && expectedSide.kind !== actualSide.kind) {
      classification = "type_change";
    } else if (expectedSide && actualSide && expectedSide.blob === actualSide.blob) {
      classification = "mode_only";
    } else if (expectedSide && actualSide) {
      classification = rewritten.has(path)
        ? "rewrite_content_mismatch"
        : destination.has(path)
          ? "moved_content_mismatch"
          : "outside_codemod_scope";
      modeAlsoDiffers = expectedSide.mode !== actualSide.mode || undefined;
      const before = blob(input.repoDir, expectedSide);
      const after = blob(input.repoDir, actualSide);
      if (before && after) {
        diff = unifiedDiff(before, after);
        eolOnly = isEolOnly(before, after) || undefined;
      }
    } else if (expectedSide && destination.has(path)) {
      classification = "move_mismatch";
      role = "missing_destination";
    } else if (actualSide && from.has(path)) {
      classification = "move_mismatch";
      role = "source_remains";
    } else if (actualSide && unexpectedPairs.has(path)) {
      classification = "move_mismatch";
      role = "unexpected_destination";
    } else {
      classification = "outside_codemod_scope";
    }
    return {
      path,
      classification,
      ...(role ? { role } : {}),
      ...(modeAlsoDiffers ? { mode_also_differs: true } : {}),
      ...(eolOnly ? { eol_only: true } : {}),
      ...(diff ? { diff } : {}),
      expected: expectedSide ? { mode: expectedSide.mode, blob: expectedSide.blob } : null,
      actual: actualSide ? { mode: actualSide.mode, blob: actualSide.blob } : null,
    };
  });
  const counts: Record<string, number> = {};
  for (const entry of entries)
    counts[entry.classification] = (counts[entry.classification] ?? 0) + 1;
  return { counts, entries };
}

export function causeCandidates(counts: Record<string, number>): string[] {
  const causes: string[] = [];
  if (
    ["outside_codemod_scope", "moved_content_mismatch", "mode_only", "type_change"].some(
      (key) => (counts[key] ?? 0) > 0,
    )
  )
    causes.push("handwritten_change");
  if ((counts.move_mismatch ?? 0) > 0) causes.push("move_table");
  if ((counts.rewrite_content_mismatch ?? 0) > 0) causes.push("codemod_or_resolution_table");
  return causes;
}
