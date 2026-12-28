/** Issue #963: `ut-tdd memory retire` の入口と、CLI が注入する production の DB adapter。 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Command } from "commander";
import { describe, expect, it, vi } from "vitest";
import { createGitHubStatusResolver } from "../src/cli/memory-github-status.ts";
import { registerMemoryRetireCommand, runMemoryRetire } from "../src/cli/memory-retire.ts";
import { readMemory } from "../src/memory/service.ts";
import { openHarnessDb } from "../src/state-db/index.ts";
import { createMemoryArchiveDbPort } from "../src/state-db/memory-archive-db.ts";
import {
  addMergeCommit,
  dbHasRow,
  MANIFEST,
  NOW,
  REPO,
  seedEpisode,
  seedMemory,
  tempRepo,
} from "./support/memory-episode-fixture.ts";
import { removeTestTree } from "./support/temp-tree.ts";

const pull = `https://github.com/${REPO}/pull/11`;
const closed = () => ({ state: "closed" as const });
const run = (cwd: string, archive: boolean, deps = {}) =>
  runMemoryRetire(
    { cwd, nowISO: NOW, archive, includeInferred: false },
    { resolveGitHubStatus: closed, ...deps },
  );

describe("ut-tdd memory retire (#963)", () => {
  it("CANDIDATE-U-MEMEPI-028 refuses a DB of another root before building the adapter", () => {
    const root = tempRepo();
    const other = tempRepo();
    const e = seedEpisode(root, "A", [pull]);
    const dbBytes = [root, other].map((r) => readFileSync(join(r, ".ut-tdd", "harness.db")));
    const createDbPort = vi.fn(createMemoryArchiveDbPort);
    expect(run(root, true, { dbProjectRoot: () => other, createDbPort })).toEqual({
      ok: false,
      reason: "memory_archive_io_failed",
    });
    expect(createDbPort).not.toHaveBeenCalled();
    expect(existsSync(e.absolute)).toBe(true);
    expect(existsSync(join(root, MANIFEST))).toBe(false);
    expect([root, other].map((r) => readFileSync(join(r, ".ut-tdd", "harness.db")))).toEqual(
      dbBytes,
    );

    expect(run(root, true, { createDbPort })).toMatchObject({ ok: true });
    expect(createDbPort).toHaveBeenCalledTimes(1);
    expect(existsSync(e.absolute)).toBe(false);
  });

  it("CANDIDATE-U-MEMEPI-015 leaves the index fresh and the other entries readable", () => {
    const root = tempRepo();
    const e = seedEpisode(root, "A", [pull]);
    const kept = seedMemory(root, { kind: "feedback", title: "Kept lesson", lifecycle: [] });
    expect(run(root, true)).toMatchObject({ ok: true });
    expect(dbHasRow(root, e.memoryId)).toBe(false);
    const db = openHarnessDb(join(root, ".ut-tdd", "harness.db"), { repoRoot: root });
    try {
      const result = readMemory({ repoRoot: root, db });
      expect(result.freshness).toBe("fresh");
      expect(result.entries.map((entry) => entry.memory_id)).toEqual([kept.memoryId]);
    } finally {
      db.close();
      removeTestTree(root);
    }
  });

  it("reports each index state through the production adapter", () => {
    const root = tempRepo();
    const e = seedEpisode(root, "A", [pull]);
    const port = createMemoryArchiveDbPort(root);
    const query = { memoryId: e.memoryId, sourcePath: e.sourcePath, contentHash: "other" };
    expect(port.inspectEntry(query)).toEqual({ status: "row_mismatch" });
    expect(port.inspectEntry({ ...query, memoryId: "absent" })).toEqual({ status: "row_absent" });
    expect(port.deleteEntryRow({ ...query, sourcePath: "other" })).toEqual({ deleted: 0 });
    expect(port.deleteEntryRow(query)).toEqual({ deleted: 1 });
    const empty = join(root, "empty");
    mkdirSync(empty);
    expect(createMemoryArchiveDbPort(empty).inspectEntry(query)).toEqual({
      status: "schema_unready",
    });
    expect(existsSync(join(empty, ".ut-tdd"))).toBe(false);
  });

  it("is a dry-run unless --archive is given", async () => {
    const root = tempRepo();
    addMergeCommit(root, 10); // merge commit で閉じたと判定できるので GitHub を引かない。
    const e = seedEpisode(root, "A", [`https://github.com/${REPO}/pull/10`]);
    const out = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
    try {
      const memory = new Command("memory");
      registerMemoryRetireCommand(memory);
      await memory.parseAsync(["retire", "--json"], { from: "user" });
      const report = JSON.parse(String(out.mock.calls.at(-1)?.[0]));
      expect(report).toMatchObject({ ok: true, dryRun: true, total: 1 });
      expect(report.moved).toHaveLength(1);
    } finally {
      cwd.mockRestore();
      out.mockRestore();
    }
    expect(existsSync(e.absolute)).toBe(true);
  });

  it("asks GitHub once for all numbers and treats a failed query as unknown", () => {
    const list = vi.fn(() => "11 closed\n20 open\n");
    const resolve = createGitHubStatusResolver(REPO, list);
    const state = (path: string) => resolve({ url: `https://github.com/${REPO}/${path}` }).state;
    expect([state("pull/11"), state("issues/20"), state("issues/99")]).toEqual([
      "closed",
      "open",
      "unknown",
    ]);
    expect(list).toHaveBeenCalledTimes(1);
    const failing = createGitHubStatusResolver(REPO, () => {
      throw new Error("offline");
    });
    expect(failing({ url: pull })).toEqual({ state: "unknown" });
  });
});
