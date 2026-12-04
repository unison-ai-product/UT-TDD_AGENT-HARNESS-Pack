import {
  ASSIGNMENT_KEYS,
  type LoadResult,
  type RoadmapIo,
  roadmapSchema,
  type Violation,
} from "./schema.ts";

/** L6 §4 の並べ順: 工程の出現順 (file 全体の違反が先) → path の辞書順。load の違反は code が 1 種類だけ。 */
function sortByStageThenPath(violations: Violation[]): Violation[] {
  const stageIndex = (v: Violation) => Number(/^stages\[(\d+)\]/.exec(v.path)?.[1] ?? -1);
  return [...violations].sort(
    (a, b) => stageIndex(a) - stageIndex(b) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
  );
}

function pathOf(segments: PropertyKey[]): string {
  return segments.reduce<string>(
    (acc, part) =>
      typeof part === "number" ? `${acc}[${part}]` : acc ? `${acc}.${String(part)}` : String(part),
    "",
  );
}

function stageIdAt(raw: unknown, segments: PropertyKey[]): string | null {
  if (segments[0] !== "stages" || typeof segments[1] !== "number") return null;
  const stage = (raw as { stages?: unknown[] })?.stages?.[segments[1]];
  const id = (stage as { id?: unknown } | undefined)?.id;
  return typeof id === "string" ? id : null;
}

/** Issue の割り当てを表す key (`RM-ASSIGN-KEY`) は、一般の未知の key より先に判定する。 */
function assignmentKeyViolations(raw: unknown): Violation[] {
  const stages = (raw as { stages?: unknown })?.stages;
  if (!Array.isArray(stages)) return [];
  return stages.flatMap((stage, index) =>
    ASSIGNMENT_KEYS.filter(
      (key) => stage !== null && typeof stage === "object" && key in (stage as object),
    ).map((key) => ({
      code: "RM-ASSIGN-KEY",
      stage: stageIdAt(raw, ["stages", index]),
      path: `stages[${index}].${key}`,
      detail: `工程に Issue の割り当て key "${key}" がある (番号は parent_issue だけに置く)`,
    })),
  );
}

/** file を読み、parse と schema (型・必須・未知の key・文字列だけの条件) までを検査する。ネットを触らない。 */
export function loadRoadmap(path: string, io: RoadmapIo): LoadResult {
  let text: string;
  try {
    text = io.readText(path);
  } catch (error) {
    return { kind: "unreadable", reason: error instanceof Error ? error.message : String(error) };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return {
      kind: "violations",
      violations: [
        {
          code: "RM-SHAPE",
          stage: null,
          path: "",
          detail: `JSON として読めない: ${error instanceof Error ? error.message : String(error)}`,
        },
      ],
    };
  }
  const assignment = assignmentKeyViolations(raw);
  if (assignment.length > 0)
    return { kind: "violations", violations: sortByStageThenPath(assignment) };
  const parsed = roadmapSchema.safeParse(raw);
  if (parsed.success) return { kind: "ok", roadmap: parsed.data };
  return {
    kind: "violations",
    violations: sortByStageThenPath(
      parsed.error.issues.map((issue) => ({
        code: "RM-SHAPE",
        stage: stageIdAt(raw, issue.path),
        path: pathOf(issue.path),
        detail: issue.message,
      })),
    ),
  };
}
