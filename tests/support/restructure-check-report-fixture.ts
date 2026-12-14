import { createHash } from "node:crypto";
import type { Files, GitRepo, Move, Scenario } from "./restructure-tree-hash-fixture.ts";

export const CHECK_REPORT_RESOLUTION_PATH =
  "docs/governance/candidates/v4-roadmap/migration/issue2238-move-resolutions-fixture.json";

export type CheckReportFixture = Pick<
  Scenario,
  "repo" | "base" | "codemodCommit" | "moveTable" | "moves"
> & {
  effectiveTree?: string;
};

export interface NoOpSource {
  file: string;
  offset: number;
  text: string;
  class?: "prose_bare" | "suffix_stable";
  headFile?: string;
  headOffset?: number;
}

export interface CheckReportResolution {
  status: "selected" | "empty";
  path: string;
  sha256: string;
}

const CATEGORIES = [
  "path",
  "relative",
  "excluded_pinned",
  "excluded_foreign_repo",
  "segment_split",
  "ambiguous",
  "tail_distinctive",
  "tail_generic",
  "blocked_link",
  "blocked_binary",
] as const;

const CLASSES = ["join_anchored", "literal_anchored", "suffix_stable", "prose_bare"] as const;
const _EMPTY_SHA256 = createHash("sha256").digest("hex");
const M1_PATHS = ["AGENTS.md", "CLAUDE.md", ".claude/CLAUDE.md", "docs/governance/README.md"];

