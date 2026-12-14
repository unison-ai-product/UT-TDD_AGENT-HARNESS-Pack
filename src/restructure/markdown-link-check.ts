import { execFileSync } from "node:child_process";
import { posix } from "node:path";
import { decodeHTML } from "entities";
import { marked, type Token } from "marked";
import { listTreeFiles, readBlobs, type TreeEntry } from "./git-tree.ts";

const ARCHIVE_PREFIXES = [
  "docs/archive/",
  "docs/governance/candidates/v4-roadmap/migration/",
  ".ut-tdd/",
  "docs/handover/",
  "docs/migration/",
] as const;

export interface MarkdownLinkMove {
  readonly from: string;
  readonly to: string;
  readonly kind: "file" | "dir";
}

export interface MarkdownLinkProblem {
  /** The source path expressed in the base tree's path identity. */
  readonly sourcePath: string;
  /** The unresolved destination expressed in the base tree's path identity. */
  readonly targetPath: string;
}

export interface MarkdownLinkCheckResult {
  readonly ok: boolean;
  readonly baseCommit: string;
  readonly head: string;
  readonly baselineBroken: readonly MarkdownLinkProblem[];
  readonly headBroken: readonly MarkdownLinkProblem[];
  readonly introduced: readonly MarkdownLinkProblem[];
}

function runGit(repoRoot: string, args: readonly string[]): Buffer {
  return execFileSync("git", [...args], {
    cwd: repoRoot,
    encoding: "buffer",
    maxBuffer: 512 * 1024 * 1024,
    windowsHide: true,
  });
}

function readTree(repoRoot: string, commit: string): TreeEntry[] {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error("commit must be a full lowercase SHA-1");
  const objectType = runGit(repoRoot, ["cat-file", "-t", commit]).toString("ascii").trim();
  if (objectType !== "commit") throw new Error("input SHA must identify a commit object");
  return listTreeFiles(repoRoot, commit);
}

