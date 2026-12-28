/**
 * `.ut-tdd/memory` 直下の全 entry の分類と、紐づく PR / issue が閉じたかの三値判定
 * (memory.md §4.2、issue #963)。読むだけで、何も書かない。
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { type Dirent, lstatSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { resolveDefaultBranchRef } from "../git/default-branch.ts";
import { readRegularFileSync } from "../shared/fs.ts";
import {
  failRecovery,
  isContainedWithin,
  type MemoryEpisodeArchiveEvent,
  memorySourcePath,
} from "./episode-manifest.ts";
import {
  type MemoryEntry,
  memoryFileNameFor,
  memoryStorageRoot,
  parseMemoryFile,
} from "./index.ts";
import { parseBoundGitHubUrl } from "./parse-bound-git-hub-url.ts";

export type MemoryEpisodeState = "open" | "closed" | "unknown";
export type GitHubStatusResolver = (input: { url: string }) => { state: MemoryEpisodeState };
type LifecycleSource = "declared" | "inferred";
type ClosedEvidence = MemoryEpisodeArchiveEvent["selection_basis"]["closed_evidence"];

export type MemoryEpisodeCounts = Record<
  | "tracked_durable"
  | "untracked_durable"
  | `episode_${"retirable" | "ok" | "unknown"}_${LifecycleSource}`
  | "parse_failed"
  | "not_memory_entry",
  number
>;

export interface RetirableEpisode {
  entry: MemoryEntry;
  name: string;
  sha256: string;
  bytes: number;
  lifecycleSource: LifecycleSource;
  boundTo: string[];
  closedEvidence: ClosedEvidence;
}

export interface MemoryDirectoryClassification {
  total: number;
  counts: MemoryEpisodeCounts;
  /** `memory_id` の昇順。 */
  retirable: RetirableEpisode[];
  /** git 追跡済みの直下 entry の名前。 */
  tracked: Set<string>;
}

function git(repoRoot: string, args: readonly string[]): string {
  return execFileSync("git", ["-C", repoRoot, ...args], {
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", "ignore"],
  });
}

function listMemoryDirectory(repoRoot: string): Dirent[] {
  const root = memoryStorageRoot(repoRoot);
  const stat = lstatSync(root);
  if (!stat.isDirectory() || stat.isSymbolicLink()) failRecovery();
  if (!isContainedWithin(repoRoot, realpathSync(root))) failRecovery();
  return readdirSync(root, { withFileTypes: true });
}

/** 直下の entry だけを拾う。nested な追跡ファイルは、その親 directory を追跡済みにしない。 */
function trackedEntryNames(repoRoot: string): Set<string> {
  const prefix = memorySourcePath(repoRoot, "x").slice(0, -1);
  const names = git(repoRoot, ["ls-files", "-z", "--", prefix])
    .split("\0")
    .filter((path) => path.startsWith(prefix))
    .map((path) => path.slice(prefix.length));
  return new Set(names.filter((name) => name !== "" && !name.includes("/")));
}

/** 契約の字句 (`pr-?N` / `PR ?N` / `issue-?N` / `Issue ?N`) だけを拾う。`#N` は拾わない。 */
export function inferBoundTo(
  entry: Pick<MemoryEntry, "title" | "tags">,
  repositoryIdentity: string,
): string[] {
  const urls = new Set<string>();
  for (const text of [entry.title, ...entry.tags]) {
    for (const match of text.matchAll(/(?<![A-Za-z0-9])(pr|issue)[- ]?([1-9]\d*)(?!\d)/gi)) {
      const path = match[1]?.toLowerCase() === "pr" ? "pull" : "issues";
      urls.add(`https://github.com/${repositoryIdentity}/${path}/${match[2]}`);
    }
  }
  return [...urls].sort();
}

/** episode の束縛。`null` は durable、`"invalid"` は宣言が契約に合わないもの (退避しない)。 */
function episodeBinding(
  entry: MemoryEntry,
  text: string,
  repositoryIdentity: string,
): { lifecycleSource: LifecycleSource; boundTo: string[] } | "invalid" | null {
  const header = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? "";
  const frontmatter = parseYaml(header) as Record<string, unknown>;
  if (frontmatter.lifecycle === undefined) {
    if (entry.kind !== "project") return null;
    const boundTo = inferBoundTo(entry, repositoryIdentity);
    return boundTo.length > 0 ? { lifecycleSource: "inferred", boundTo } : null;
  }
  if (frontmatter.lifecycle === "durable") return null;
  const { lifecycle_source: source, bound_to: bound } = frontmatter;
  if (
    frontmatter.lifecycle !== "episode" ||
    (source !== "declared" && source !== "inferred") ||
    !Array.isArray(bound) ||
    bound.length === 0 ||
    !bound.every((url) => typeof url === "string" && parseBoundGitHubUrl(url, repositoryIdentity))
  ) {
    return "invalid";
  }
  return { lifecycleSource: source, boundTo: [...new Set(bound as string[])].sort() };
}