export function sha256(bytes: string | Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function canonicalReportJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function filesAt(repo: GitRepo, treeish: string): Files {
  return Object.fromEntries(
    Object.entries(repo.ls(treeish)).map(([path, entry]) => [
      path,
      {
        mode: entry.mode as "100644" | "100755" | "120000" | "160000",
        content: repo.catBlob(entry.sha),
      },
    ]),
  );
}

function moveFile(path: string, moves: readonly Move[]): string {
  const move = moves
    .filter(
      (entry) => path === entry.from || (entry.kind === "dir" && path.startsWith(`${entry.from}/`)),
    )
    .sort((left, right) => Buffer.byteLength(right.from) - Buffer.byteLength(left.from))[0];
  if (!move) return path;
  return move.kind === "file" ? move.to : `${move.to}${path.slice(move.from.length)}`;
}

export function installResolutionTable(
  fixture: CheckReportFixture,
  resolutions: readonly Record<string, unknown>[] = [],
  parent = fixture.base,
): { path: string; sha256: string } {
  const content = canonicalReportJson({
    schema_version: 1,
    move_table_sha256: fixture.moveTable.sha256,
    supersedes: null,
    resolutions,
  });
  const codemodFiles = filesAt(fixture.repo, fixture.codemodCommit);
  codemodFiles[CHECK_REPORT_RESOLUTION_PATH] = { content };
  fixture.codemodCommit = fixture.repo.commit(
    fixture.repo.tree(codemodFiles),
    [parent],
    "fixture with selected report resolution",
  );
  return { path: CHECK_REPORT_RESOLUTION_PATH, sha256: sha256(content) };
}

function buildOccurrence(
  fixture: CheckReportFixture,
  head: string,
  source: NoOpSource,
): Record<string, unknown> {
  const sourceTree = fixture.effectiveTree ?? fixture.base;
  const sourceEntry = fixture.repo.ls(sourceTree)[source.file];
  if (!sourceEntry) throw new Error(`report fixture source is absent: ${source.file}`);
  const sourceBytes = fixture.repo.catBlob(sourceEntry.sha);
  const textBytes = Buffer.from(source.text, "utf8");
  if (!sourceBytes.subarray(source.offset, source.offset + textBytes.length).equals(textBytes)) {
    throw new Error(`report fixture source span mismatch: ${source.file}@${source.offset}`);
  }
  const headFile = source.headFile ?? moveFile(source.file, fixture.moves);
  const headEntry = fixture.repo.ls(head)[headFile];
  if (!headEntry) throw new Error(`report fixture HEAD file is absent: ${headFile}`);
  const headBytes = fixture.repo.catBlob(headEntry.sha);
  const headOffset = source.headOffset ?? source.offset;
  if (!headBytes.subarray(headOffset, headOffset + textBytes.length).equals(textBytes)) {
    throw new Error(`report fixture HEAD span mismatch: ${headFile}@${headOffset}`);
  }
  return {
    file: source.file,
    blob: sourceEntry.sha,
    offset: source.offset,
    end: source.offset + textBytes.length,
    text: source.text,
    head_file: headFile,
    head_blob: headEntry.sha,
    head_offset: headOffset,
    head_end: headOffset + textBytes.length,
    class: source.class ?? "prose_bare",
  };
}

function noOpDigest(occurrences: readonly Record<string, unknown>[]): string {
  const rows = [...occurrences]
    .sort(
      (left, right) =>
        Buffer.compare(Buffer.from(String(left.file)), Buffer.from(String(right.file))) ||
        Number(left.offset) - Number(right.offset) ||
        Buffer.compare(Buffer.from(String(left.head_file)), Buffer.from(String(right.head_file))) ||
        Number(left.head_offset) - Number(right.head_offset),
    )
    .map((entry) =>
      [
        entry.file,
        entry.blob,
        entry.offset,
        entry.end,
        entry.text,
        entry.head_file,
        entry.head_blob,
        entry.head_offset,
        entry.head_end,
      ].join("\t"),
    );
  return sha256(rows.length === 0 ? Buffer.alloc(0) : `${rows.join("\n")}\n`);
}

export function rehashContractClass(report: Record<string, unknown>, className: string): void {
  const groups = report.contract_classes as Record<string, Record<string, unknown>>;
  const group = groups[className];
  if (!group) throw new Error(`contract class is absent: ${className}`);
  const occurrences = group.occurrences as Record<string, unknown>[];
  group.count = occurrences.length;
  group.digest =
    className === "prose_bare" || className === "suffix_stable"
      ? noOpDigest(occurrences)
      : sourceDigest(occurrences);
}

function sourceDigest(occurrences: readonly Record<string, unknown>[]): string {
  const rows = [...occurrences]
    .sort(
      (left, right) =>
        Buffer.compare(Buffer.from(String(left.file)), Buffer.from(String(right.file))) ||
        Number(left.offset) - Number(right.offset),
    )
    .map((entry) => [entry.file, entry.blob, entry.offset, entry.end, entry.text].join("\t"));
  return sha256(rows.length === 0 ? Buffer.alloc(0) : `${rows.join("\n")}\n`);
}

export function buildSuccessfulReport(
  fixture: CheckReportFixture,
  head: string,
  resolution: CheckReportResolution,
  noOps: readonly NoOpSource[] = [],
  options: { includeEffectiveTree?: boolean; rewrittenFileCount?: number } = {},
): Record<string, unknown> {
  const occurrences = noOps.map((source) => buildOccurrence(fixture, head, source));
  const byClass = Object.fromEntries(
    CLASSES.map((name) => {
      const group = occurrences.filter((entry) =>
        name === "prose_bare" || name === "suffix_stable" ? entry.class === name : false,
      );
      const value: Record<string, unknown> = {
        count: group.length,
        digest:
          name === "prose_bare" || name === "suffix_stable"
            ? noOpDigest(group)
            : sourceDigest(group),
        occurrences: group,
      };
      if (name === "join_anchored") Object.assign(value, { rewritten_count: 0, pending_count: 0 });
      if (name === "literal_anchored") Object.assign(value, { rewritten_count: 0 });
      if (name === "suffix_stable") {
        Object.assign(value, {
          upper_bound: group.length,
          kept: group.length,
          excluded_counts: {
            out_of_scope_context: 0,
            e1: 0,
            e3: 0,
            e5: 0,
            basename_changed: 0,
          },
        });
      }
      return [name, value];
    }),
  );
  const hits = occurrences.map((entry) => ({
    file: entry.file,
    blob: entry.blob,
    offset: entry.offset,
    end: entry.end,
    replacement: "",
    kind: "ambiguous",
    from: fixture.moves[0]?.from ?? "",
    text: entry.text,
  }));
  const counts = Object.fromEntries(CATEGORIES.map((name) => [name, 0])) as Record<string, number>;
  counts.ambiguous = hits.length;
  const mPaths = [...M1_PATHS].sort((left, right) =>
    Buffer.compare(Buffer.from(left), Buffer.from(right)),
  );
  const machineReadDigest = sha256(
    mPaths.length === 0 ? Buffer.alloc(0) : `${mPaths.join("\n")}\n`,
  );
  const report: Record<string, unknown> = {
    report_kind: "restructure-codemod",
    base_commit: fixture.base,
    move_table_path: fixture.moveTable.path,
    move_table_sha256: fixture.moveTable.sha256,
    codemod_commit: fixture.codemodCommit,
    resolution_table: resolution,
    counts,
    hits,
    stop_reasons: [],
    stopped: [],
    tail_generic: [],
    excluded: [],
    unclassified_count: 0,
    unclassified: [],
    contract_classes: byClass,
    machine_read_md: { paths: mPaths, sha256: machineReadDigest },
    path_demoted: {},
    moved_file_count: Object.keys(fixture.repo.ls(fixture.effectiveTree ?? fixture.base)).filter(
      (path) => moveFile(path, fixture.moves) !== path,
    ).length,
    rewritten_file_count: options.rewrittenFileCount ?? 0,
    tree_oid: fixture.repo.git(["rev-parse", `${head}^{tree}`]),
  };
  if (options.includeEffectiveTree && fixture.effectiveTree) {
    report.effective_tree = fixture.effectiveTree;
  }
  return report;
}

export function emptyResolution(): CheckReportResolution {
  return { status: "empty", path: "", sha256: "" };
}

export function selectedResolution(fixture: CheckReportFixture): CheckReportResolution {
  const entry = fixture.repo.ls(fixture.codemodCommit)[CHECK_REPORT_RESOLUTION_PATH];
  if (!entry) throw new Error("selected resolution fixture is absent from codemod commit");
  return {
    status: "selected",
    path: CHECK_REPORT_RESOLUTION_PATH,
    sha256: sha256(fixture.repo.catBlob(entry.sha)),
  };
}
