/**
 * Issue #2108: session start の digest への滞留の節 (UTV4-FR-083、L6 §9-3)。
 * `CANDIDATE-U-STALL-023`。取得は `stallLoader` のフェイクに差し替え、`gh` は呼ばない
 * (post-merge backstop も注入した結果を渡す)。
 */
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  EXTERNAL_OBSERVATIONS_NOT_CHECKED,
  renderSessionStartDigest,
  type StallLoader,
  selectSessionStartDigest,
} from "../src/handover/session-start-digest.ts";
import { formatStallSection, type StallLoadResult } from "../src/handover/stall-load.ts";
import { type HarnessDb, openHarnessDb } from "../src/state-db/index.ts";
import { migrate } from "../src/state-db/migration.ts";
import { removeTestTree } from "./support/temp-tree.ts";

const opened: HarnessDb[] = [];
const roots: string[] = [];

function memoryDb(): HarnessDb {
  const value = openHarnessDb(":memory:");
  migrate(value);
  opened.push(value);
  return value;
}

/** `<root>/.ut-tdd/harness.db` の通常の DB。repo の root は `<root>`。 */
function fileDb(): { db: HarnessDb; root: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ut-stall-digest-")));
  mkdirSync(join(root, ".ut-tdd"), { recursive: true });
  const db = openHarnessDb(join(root, ".ut-tdd", "harness.db"), { repoRoot: root });
  migrate(db);
  opened.push(db);
  roots.push(root);
  return { db, root };
}

afterEach(() => {
  for (const database of opened.splice(0)) database.close();
  for (const root of roots.splice(0)) removeTestTree(root);
});

const STALLED: StallLoadResult = {
  items: [
    {
      kind: "review-unanswered",
      subject: { type: "pr", number: 301 },
      lane: "codex",
      startedAt: "2026-11-30T10:59:00.000Z",
      elapsedMin: 61,
      thresholdMin: 60,
      status: "stalled",
    },
  ],
  fetchedAt: "2026-11-30T12:00:00.000Z",
  stale: false,
};

const BACKSTOP = { ok: true, detections: [], pagesScanned: 1 };

function recordingLoader(result: StallLoadResult = STALLED) {
  const calls: Array<{ repoRoot: string; nowMs: number }> = [];
  const loader: StallLoader = (repoRoot, nowMs) => {
    calls.push({ repoRoot, nowMs });
    return result;
  };
  return { loader, calls };
}

describe("Issue #2108: stall section of the session-start digest (FR-083)", () => {
  it("CANDIDATE-U-STALL-023: a normal DB loads the stalls exactly once from its repo root", () => {
    const { db, root } = fileDb();
    const { loader, calls } = recordingLoader();
    const digest = selectSessionStartDigest(db, [], {
      postMergeBackstop: BACKSTOP,
      stallLoader: loader,
    });
    expect(calls).toHaveLength(1);
    expect(realpathSync(calls[0]?.repoRoot ?? "")).toBe(root);
    expect(Number.isFinite(calls[0]?.nowMs)).toBe(true);
    expect(digest.stalls).toEqual(STALLED);
  });

  it("CANDIDATE-U-STALL-023: not_checked, an injected result and an in-memory DB never load", () => {
    const notChecked = recordingLoader();
    const checked = selectSessionStartDigest(fileDb().db, [], {
      externalObservationsStatus: "not_checked",
      stallLoader: notChecked.loader,
    });
    expect(notChecked.calls).toHaveLength(0);
    expect(checked.stalls).toBeUndefined();

    const injected = recordingLoader();
    const wins = selectSessionStartDigest(fileDb().db, [], {
      postMergeBackstop: BACKSTOP,
      stalls: { unavailable: true },
      stallLoader: injected.loader,
    });
    expect(injected.calls).toHaveLength(0);
    expect(wins.stalls).toEqual({ unavailable: true });

    const memory = recordingLoader();
    const inMemory = selectSessionStartDigest(memoryDb(), [], {
      postMergeBackstop: BACKSTOP,
      stallLoader: memory.loader,
    });
    expect(memory.calls).toHaveLength(0);
    expect(inMemory.stalls).toBeUndefined();
    expect(renderSessionStartDigest(inMemory)).not.toContain("stalls:");
  });

  it("CANDIDATE-U-STALL-023: the stall lines follow the post-merge backstop line", () => {
    const digest = selectSessionStartDigest(memoryDb(), [], {
      postMergeBackstop: BACKSTOP,
      stalls: STALLED,
    });
    const lines = renderSessionStartDigest(digest).split("\n");
    const backstop = lines.findIndex((line) => line.startsWith("  post-merge backstop:"));
    expect(backstop).toBeGreaterThan(0);
    const expected = formatStallSection(STALLED).map((line) => `  ${line}`);
    expect(lines.slice(backstop + 1, backstop + 1 + expected.length)).toEqual(expected);
    expect(expected[0]).toContain("review-unanswered PR #301 lane=codex 61m");
    // 節の中身は formatStallSection の出力そのもの (digest に検出の規則を持たせない)。
    expect(lines.filter((line) => line.includes("review-unanswered"))).toEqual(expected);
  });

  it("CANDIDATE-U-STALL-023: unavailable and stale results are rendered by the same function", () => {
    const results: StallLoadResult[] = [
      { unavailable: true },
      { ...STALLED, stale: true, fetchedAt: "2026-11-30T11:40:00.000Z" },
    ];
    for (const stalls of results) {
      const digest = selectSessionStartDigest(memoryDb(), [], {
        postMergeBackstop: BACKSTOP,
        stalls,
      });
      const text = renderSessionStartDigest(digest);
      for (const line of formatStallSection(stalls)) expect(text).toContain(`  ${line}\n`);
    }
  });

  it("CANDIDATE-U-STALL-023: not_checked marks the stalls as unobserved and shows no stall line", () => {
    expect(EXTERNAL_OBSERVATIONS_NOT_CHECKED).toContain("  stalls: not checked");
    const digest = selectSessionStartDigest(memoryDb(), [], {
      externalObservationsStatus: "not_checked",
    });
    const text = renderSessionStartDigest(digest);
    expect(text).toContain("  stalls: not checked\n");
    expect(text).not.toContain("stalls: none");
    expect(text).not.toContain("stalls: unavailable");
  });
});
