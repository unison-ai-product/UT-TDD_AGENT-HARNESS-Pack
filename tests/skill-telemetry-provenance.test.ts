/**
 * Skill runtime logging and recommendation provenance.
 *
 * Oracle:
 *   - テキスト由来の skill 推奨は session_id を持つ。
 *   - 注入 skip (rebuild 失敗等) が session jsonl へ記録される。
 */
import { describe, expect, it } from "vitest";
import {
  recordSkillInjectionAttempt,
  type SessionLogDeps,
  SKILL_INJECTION_UNKNOWN_SESSION_ID,
} from "../src/runtime/session-log.ts";
import {
  recommendSkillsForText,
  resolveRuntimeSessionId,
  UNKNOWN_RUNTIME_SESSION_ID,
} from "../src/skill-engine/recommend.ts";
import { openHarnessDb, upsertRow } from "../src/state-db/index.ts";
import { migrate, rowCounts } from "../src/state-db/migration.ts";

describe("skill runtime logging and recommendation provenance", () => {
  it("resolveRuntimeSessionId uses UT_TDD_SESSION_ID and falls back to an explicit marker", () => {
    expect(resolveRuntimeSessionId({ UT_TDD_SESSION_ID: "sess-42" } as NodeJS.ProcessEnv)).toBe(
      "sess-42",
    );
    expect(resolveRuntimeSessionId({} as NodeJS.ProcessEnv)).toBe(UNKNOWN_RUNTIME_SESSION_ID);
    expect(UNKNOWN_RUNTIME_SESSION_ID).not.toBe("");
  });

  it("recordSkillInjectionAttempt records injection skip to the session jsonl", () => {
    const lines: { path: string; line: string }[] = [];
    const deps: SessionLogDeps = {
      repoRoot: "/repo",
      now: () => "2026-07-02T00:03:00.000Z",
      appendLine: (path, line) => lines.push({ path, line }),
      readText: () => null,
    };

    recordSkillInjectionAttempt(
      { plan_id: "", status: "skipped", reason: "rebuild-failed", required: 0, optional: 0 },
      deps,
    );
    recordSkillInjectionAttempt(
      { plan_id: "", status: "injected", required: 2, optional: 3, session_id: "sess-7" },
      deps,
    );

    expect(lines.length).toBe(2);
    const skip = JSON.parse(lines[0].line);
    expect(skip.event_type).toBe("skill_injection");
    expect(skip.plan_id).toBeNull();
    expect(skip.outcome).toBe("error");
    expect(skip.target).toContain("rebuild-failed");
    expect(skip.session_id === "" ? "empty" : "labeled").toBe("labeled");
    expect(lines[0].path.replaceAll("\\", "/")).toContain(".ut-tdd/logs/session/");

    const injected = JSON.parse(lines[1].line);
    expect(injected.session_id).toBe("sess-7");
    expect(injected.plan_id).toBeNull();
    expect(injected.outcome).toBe("ok");
    expect(injected.target).toContain("required=2 optional=3");
    expect(SKILL_INJECTION_UNKNOWN_SESSION_ID).not.toBe("");
  });

  it("normal-path skip (no-matching-skills) is recorded but not flagged as a failure", () => {
    const lines: { path: string; line: string }[] = [];
    const deps: SessionLogDeps = {
      repoRoot: "/repo",
      now: () => "2026-07-02T00:04:00.000Z",
      appendLine: (path, line) => lines.push({ path, line }),
      readText: () => null,
    };

    recordSkillInjectionAttempt(
      {
        plan_id: "",
        status: "skipped",
        reason: "no-matching-skills",
        required: 0,
        optional: 0,
      },
      deps,
    );

    const event = JSON.parse(lines[0].line);
    expect(event.event_type).toBe("skill_injection");
    expect(event.plan_id).toBeNull();
    // 正常系 skip は error event にしない。
    expect(event.outcome).toBe("ok");
    expect(event.target).toContain("no-matching-skills");
  });

  it("recommendSkillsForText preserves runtime session and text provenance", () => {
    const db = openHarnessDb(":memory:");
    try {
      migrate(db);
      const skillId = "skill:reverse-routing-review";
      upsertRow(db, {
        table: "automation_assets",
        primaryKey: "asset_id",
        row: {
          asset_id: skillId,
          asset_type: "skill",
          path: "product/parts/skills/reverse-routing-review.md",
          trigger: "reverse routing review",
          role: "reviewer",
          capability: "reverse back-fill lint quality checklist",
          skill_type: "workflow",
          applies_layers: "L3",
          applies_drive_models: "Reverse",
        },
      });
      const recs = recommendSkillsForText(db, "reverse back-fill the L3 requirements as-is", {
        recordedAt: "2026-07-02T00:05:00.000Z",
      });
      expect(recs).toHaveLength(1);
      const sessionId = resolveRuntimeSessionId();
      expect(sessionId).not.toBe("");
      expect(recs[0]).toMatchObject({
        skill_id: skillId,
        session_id: sessionId,
        reason: expect.stringContaining("source=text"),
      });
      expect(rowCounts(db).skill_recommendations).toBe(0);
    } finally {
      db.close();
    }
  });
});