function compareText(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

function isMarkdown(path: string): boolean {
  return path.endsWith(".md");
}

function isExcludedPath(path: string): boolean {
  return ARCHIVE_PREFIXES.some((prefix) => path.startsWith(prefix));
}

function movedPath(
  path: string,
  moves: readonly MarkdownLinkMove[],
  direction: "forward" | "reverse",
): string {
  const candidates = moves
    .filter((move) => {
      const from = direction === "forward" ? move.from : move.to;
      return path === from || (move.kind === "dir" && path.startsWith(`${from}/`));
    })
    .sort((a, b) => {
      const left = direction === "forward" ? a.from : a.to;
      const right = direction === "forward" ? b.from : b.to;
      return right.length - left.length || compareText(left, right);
    });
  const move = candidates[0];
  if (!move) return path;
  const from = direction === "forward" ? move.from : move.to;
  const to = direction === "forward" ? move.to : move.from;
  return path === from ? to : `${to}${path.slice(from.length)}`;
}

function inheritedExclusions(
  baseEntries: readonly TreeEntry[],
  moves: readonly MarkdownLinkMove[],
): Set<string> {
  const excluded = new Set<string>();
  for (const entry of baseEntries) {
    if (entry.type === "blob" && isMarkdown(entry.path) && isExcludedPath(entry.path))
      excluded.add(movedPath(entry.path, moves, "forward"));
  }
  return excluded;
}

function hasScheme(destination: string): boolean {
  return /^[A-Za-z][A-Za-z0-9+.-]*:/.test(destination);
}

function relativeTarget(sourcePath: string, destination: string): string | null {
  if (hasScheme(destination) || destination.startsWith("//") || destination.startsWith("/"))
    return null;
  if (destination.startsWith("#")) return null;
  const pathPart = destination.split(/[?#]/, 1)[0] ?? "";
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(pathPart);
  } catch {
    // An invalid escape cannot resolve to a tracked Git path.
    return posix.normalize(posix.join(posix.dirname(sourcePath), pathPart));
  }
  if (decodedPath.includes("\\"))
    return posix.normalize(posix.join(posix.dirname(sourcePath), decodedPath));
  return posix.normalize(
    posix.join(posix.dirname(sourcePath), decodedPath || posix.basename(sourcePath)),
  );
}

function htmlDestinations(raw: string): string[] {
  const destinations: string[] = [];
  const tags = raw.match(/<!--[\s\S]*?-->|<[A-Za-z][^>]*>/g) ?? [];
  const attr = /(?:^|\s)(?:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
  for (const tag of tags) {
    if (tag.startsWith("<!--")) continue;
    for (let match = attr.exec(tag); match; match = attr.exec(tag))
      destinations.push(decodeHTML(match[1] ?? match[2] ?? match[3] ?? ""));
    attr.lastIndex = 0;
  }
  return destinations;
}

function destinations(markdown: string): string[] {
  const values: string[] = [];
  const tokens = marked.lexer(markdown);
  marked.walkTokens(tokens, (token: Token) => {
    // A `def` token is only a declaration. A used reference is emitted as a link token.
    if ((token.type === "link" || token.type === "image") && "href" in token)
      values.push(token.href ?? "");
    if (token.type === "html") values.push(...htmlDestinations(token.raw));
  });
  return values;
}

interface ResolveBrokenInput {
  readonly sourcePath: string;
  readonly destination: string;
  readonly files: ReadonlySet<string>;
  readonly directories: ReadonlySet<string>;
}

function resolveBroken({
  sourcePath,
  destination,
  files,
  directories,
}: ResolveBrokenInput): string | null {
  const target = relativeTarget(sourcePath, destination);
  if (target === null) return null;
  if (target.startsWith("../") || target === "..") return target;
  const directoryTarget = target.replace(/\/$/, "");
  if (
    target === "." ||
    directoryTarget === "." ||
    files.has(target) ||
    directories.has(directoryTarget)
  )
    return null;
  return target;
}

function logicalKey(sourcePath: string, targetPath: string): string {
  return JSON.stringify([sourcePath, targetPath]);
}

interface CollectBrokenInput {
  readonly repoRoot: string;
  readonly entries: readonly TreeEntry[];
  readonly basePaths: ReadonlySet<string>;
  readonly excluded: ReadonlySet<string>;
  readonly moves: readonly MarkdownLinkMove[];
  readonly normalizeSource: boolean;
}

function collectBroken({
  repoRoot,
  entries,
  basePaths,
  excluded,
  moves,
  normalizeSource,
}: CollectBrokenInput): Map<string, MarkdownLinkProblem> {
  const files = new Set(
    entries
      .filter((entry) => entry.type === "blob" || entry.type === "commit")
      .map((entry) => entry.path),
  );
  const directories = new Set<string>();
  for (const path of files) {
    const parts = path.split("/");
    for (let index = 1; index < parts.length; index += 1)
      directories.add(parts.slice(0, index).join("/"));
  }
  const markdownEntries = entries.filter(
    (entry) =>
      entry.type === "blob" &&
      entry.mode !== "120000" &&
      isMarkdown(entry.path) &&
      !excluded.has(entry.path) &&
      !isExcludedPath(entry.path),
  );
  const blobs = readBlobs(repoRoot, markdownEntries);
  const broken = new Map<string, MarkdownLinkProblem>();
  for (const entry of entries) {
    if (
      entry.type !== "blob" ||
      entry.mode === "120000" ||
      !isMarkdown(entry.path) ||
      excluded.has(entry.path) ||
      isExcludedPath(entry.path)
    )
      continue;
    const bytes = blobs.get(entry.oid);
    if (!bytes) throw new Error(`Git tree blob ${entry.oid} is unavailable`);
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    for (const destination of destinations(text)) {
      const target = resolveBroken({
        sourcePath: entry.path,
        destination,
        files,
        directories,
      });
      if (target === null) continue;
      const sourceCandidate = normalizeSource
        ? movedPath(entry.path, moves, "reverse")
        : entry.path;
      const targetCandidate = normalizeSource ? movedPath(target, moves, "reverse") : target;
      const hasSourceLineage = normalizeSource && basePaths.has(sourceCandidate);
      const sourcePath = hasSourceLineage ? sourceCandidate : entry.path;
      const targetPath = hasSourceLineage ? targetCandidate : target;
      const problem = { sourcePath, targetPath };
      broken.set(logicalKey(sourcePath, targetPath), problem);
    }
  }
  return broken;
}

/** Compare broken relative Markdown link edges from raw Git trees, independent of codemod scanning. */
export function checkMarkdownLinkDiff(input: {
  readonly repoRoot: string;
  readonly baseCommit: string;
  readonly head: string;
  readonly moves: readonly MarkdownLinkMove[];
}): MarkdownLinkCheckResult {
  const baseEntries = readTree(input.repoRoot, input.baseCommit);
  const headEntries = readTree(input.repoRoot, input.head);
  const excludedBase = new Set<string>();
  const excludedHead = inheritedExclusions(baseEntries, input.moves);
  const basePaths = new Set(
    baseEntries.filter((entry) => entry.type === "blob").map((entry) => entry.path),
  );
  const baseline = collectBroken({
    repoRoot: input.repoRoot,
    entries: baseEntries,
    basePaths,
    excluded: excludedBase,
    moves: input.moves,
    normalizeSource: false,
  });
  const head = collectBroken({
    repoRoot: input.repoRoot,
    entries: headEntries,
    basePaths,
    excluded: excludedHead,
    moves: input.moves,
    normalizeSource: true,
  });
  const introduced = [...head].filter(([key]) => !baseline.has(key)).map(([, value]) => value);
  const sortProblems = (problems: readonly MarkdownLinkProblem[]) =>
    [...problems].sort(
      (a, b) => compareText(a.sourcePath, b.sourcePath) || compareText(a.targetPath, b.targetPath),
    );
  return {
    ok: introduced.length === 0,
    baseCommit: input.baseCommit,
    head: input.head,
    baselineBroken: sortProblems([...baseline.values()]),
    headBroken: sortProblems([...head.values()]),
    introduced: sortProblems(introduced),
  };
}
