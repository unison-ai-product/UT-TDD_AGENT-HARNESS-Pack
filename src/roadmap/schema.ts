/**
 * ロードマップの正本の schema (UTV4-FR-081、L6 roadmap-canonical.md §3)。
 * zod の定義 1 つが正本で、型はここから導く (ADR-001)。全ての object は strict。
 */
import { z } from "zod";

export const ROADMAP_SCHEMA_VERSION = "ut-tdd.roadmap/v1";
export const ROADMAP_RELATIVE_PATH = "docs/governance/roadmap.json";
export const ASSIGNMENT_KEYS = ["issues", "children", "members", "assigned"] as const;

const oracleCondition = z.object({ kind: z.literal("oracle"), id: z.string().min(1) }).strict();
const commandCondition = z
  .object({
    kind: z.literal("command"),
    argv: z
      .array(
        z
          .string()
          .min(1)
          .refine((value) => !/[\r\n]/.test(value), "no newline"),
      )
      .min(1),
  })
  .strict();
const condition = z.discriminatedUnion("kind", [oracleCondition, commandCondition]);

const stage = z
  .object({
    id: z.string().regex(/^S[0-9]{2,3}$/),
    title: z.string().min(1),
    parent_issue: z.number().int().positive(),
    lane: z.enum(["control", "claude", "codex"]),
    depends_on: z.array(z.string()),
    /** 着手条件の先行工程 (L6 §3.4)。省略時は depends_on を継承する。[] は先行工程なし。 */
    start_after: z.array(z.string()).optional(),
    entry: z.array(condition),
    exit: z.array(condition),
  })
  .strict();

export const roadmapSchema = z
  .object({ schema_version: z.literal(ROADMAP_SCHEMA_VERSION), stages: z.array(stage).min(1) })
  .strict();

export type Condition = z.infer<typeof condition>;
export type Stage = z.infer<typeof stage>;
export type Roadmap = z.infer<typeof roadmapSchema>;

export type Violation = { code: string; stage: string | null; path: string; detail: string };
export type RoadmapIo = { readText: (path: string) => string };
export type Catalog = {
  oracleIds: Set<string>;
  cliCommands: Set<string>;
  fileExists: (path: string) => boolean;
  npmScripts: Set<string>;
};
export type LoadResult =
  | { kind: "ok"; roadmap: Roadmap }
  | { kind: "violations"; violations: Violation[] }
  | { kind: "unreadable"; reason: string };

/** 違反コードの表の順 (L6 §4)。並べ順の第 2 キー。 */
export const VIOLATION_CODE_ORDER = [
  "RM-SHAPE",
  "RM-COND-COMMAND-INVALID",
  "RM-ID-DUP",
  "RM-DEP-UNKNOWN",
  "RM-CYCLE",
  "RM-EXIT-EMPTY",
  "RM-COND-UNKNOWN-ORACLE",
  "RM-PARENT-DUP",
  "RM-PARENT-MISSING",
  "RM-ASSIGN-KEY",
  "RM-ASSIGN-EMBEDDED",
] as const;
