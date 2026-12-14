import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  loadMemoryEntries,
  renderMemorySurface,
  selectMemoryEntries,
} from "../src/memory/index.ts";
import { writeMemory } from "../src/memory/service.ts";
import { isSecretLike } from "../src/secret.ts";
import { openHarnessDb } from "../src/state-db/index.ts";
import { rebuildHarnessDb } from "../src/state-db/projection-writer.ts";
import { removeTestTree } from "./support/temp-tree.ts";

function tempRepo(): string {
  return mkdtempSync(join(tmpdir(), "ut-tdd-memory-"));
}

const cleanupRepo = removeTestTree;

describe("shared harness memory", () => {
  it("uses the shared secret detector directly", () => {
    expect(isSecretLike(`sk-${"a".repeat(20)}`)).toBe(true);
    expect(isSecretLike("planning-and-task-breakdown")).toBe(false);
  });

  // U-MEMORY-001
  it("writes authored .ut-tdd/memory markdown and reloads it deterministically", () => {
    const repo = tempRepo();
    try {
      const entry = writeMemory({
        repoRoot: repo,
        input: {
          kind: "project",
          title: "Pack target repo",
          body: "配布 Pack は unison-ai-product/UT-TDD_AGENT-HARNESS-Pack へ publish する。",
          tags: ["distribution", "github"],
          now: "2026-07-01T00:00:00.000Z",
        },
      });

      expect(entry.memory_id).toBe("memory:project:pack-target-repo");
      expect(entry.source_path).toBe(".ut-tdd/memory/project-pack-target-repo.md");

      const loaded = loadMemoryEntries(repo);
      expect(loaded).toHaveLength(1);
      expect(loaded[0]).toMatchObject({
        memory_id: entry.memory_id,
        kind: "project",
        title: "Pack target repo",
        tags: ["distribution", "github"],
        updated_at: "2026-07-01T00:00:00.000Z",
      });
      expect(loaded[0]?.body).toContain("UT-TDD_AGENT-HARNESS-Pack");
      expect(loaded[0]?.content_hash).toMatch(/^[a-f0-9]{64}$/);
    } finally {
      cleanupRepo(repo);
    }
  });

  // AC-028 (b) 機密: U-MEMORY-002 を引く
  it("rejects secret-like memory before writing authored files", () => {
    const repo = tempRepo();
    try {
      expect(() =>
        writeMemory({
          repoRoot: repo,
          input: {
            kind: "user",
            title: "bad token",
            body: `do not store sk-${"a".repeat(20)}`,
          },
        }),
      ).toThrow(/secret-like/);
      expect(loadMemoryEntries(repo)).toEqual([]);
    } finally {
      cleanupRepo(repo);
    }
  });

  // AC-028 (b): raw log は形で判定して拒否する (progress 語は別判定)。
  describe("AC-028 (b) raw log shape is rejected", () => {
    const rawLogBodies: Array<[string, string, string]> = [
      [
        "stack-trace",
        "npm test failed\n    at runSuite (src/memory/service.ts:210:14)\n    at main (src/cli.ts:5:1)",
        "stack-trace",
      ],
      [
        "python-traceback",
        'crash report\nTraceback (most recent call last):\n  File "a.py", line 3, in <module>',
        "python-traceback",
      ],
      ["lone indented frame", "    at runSuite (src/memory/service.ts:210:14)", "stack-trace"],
      ["frame on first line", "at runSuite (src/memory/service.ts:210:14)", "stack-trace"],
      ["frame path on first line", "at src/cli.ts:5:1", "stack-trace"],
      ["ansi-escape", "\u001b[31merror\u001b[0m while running the gate", "ansi-escape"],
      ["iso-timestamp", "worker log\n2026-12-10T01:02:03Z worker started", "iso-timestamp"],
      ["hms-timestamp", "build output\n12:34:56 compile failed", "hms-timestamp"],
    ];

    it.each(rawLogBodies)("rejects %s shape and names the matched rule", (_, body, rule) => {
      const repo = tempRepo();
      try {
        let message = "";
        try {
          writeMemory({
            repoRoot: repo,
            input: { kind: "project", title: "raw log attempt", body },
          });
        } catch (error) {
          message = String(error);
        }
        expect(message).toContain(rule);
        expect(message).toMatch(/GitHub Issue|handover/);
        expect(loadMemoryEntries(repo)).toEqual([]);
      } finally {
        cleanupRepo(repo);
      }
    });

    it("accepts PR numbers, issue numbers, commit hashes and date-only text", () => {
      const repo = tempRepo();
      try {
        const entry = writeMemory({
          repoRoot: repo,
          input: {
            kind: "project",
            title: "traceable refs",
            body: [
              "PR #2492 と Issue #2475 を参照する。",
              "commit 24804db1f0a1b2c3d4e5f60718293a4b5c6d7e8f で修正済み。",
              "2026-12-10 の判断は control が記録する。",
            ].join("\n"),
            now: "2026-12-10T00:00:00.000Z",
          },
        });
        expect(entry.memory_id).toBe("memory:project:traceable-refs");
      } finally {
        cleanupRepo(repo);
      }
    });

    it("re-adding an identical existing entry still succeeds (check runs after isSameEntry)", () => {
      const repo = tempRepo();
      try {
        const input = {
          kind: "project" as const,
          title: "idempotent entry",
          body: "PR #2492 を参照する。",
          now: "2026-12-10T00:00:00.000Z",
        };
        const first = writeMemory({ repoRoot: repo, input });
        const again = writeMemory({ repoRoot: repo, input });
        expect(again.memory_id).toBe(first.memory_id);

        // 規則導入前に disk 上にあった raw log 入り entry の冪等な再 add も通す。
        const rawBody = "run output\n    at runSuite (src/memory/service.ts:210:14)";
        const onDisk = join(repo, first.source_path);
        writeFileSync(
          onDisk,
          readFileSync(onDisk, "utf8").replace("PR #2492 を参照する。", rawBody),
          "utf8",
        );
        const replayed = writeMemory({ repoRoot: repo, input: { ...input, body: rawBody } });
        expect(replayed.body).toContain("at runSuite");
      } finally {
        cleanupRepo(repo);
      }
    });
  });

  // U-MEMORY-003 / U-MEMORY-004
  it("projects memory entries into harness.db and renders a cross-runtime SessionStart surface", () => {
    const repo = tempRepo();
    try {
      mkdirSync(join(repo, "docs", "plans"), { recursive: true });
      writeFileSync(
        join(repo, "docs", "plans", "PLAN-L7-189-shared-harness-memory-cross-runtime.md"),
        [
          "---",
          "plan_id: PLAN-L7-189-shared-harness-memory-cross-runtime",
          "title: Shared memory fixture",
          "kind: impl",
          "layer: L7",
          "drive: agent",
          "status: confirmed",
          "created: 2026-07-01",
          "updated: 2026-07-01",
          "---",
          "",
          "# fixture",
          "",
        ].join("\n"),
        "utf8",
      );
      writeMemory({
        repoRoot: repo,
        input: {
          kind: "feedback",
          title: "Cross runtime review rule",
          body: "Claude と Codex の両方が SessionStart で同じ harness memory を読む。",
          tags: ["runtime", "review"],
          now: "2026-07-01T01:00:00.000Z",
        },
      });

      const db = openHarnessDb(":memory:", { repoRoot: repo });
      try {
        const result = rebuildHarnessDb({
          repoRoot: repo,
          db,
          relationGraph: { nodes: [], edges: [], verificationProfiles: [], findings: [] },
          documentExports: {
            document_export_runs: [],
            document_export_datasets: [],
            document_export_artifacts: [],
            findings: [],
            actionsTaken: [],
            ok: true,
          },
          verificationEvidence: {
            verification_profiles: [],
            verification_recommendations: [],
            mcp_server_runs: [],
            external_tool_findings: [],
            findings: [],
            ok: true,
          },
        });

        expect(result.ok).toBe(true);
        expect(result.rowCounts.memory_entries).toBe(1);

        const selected = selectMemoryEntries(db, { query: "SessionStart" });
        expect(selected).toHaveLength(1);
        expect(selected[0]).toMatchObject({
          kind: "feedback",
          title: "Cross runtime review rule",
          source_path: ".ut-tdd/memory/feedback-cross-runtime-review-rule.md",
        });

        const surface = renderMemorySurface(selected);
        expect(surface).toContain("harness.db memory");
        expect(surface).toContain("shared by Claude/Codex");
        expect(surface).toContain("Cross runtime review rule");
      } finally {
        db.close();
      }
    } finally {
      cleanupRepo(repo);
    }
  });
});
