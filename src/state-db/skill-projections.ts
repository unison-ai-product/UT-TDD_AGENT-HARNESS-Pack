import type { HarnessDb } from "./index.ts";

// Only direct runtime invocations contribute to skill evaluations.
export const RUNTIME_SKILL_SOURCE_PREFIX = "runtime-hook:";

export interface SkillProjectionEvent {
  table: string;
  id: string;
  row: Record<string, unknown>;
}

export interface SkillProjectionDeps {
  nowIso: () => string;
  stableId: (prefix: string, value: string) => string;
  recordProjectionEvent: (db: HarnessDb, event: SkillProjectionEvent) => void;
}

export function projectSkillEvaluations(input: {
  db: HarnessDb;
  opts?: { asOf?: string };
  deps: Pick<SkillProjectionDeps, "nowIso" | "recordProjectionEvent">;
}): void {
  const { db, opts, deps } = input;
  const evaluatedAt = opts?.asOf ?? deps.nowIso();
  const cutoff = new Date(new Date(evaluatedAt).getTime() - 30 * 24 * 60 * 60 * 1000).toISOString();

  const adoptionRows = db
    .prepare(
      `SELECT i.skill_id,
              MAX(i.fired_at) AS last_fired_at
       FROM skill_invocations i
       WHERE i.accepted = 1
         AND i.source LIKE ?
         AND i.skill_id <> ''
       GROUP BY i.skill_id`,
    )
    .all(`${RUNTIME_SKILL_SOURCE_PREFIX}%`);

  if (adoptionRows.length === 0) return;

  for (const row of adoptionRows) {
    const skillId = String(row.skill_id ?? "");

    const recentRow = db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM skill_invocations
         WHERE skill_id = ? AND source LIKE ? AND fired_at >= ?`,
      )
      .get(skillId, `${RUNTIME_SKILL_SOURCE_PREFIX}%`, cutoff) as { cnt: number } | undefined;

    const unusedFlag = Number(recentRow?.cnt ?? 0) === 0 ? 1 : 0;

    deps.recordProjectionEvent(db, {
      table: "skill_evaluations",
      id: skillId,
      row: {
        skill_id: skillId,
        unused_flag: unusedFlag,
        evaluated_at: evaluatedAt,
      },
    });
  }
}
