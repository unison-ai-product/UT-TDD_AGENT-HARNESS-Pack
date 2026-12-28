/**
 * Issue #963: 複数の memory を置いた実際の corpus の形で、分類・三値判定・中断からの再開を確かめる。
 * oracle は dev/docs/test-design/harness/L7-unit/L7-memory-episode-retirement-test-design.md §4。
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type MemoryArchiveCheckpointPoint,
  retireMemoryEpisodes,
} from "../src/memory/service.ts";
import { gitTextTrimmedWindowsHidden as git } from "./support/git.ts";
import {
  addMergeCommit,
  dbHasRow,
  isolatedDbPort,
  MANIFEST,
  manifestLines,
  memoryRowsJson,
  NOW,
  REPO,
  retire,
  type Seeded,
  seedEpisode,
  seedMemory,
  sha256,
  tempRepo,
} from "./support/memory-episode-fixture.ts";

const pull = (n: number) => `https://github.com/${REPO}/pull/${n}`;
const issue = (n: number) => `https://github.com/${REPO}/issues/${n}`;
const offline = () => {
  throw new Error("network unreachable");
};
const closed = () => ({ state: "closed" as const });
const conflict = { ok: false, reason: "memory_archive_recovery_conflict" };
const memoryNames = (root: string) => readdirSync(join(root, ".ut-tdd", "memory")).sort();
const project = (root: string, title: string) =>
  seedMemory(root, { kind: "project", title, lifecycle: [] });

function track(root: string, seeded: Seeded): void {
  git(root, ["add", "-f", seeded.sourcePath]);
  git(root, ["commit", "-qm", "track memory"]);
}

function archivedPath(root: string, seeded: Seeded): string {
  const name = seeded.sourcePath.split("/").at(-1) as string;
  return join(root, ".ut-tdd", "archive", "memory-episodes", "2026-10", name);
}

describe("memory episode classification (#963)", () => {
  it("CANDIDATE-U-MEMEPI-002 keeps a tracked entry durable even when its title names a merged PR", () => {
    const root = tempRepo();
    addMergeCommit(root, 10);
    const tracked = project(root, "Lesson from PR 10");
    track(root, tracked);
    for (const dryRun of [true, false]) {
      const result = retire({ repoRoot: root, nowISO: NOW, dryRun, includeInferred: true });
      expect(result).toMatchObject({ ok: true, total: 1, retirable: [], moved: [] });
      expect(result.ok && result.counts.tracked_durable).toBe(1);
    }
    expect(existsSync(tracked.absolute)).toBe(true);
  });

  it("CANDIDATE-U-MEMEPI-003 decides a merged PR offline", () => {
    const root = tempRepo();
    addMergeCommit(root, 10);
    const e = seedEpisode(root, "Episode merged", [pull(10)]);
    seedEpisode(root, "Episode other", [pull(11)]);
    const result = retire({ repoRoot: root, nowISO: NOW }, { resolveGitHubStatus: offline });
    expect(result.ok && result.retirable.map((row) => row.memory_id)).toEqual([e.memoryId]);
  });

  it("CANDIDATE-U-MEMEPI-004 keeps an episode while any bound target is open", () => {
    const root = tempRepo();
    addMergeCommit(root, 10);
    seedEpisode(root, "Episode open first", [issue(20), pull(10)]);
    seedEpisode(root, "Episode open last", [pull(10), pull(30)]);
    const result = retire(
      { repoRoot: root, nowISO: NOW },
      { resolveGitHubStatus: () => ({ state: "open" }) },
    );
    expect(result).toMatchObject({ ok: true, total: 2, retirable: [], moved: [] });
    expect(result.ok && result.counts.episode_ok_declared).toBe(2);
  });

  it("CANDIDATE-U-MEMEPI-008 never retires a durable entry that cites a closed PR", () => {
    const root = tempRepo();
    addMergeCommit(root, 10);
    seedMemory(root, {
      kind: "project",
      title: "Lesson PR 10",
      lifecycle: ["lifecycle: durable", "bound_to:", `  - ${pull(10)}`],
    });
    seedEpisode(root, "Episode", [pull(10)]);
    const result = retire({ repoRoot: root, nowISO: NOW, includeInferred: true });
    expect(result).toMatchObject({ ok: true, total: 2 });
    expect(result.ok && result.counts.untracked_durable).toBe(1);
    expect(result.ok && result.moved).toHaveLength(1);
  });

  it("CANDIDATE-U-MEMEPI-016 puts every direct entry into exactly one bucket", () => {
    const root = tempRepo();
    addMergeCommit(root, 10);
    const dir = join(root, ".ut-tdd", "memory");
    track(root, project(root, "Tracked one"));
    track(root, project(root, "Tracked PR 10"));
    seedMemory(root, { kind: "feedback", title: "Feedback PR 10", lifecycle: [] });
    seedEpisode(root, "Closed", [pull(10)]);
    seedEpisode(root, "Open", [issue(20)]);
    seedEpisode(root, "Unknown", [issue(21)]);
    project(root, "Handoff pr-10");
    writeFileSync(join(dir, "project-broken.md"), "no frontmatter\n");
    writeFileSync(join(dir, "notes.txt"), "PR 10\n");
    mkdirSync(join(dir, "nested"));
    writeFileSync(join(dir, "nested", "inner.md"), "inner\n");
    git(root, ["add", "-f", ".ut-tdd/memory/nested/inner.md"]);
    git(root, ["commit", "-qm", "track nested file"]);

    const result = retire(
      { repoRoot: root, nowISO: NOW },
      { resolveGitHubStatus: ({ url }) => ({ state: url === issue(20) ? "open" : "unknown" }) },
    );
    expect(result.ok && result.counts).toEqual({
      tracked_durable: 2,
      untracked_durable: 1,
      episode_retirable_declared: 1,
      episode_ok_declared: 1,
      episode_unknown_declared: 1,
      episode_retirable_inferred: 1,
      episode_ok_inferred: 0,
      episode_unknown_inferred: 0,
      parse_failed: 1,
      not_memory_entry: 2,
    });
    expect(result.ok && result.total).toBe(memoryNames(root).length);
    expect(result.ok && result.total).toBe(10);
  });

  it("keeps a declared episode with an invalid binding as parse_failed", () => {
    const root = tempRepo();
    seedEpisode(root, "Foreign repository", ["https://github.com/other/repo/pull/1"]);
    seedEpisode(root, "No binding", []);
    const result = retire({ repoRoot: root, nowISO: NOW }, { resolveGitHubStatus: closed });
    expect(result).toMatchObject({ ok: true, total: 2, retirable: [], moved: [] });
    expect(result.ok && result.counts.parse_failed).toBe(2);
  });

  it("infers only the contracted number wording and collects every number", () => {
    const root = tempRepo();
    const titles = ["PR962 Issue898 handoff", "pr-7 note", "Issue 8 note"];
    for (const title of titles) project(root, title);
    for (const title of ["3031 queue", "PR #12 note", "PR  13 note", "pr- 14 note", "spr 15 note"])
      project(root, title);
    const result = retire({ repoRoot: root, nowISO: NOW }, { resolveGitHubStatus: closed });
    expect(result.ok && result.counts.untracked_durable).toBe(5);
    expect(result.ok && result.retirable.map((row) => row.bound_to)).toEqual(
      expect.arrayContaining([[issue(898), pull(962)], [pull(7)], [issue(8)]]),
    );
    expect(result.ok && result.retirable).toHaveLength(3);
  });
});

describe("memory episode archive over a mixed corpus (#963)", () => {
  it("CANDIDATE-U-MEMEPI-007 dry-run lists the planned moves and writes nothing", () => {
    const root = tempRepo();
    const seeded = [seedEpisode(root, "B", [pull(11)]), seedEpisode(root, "A", [pull(12)])];
    project(root, "plain note");
    const before = memoryNames(root);
    const result = retire({ repoRoot: root, nowISO: NOW }, { resolveGitHubStatus: closed });
    expect(result).toMatchObject({ ok: true, dryRun: true, total: 3 });
    expect(result.ok && Object.values(result.counts).reduce((a, b) => a + b, 0)).toBe(3);
    expect(result.ok && result.moved.map((row) => row.memory_id)).toEqual(
      seeded.map((s) => s.memoryId).sort(),
    );
    expect(memoryNames(root)).toEqual(before);
    expect(existsSync(join(root, ".ut-tdd", "archive"))).toBe(false);
    for (const s of seeded) expect(dbHasRow(root, s.memoryId)).toBe(true);
  });

  it("CANDIDATE-U-MEMEPI-017 moves an inferred episode only when it is included explicitly", () => {
    const root = tempRepo();
    addMergeCommit(root, 949);
    const inferred = project(root, "Permanent constraint learned from PR 949");
    const note = project(root, "plain note");
    const rowBefore = memoryRowsJson(root, inferred.memoryId);
    for (const dryRun of [true, false]) {
      const result = retire({ repoRoot: root, nowISO: NOW, dryRun });
      expect(result).toMatchObject({ ok: true, moved: [] });
      expect(result.ok && result.counts.episode_retirable_inferred).toBe(1);
    }
    expect(memoryRowsJson(root, inferred.memoryId)).toBe(rowBefore);
    expect(existsSync(join(root, MANIFEST))).toBe(false);

    const bytes = readFileSync(inferred.absolute, "utf8");
    const included = retire({ repoRoot: root, nowISO: NOW, dryRun: false, includeInferred: true });
    expect(included.ok && included.moved.map((row) => row.memory_id)).toEqual([inferred.memoryId]);
    expect(readFileSync(archivedPath(root, inferred), "utf8")).toBe(bytes);
    expect(existsSync(note.absolute)).toBe(true);
    expect(dbHasRow(root, note.memoryId)).toBe(true);
  });

  it("stops before any write when one selected entry is missing from the index", () => {
    const root = tempRepo();
    const a = seedEpisode(root, "A", [pull(11)]);
    const b = seedEpisode(root, "B", [pull(11)]);
    isolatedDbPort(root).deleteEntryRow(b);
    expect(
      retire({ repoRoot: root, nowISO: NOW, dryRun: false }, { resolveGitHubStatus: closed }),
    ).toEqual(conflict);
    expect(existsSync(a.absolute)).toBe(true);
    expect(dbHasRow(root, a.memoryId)).toBe(true);
    expect(existsSync(join(root, MANIFEST))).toBe(false);
  });

  const points: Array<
    [MemoryArchiveCheckpointPoint, { lines: number; moved: boolean; row: boolean }]
  > = [
    ["beforeIntentAppend", { lines: 0, moved: false, row: true }],
    ["afterIntentAppendBeforeRename", { lines: 1, moved: false, row: true }],
    ["afterRenameBeforeDbDelete", { lines: 1, moved: true, row: true }],
    ["afterDbDeleteBeforeDoneAppend", { lines: 1, moved: true, row: false }],
  ];
  for (const [point, expected] of points) {
    it(`CANDIDATE-U-MEMEPI-014 resumes after a stop at ${point}`, () => {
      const root = tempRepo();
      const a = seedEpisode(root, "A", [pull(11)]);
      const b = seedEpisode(root, "B", [pull(11)]);
      const bytes = readFileSync(a.absolute, "utf8");
      const sentinel = new Error("stop");
      const input = { repoRoot: root, nowISO: NOW, dryRun: false };
      expect(() =>
        retire(input, {
          resolveGitHubStatus: closed,
          checkpoint: (at) => {
            if (at.point === point) throw sentinel;
          },
        }),
      ).toThrow(sentinel);
      expect(manifestLines(root)).toHaveLength(expected.lines);
      expect(existsSync(a.absolute)).toBe(!expected.moved);
      expect(existsSync(archivedPath(root, a))).toBe(expected.moved);
      expect(dbHasRow(root, a.memoryId)).toBe(expected.row);
      expect(existsSync(b.absolute)).toBe(true);

      const resumed = retire(input, { resolveGitHubStatus: closed });
      expect(resumed).toMatchObject({ ok: true });
      const events = manifestLines(root).map(
        (line) => JSON.parse(line) as { state: string; memory_id: string; sha256: string },
      );
      expect(events.map((e) => [e.state, e.memory_id])).toEqual([
        ["intent", a.memoryId],
        ["done", a.memoryId],
        ["intent", b.memoryId],
        ["done", b.memoryId],
      ]);
      expect(readFileSync(archivedPath(root, a), "utf8")).toBe(bytes);
      expect(events[0]?.sha256).toBe(sha256(bytes));
      expect([dbHasRow(root, a.memoryId), dbHasRow(root, b.memoryId)]).toEqual([false, false]);
      expect(memoryNames(root)).toEqual([]);
    });
  }

  /** inferred の退避を途中で止め、その後の `--archive` だけの実行を試せる状態にする。 */
  function stopInferred(root: string, point: MemoryArchiveCheckpointPoint): Seeded {
    const inferred = project(root, "Handoff PR 11");
    expect(() =>
      retire(
        { repoRoot: root, nowISO: NOW, dryRun: false, includeInferred: true },
        {
          resolveGitHubStatus: closed,
          checkpoint: (at) => {
            if (at.point === point) throw new Error("stop");
          },
        },
      ),
    ).toThrow("stop");
    return inferred;
  }
  const eventsOf = (root: string) =>
    manifestLines(root).map((line) => {
      const event = JSON.parse(line) as { state: string; memory_id: string };
      return [event.state, event.memory_id];
    });

  it("CANDIDATE-U-MEMEPI-017 holds a stopped inferred move until inferred is included again", () => {
    const root = tempRepo();
    const inferred = stopInferred(root, "afterIntentAppendBeforeRename");
    const declared = seedEpisode(root, "A", [pull(11)]);
    const later = seedEpisode(root, "B", [pull(11)]);
    const row = memoryRowsJson(root, inferred.memoryId);
    const bytes = readFileSync(inferred.absolute, "utf8");
    const declaredOnly = { repoRoot: root, nowISO: NOW, dryRun: false };

    const dry = retire({ ...declaredOnly, dryRun: true }, { resolveGitHubStatus: closed });
    expect(dry.ok && dry.moved.map((m) => m.memory_id)).toEqual([
      declared.memoryId,
      later.memoryId,
    ]);
    // 保留中の inferred がある状態で declared も途中で止まり、未完の intent が 2 件になる。
    expect(() =>
      retire(declaredOnly, {
        resolveGitHubStatus: closed,
        checkpoint: ({ point }) => {
          if (point === "afterRenameBeforeDbDelete") throw new Error("stop");
        },
      }),
    ).toThrow("stop");
    const resumed = retire(declaredOnly, { resolveGitHubStatus: closed });
    expect(resumed.ok && resumed.moved.map((m) => m.memory_id)).toEqual([
      declared.memoryId,
      later.memoryId,
    ]);
    expect(readFileSync(inferred.absolute, "utf8")).toBe(bytes);
    expect(memoryRowsJson(root, inferred.memoryId)).toBe(row);
    expect(existsSync(archivedPath(root, inferred))).toBe(false);
    expect(eventsOf(root)).toEqual([
      ["intent", inferred.memoryId],
      ["intent", declared.memoryId],
      ["done", declared.memoryId],
      ["intent", later.memoryId],
      ["done", later.memoryId],
    ]);

    const included = retire(
      { ...declaredOnly, includeInferred: true },
      { resolveGitHubStatus: closed },
    );
    expect(included.ok && included.moved.map((m) => m.memory_id)).toEqual([inferred.memoryId]);
    expect(readFileSync(archivedPath(root, inferred), "utf8")).toBe(bytes);
    expect(dbHasRow(root, inferred.memoryId)).toBe(false);
    expect(eventsOf(root).at(-1)).toEqual(["done", inferred.memoryId]);
  });

  for (const point of ["afterRenameBeforeDbDelete", "afterDbDeleteBeforeDoneAppend"] as const) {
    it(`CANDIDATE-U-MEMEPI-014 finishes an already renamed inferred move without the flag (${point})`, () => {
      const root = tempRepo();
      const inferred = stopInferred(root, point);
      const result = retire(
        { repoRoot: root, nowISO: NOW, dryRun: false },
        { resolveGitHubStatus: closed },
      );
      expect(result.ok && result.moved.map((m) => m.memory_id)).toEqual([inferred.memoryId]);
      expect(dbHasRow(root, inferred.memoryId)).toBe(false);
      expect(existsSync(archivedPath(root, inferred))).toBe(true);
      expect(eventsOf(root)).toEqual([
        ["intent", inferred.memoryId],
        ["done", inferred.memoryId],
      ]);
    });
  }

  it("CANDIDATE-U-MEMEPI-019 stops the whole run when a half-moved file is altered or lost", () => {
    const root = tempRepo();
    const a = seedEpisode(root, "A", [pull(11)]);
    const b = seedEpisode(root, "B", [pull(11)]);
    const input = { repoRoot: root, nowISO: NOW, dryRun: false };
    expect(() =>
      retire(input, {
        resolveGitHubStatus: closed,
        checkpoint: ({ point }) => {
          if (point === "afterRenameBeforeDbDelete") throw new Error("stop");
        },
      }),
    ).toThrow("stop");
    const destination = archivedPath(root, a);
    const good = readFileSync(destination);
    const altered = Buffer.from(good);
    altered[altered.length - 2] = (altered[altered.length - 2] ?? 0) ^ 1;
    const expectStopped = () => {
      expect(retire(input, { resolveGitHubStatus: closed })).toEqual(conflict);
      expect(manifestLines(root)).toHaveLength(1);
      expect([dbHasRow(root, a.memoryId), dbHasRow(root, b.memoryId)]).toEqual([true, true]);
      expect(existsSync(b.absolute)).toBe(true);
    };
    writeFileSync(destination, altered);
    expectStopped();
    renameSync(destination, `${destination}.hold`);
    expectStopped();
    rmSync(`${destination}.hold`);
    writeFileSync(destination, good);
    expect(retire(input, { resolveGitHubStatus: closed })).toMatchObject({ ok: true });
  });

  it("CANDIDATE-U-MEMEPI-029 fails closed without a complete db port and accepts a valid one", () => {
    const root = tempRepo();
    const e = seedEpisode(root, "A", [pull(11)]);
    seedEpisode(root, "B", [pull(11)]);
    const db = isolatedDbPort(root);
    const invalid = [
      undefined,
      {},
      { db: { deleteEntryRow: db.deleteEntryRow } },
      { db: { ...db, inspectEntry: true } },
      { db: { inspectEntry: db.inspectEntry } },
      { db: { ...db, deleteEntryRow: "x" } },
    ];
    for (const dryRun of [true, false]) {
      for (const ports of invalid) {
        const call = (nowISO: string) =>
          retireMemoryEpisodes({ repoRoot: root, nowISO, dryRun }, ports as never);
        expect(call(NOW)).toEqual({ ok: false, reason: "memory_archive_io_failed" });
        expect(() => call("invalid")).toThrow(TypeError);
      }
    }
    expect(existsSync(e.absolute)).toBe(true);
    expect(dbHasRow(root, e.memoryId)).toBe(true);
    expect(existsSync(join(root, ".ut-tdd", "archive"))).toBe(false);
    const ports = { db, resolveGitHubStatus: closed };
    for (const dryRun of [true, false]) {
      const result = retireMemoryEpisodes({ repoRoot: root, nowISO: NOW, dryRun }, ports);
      expect(result.ok && result.moved).toHaveLength(2);
    }
  });
});