/** default branch の first-parent にある PR の merge commit。同じ番号は新しい方を採る。 */
function firstParentMerges(repoRoot: string): Map<number, string> {
  const merges = new Map<number, string>();
  const branch = resolveDefaultBranchRef(repoRoot);
  if (!branch) return merges;
  const log = git(repoRoot, ["log", "--first-parent", "--merges", "--format=%H %s", branch.ref]);
  for (const line of log.split(/\r?\n/)) {
    const match = /^([0-9a-f]{40}) Merge pull request #([1-9]\d*) /.exec(line);
    if (match?.[1] && !merges.has(Number(match[2]))) merges.set(Number(match[2]), match[1]);
  }
  return merges;
}

type UrlStatus = { state: MemoryEpisodeState; evidence: ClosedEvidence };

function createUrlJudge(
  repoRoot: string,
  repositoryIdentity: string,
  resolveGitHubStatus: GitHubStatusResolver,
): (url: string) => UrlStatus {
  let merges: Map<number, string> | null = null;
  const cache = new Map<string, UrlStatus>();
  const judge = (url: string): UrlStatus => {
    const bound = parseBoundGitHubUrl(url, repositoryIdentity);
    if (bound?.kind === "pull") {
      merges ??= firstParentMerges(repoRoot);
      const sha = merges.get(bound.number);
      if (sha) {
        const evidence = { url, via: "git_first_parent_merge" as const, commit_sha: sha };
        return { state: "closed", evidence: [evidence] };
      }
    }
    let state: unknown;
    try {
      state = resolveGitHubStatus({ url })?.state;
    } catch {
      state = "unknown";
    }
    if (state === "closed") {
      const evidence = { url, via: "github_closed" as const, observed_state: "closed" as const };
      return { state, evidence: [evidence] };
    }
    return { state: state === "open" ? "open" : "unknown", evidence: [] };
  };
  return (url) => {
    const known = cache.get(url) ?? judge(url);
    cache.set(url, known);
    return known;
  };
}

/** `.md` を 1 件読む。読めない・解析できない・ファイル名と `memory_id` が合わないものは null。 */
function readMemoryFile(
  repoRoot: string,
  name: string,
): { entry: MemoryEntry; raw: Buffer; text: string } | null {
  try {
    const file = readRegularFileSync(join(memoryStorageRoot(repoRoot), name), {
      rejectSymlink: true,
    });
    if (file.kind !== "file") return null;
    const text = file.bytes.toString("utf8");
    const entry = parseMemoryFile(repoRoot, memorySourcePath(repoRoot, name), text);
    if (memoryFileNameFor(entry.kind, entry.memory_id) !== name) return null;
    return { entry, raw: file.bytes, text };
  } catch {
    return null;
  }
}

function emptyCounts(): MemoryEpisodeCounts {
  return {
    tracked_durable: 0,
    untracked_durable: 0,
    episode_retirable_declared: 0,
    episode_ok_declared: 0,
    episode_unknown_declared: 0,
    episode_retirable_inferred: 0,
    episode_ok_inferred: 0,
    episode_unknown_inferred: 0,
    parse_failed: 0,
    not_memory_entry: 0,
  };
}

/** 直下の全 entry を、区分のどれか 1 つに必ず入れる (区分の合計 = entry 数)。 */
export function classifyMemoryDirectory(input: {
  repoRoot: string;
  repositoryIdentity: string;
  resolveGitHubStatus: GitHubStatusResolver;
}): MemoryDirectoryClassification {
  const { repoRoot, repositoryIdentity } = input;
  const entries = listMemoryDirectory(repoRoot);
  const tracked = trackedEntryNames(repoRoot);
  const judgeUrl = createUrlJudge(repoRoot, repositoryIdentity, input.resolveGitHubStatus);
  const counts = emptyCounts();
  const retirable: RetirableEpisode[] = [];

  const bucketOf = (dirent: Dirent): keyof MemoryEpisodeCounts => {
    if (tracked.has(dirent.name)) return "tracked_durable";
    if (!dirent.isFile() || !dirent.name.toLowerCase().endsWith(".md")) return "not_memory_entry";
    const file = readMemoryFile(repoRoot, dirent.name);
    if (!file) return "parse_failed";
    const binding = episodeBinding(file.entry, file.text, repositoryIdentity);
    if (binding === null) return "untracked_durable";
    if (binding === "invalid") return "parse_failed";
    const statuses = binding.boundTo.map(judgeUrl);
    if (statuses.some(({ state }) => state === "open"))
      return `episode_ok_${binding.lifecycleSource}`;
    if (statuses.some(({ state }) => state !== "closed"))
      return `episode_unknown_${binding.lifecycleSource}`;
    retirable.push({
      ...binding,
      entry: file.entry,
      name: dirent.name,
      sha256: createHash("sha256").update(file.raw).digest("hex"),
      bytes: file.raw.byteLength,
      closedEvidence: statuses.flatMap(({ evidence }) => evidence),
    });
    return `episode_retirable_${binding.lifecycleSource}`;
  };

  for (const dirent of entries) counts[bucketOf(dirent)] += 1;
  retirable.sort((a, b) => (a.entry.memory_id < b.entry.memory_id ? -1 : 1));
  return { total: entries.length, counts, retirable, tracked };
}
