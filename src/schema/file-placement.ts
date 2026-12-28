import { z } from "zod";

/**
 * 移動表 (move table) の zod schema と loader。
 * 正本の仕様: dev/docs/design/harness/L4-basic-design/repository-placement.md §4.1 (2026-12-07 凍結、`schema_version: 1`)。
 * 本 module は依存の末端 (schema 層) で、git にも file system にも触れない。
 * git を要する規則 (規則 1 の main の祖先、規則 3 の追跡確認、規則 4 の既存 tree との比較) は
 * codemod が `base_commit` に対して別途検証する。ここでは表自身だけで判定できる規則を持つ。
 */

export const FILE_PLACEMENT_SCHEMA_VERSION = 1 as const;
export const MOVE_KINDS = ["file", "dir"] as const;
export const PROTECTED_ROOTS = [".git", ".ut-tdd", ".claude", ".codex", ".github"] as const;

/** 正規形 (§4.1): 要素ごとの単純な小文字化。大文字小文字を区別しない checkout での同一判定に使う。 */
export function canonicalPath(path: string): string {
  return path.toLowerCase();
}

function isCanonicalPath(path: string): boolean {
  if (path === "" || path.startsWith("/") || path.endsWith("/")) return false;
  return path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

function isSameOrWithin(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}/`);
}

function ancestorsAndSelf(path: string): string[] {
  const parts = path.split("/");
  return parts.map((_, i) => parts.slice(0, i + 1).join("/"));
}

/** 規則 2: POSIX 区切りの repo 相対 path。 */
export const MovePathSchema = z.string().refine(isCanonicalPath, {
  message:
    "rule-2: path must be a repo-relative POSIX path without leading/trailing '/', '.', '..' or empty parts",
});

export const MoveSchema = z
  .object({
    from: MovePathSchema,
    to: MovePathSchema,
    kind: z.enum(MOVE_KINDS),
  })
  .strict();

/** 規則 1 の形の部分: 40 桁の小文字 16 進。main の祖先であることは git 側で確かめる。 */
export const BaseCommitSchema = z.string().regex(/^[0-9a-f]{40}$/, {
  message: "rule-1: base_commit must be 40 lowercase hex digits",
});

const MoveTableObjectSchema = z
  .object({
    schema_version: z.literal(FILE_PLACEMENT_SCHEMA_VERSION),
    base_commit: BaseCommitSchema,
    moves: z.array(MoveSchema),
  })
  .strict();

function compareBytes(a: string, b: string): number {
  const x = Buffer.from(a, "utf8");
  const y = Buffer.from(b, "utf8");
  return Buffer.compare(x, y);
}

/** 表自身で判定できる規則 4 (新しく作る共有の祖先同士)・5・6・7。 */
export const MoveTableSchema = MoveTableObjectSchema.superRefine((table, ctx) => {
  const { moves } = table;
  const fail = (rule: string, message: string, index?: number): void => {
    ctx.addIssue({
      code: "custom",
      message: `${rule}: ${message}`,
      path: index === undefined ? ["moves"] : ["moves", index],
    });
  };

  if (moves.length === 0) fail("rule-6", "moves must not be empty");
  for (let i = 1; i < moves.length; i++) {
    const prev = moves[i - 1];
    const cur = moves[i];
    if (prev === undefined || cur === undefined) continue;
    const order = compareBytes(prev.from, cur.from);
    if (order === 0) fail("rule-6", `duplicate from: ${cur.from}`, i);
    else if (order > 0) fail("rule-6", `moves must be sorted by from (byte order): ${cur.from}`, i);
  }

  moves.forEach((move, i) => {
    for (const side of ["from", "to"] as const) {
      const canon = canonicalPath(move[side]);
      if (PROTECTED_ROOTS.some((root) => isSameOrWithin(canon, root))) {
        fail("rule-7", `${side} touches a protected area: ${move[side]}`, i);
      }
    }
  });

  // 規則 4 (表内): 全 move の to とその祖先で、正規形が同じなら byte 列も同じ。
  const seenByCanon = new Map<string, string>();
  moves.forEach((move, i) => {
    for (const ancestor of ancestorsAndSelf(move.to)) {
      const canon = canonicalPath(ancestor);
      const prior = seenByCanon.get(canon);
      if (prior === undefined) seenByCanon.set(canon, ancestor);
      else if (prior !== ancestor) {
        fail("rule-4", `to ancestors collide case-insensitively: ${prior} vs ${ancestor}`, i);
      }
    }
  });

  // 規則 5: 別の move の from/to と、正規形で同じか祖先・子孫であってはならない。
  for (let i = 0; i < moves.length; i++) {
    for (let j = i + 1; j < moves.length; j++) {
      const a = moves[i];
      const b = moves[j];
      if (a === undefined || b === undefined) continue;
      const overlap = [a.from, a.to].some((x) =>
        [b.from, b.to].some((y) => {
          const cx = canonicalPath(x);
          const cy = canonicalPath(y);
          return isSameOrWithin(cx, cy) || isSameOrWithin(cy, cx);
        }),
      );
      if (overlap) fail("rule-5", `moves overlap: ${a.from} -> ${a.to} / ${b.from} -> ${b.to}`, j);
    }
  }
});

export type Move = z.infer<typeof MoveSchema>;
export type MoveTable = z.infer<typeof MoveTableSchema>;

export type ParseMoveTableResult =
  | { ok: true; table: MoveTable; canonical: string }
  | { ok: false; errors: string[] };

/** 直列化 (§4.1): `JSON.stringify(table, null, 2) + "\n"`。key は schema_version, base_commit, moves / from, to, kind の順。 */
export function serializeMoveTable(table: MoveTable): string {
  const ordered = {
    schema_version: table.schema_version,
    base_commit: table.base_commit,
    moves: table.moves.map((m) => ({ from: m.from, to: m.to, kind: m.kind })),
  };
  return `${JSON.stringify(ordered, null, 2)}\n`;
}

/** 表の file のバイト列 (UTF-8 文字列) を検証する。何も動かさず、外れた規則を errors に返す。 */
export function parseMoveTable(text: string): ParseMoveTableResult {
  if (text.charCodeAt(0) === 0xfeff)
    return { ok: false, errors: ["serialization: BOM is not allowed"] };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return {
      ok: false,
      errors: [`json: ${error instanceof Error ? error.message : String(error)}`],
    };
  }
  // schema_version は先に見て、1 以外の表は他の規則を評価せず拒否する (§4.1 形式の変更)。
  const version =
    typeof raw === "object" && raw !== null
      ? (raw as Record<string, unknown>).schema_version
      : undefined;
  if (version !== FILE_PLACEMENT_SCHEMA_VERSION) {
    return {
      ok: false,
      errors: [`schema_version: only ${FILE_PLACEMENT_SCHEMA_VERSION} is accepted`],
    };
  }
  const parsed = MoveTableSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.map(
        (issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`,
      ),
    };
  }
  const canonical = serializeMoveTable(parsed.data);
  if (canonical !== text) {
    return {
      ok: false,
      errors: [
        "serialization: bytes differ from the canonical form (key order, indent, LF, trailing newline)",
      ],
    };
  }
  return { ok: true, table: parsed.data, canonical };
}

/**
 * 段階 3 の目標構造の行と経過措置の行 (Issue #2412)。
 * 正本の仕様: dev/docs/design/harness/L6-function-design/target-placement-registry.md §2〜§4。
 * JSON の移動表はこの行から生成する交換形式で、行が JSON を読む向きにはしない (RP §9 判断 6)。
 */
export type PlacementClass = "system" | "parts" | "dev" | "tool-root";

export type TargetPlacementRow =
  | {
      readonly id: string;
      readonly placementClass: PlacementClass;
      readonly form: "path";
      readonly target: string;
      readonly source: string | null;
      readonly keep?: readonly string[];
    }
  | {
      readonly id: string;
      readonly placementClass: PlacementClass;
      readonly form: "layer-files";
      readonly target: string;
      readonly sourceDir: string;
      readonly fromLayer: number;
      readonly toLayer: number;
    };

export interface TransitionalPlacementRow {
  readonly id: string;
  readonly path: string;
  readonly ownerIssue: number;
  readonly reason: string;
}

export {
  PRODUCTION_MOVE_TABLE_PATH,
  PRODUCTION_ROW_IDS,
  TARGET_PLACEMENT_ROWS,
  TRANSITIONAL_PLACEMENT_ROWS,
} from "./file-placement-table.ts";

/**
 * 段階 1 の path ルール (repository-placement.md §4.2)。導入先 (配布名の配置) の判定に使い、本体の
 * checkout は目標構造の行 (`TARGET_PLACEMENT_ROWS`) で判定する。粗い prefix の表で、実行時に
 * git ls-tree から作らない (新しい dir が自動で placed になるのを防ぐ)。表は実装 PR の head で作り直す。
 * 大文字小文字は正規形 (小文字) で照合する。
 */
export const PLACEMENT_GOVERNED_ROOTS = [
  "src",
  "docs",
  "tests",
  "scripts",
  "product",
  "dev",
] as const;

export const PLACEMENT_SUBTREE_ROWS: readonly string[] = [
  "tests/",
  "scripts/",
  "docs/adr/",
  "docs/archive/",
  "docs/design/",
  "docs/governance/",
  "docs/handover/",
  "docs/memory/",
  "docs/migration/",
  "docs/process/",
  "docs/reference/",
  "docs/research/",
  "docs/templates/",
  "docs/test-design/",
  "src/acceptance/",
  "src/assets/",
  "src/audit/",
  "src/change/",
  "src/cli/",
  "src/context/",
  "src/derive/",
  "src/disposition/",
  "src/doctor/",
  "src/document-disposition/",
  "src/elicitation/",
  "src/execution/",
  "src/export/",
  "src/feedback/",
  "src/forward/",
  "src/gate/",
  "src/git/",
  "src/github/",
  "src/graph/",
  "src/guardrail/",
  "src/handover/",
  "src/kernel/",
  "src/lint/",
  "src/memory/",
  "src/ops-controls/",
  "src/placement/",
  "src/profile/",
  "src/projection/",
  "src/records/",
  "src/redteam/",
  "src/restructure/",
  "src/roadmap/",
  "src/runtime/",
  "src/schema/",
  "src/search/",
  "src/setup/",
  "src/shared/",
  "src/skill-engine/",
  "src/skill-scoring/",
  "src/state-db/",
  "src/task/",
  "src/team/",
  "src/trace/",
  "src/vmodel-contract/",
  "src/vmodel/",
  "src/web/",
  "src/workflow/",
];

export const PLACEMENT_FILE_ROWS: readonly string[] = [
  "docs/feedback-log.md",
  "docs/improvement-backlog.md",
  "src/cli.ts",
  "src/secret.ts",
  "src/stable-id.ts",
];

/** `unplaced` のときの候補の置き場 (root ごとに固定。src/・product/・dev/ は候補なし)。 */
export const PLACEMENT_SUGGEST_DIRS: Readonly<Record<string, readonly string[]>> = {
  docs: ["docs/reference/", "docs/research/"],
};

export interface PathRuleClassification {
  status: "placed" | "unplaced" | "outside-governed";
  suggestedPaths: readonly string[];
}

/** path ルールの判定 (§4.2 の判定の順序)。入力は repo 相対・`/` 区切り。 */
export function classifyPlacementPath(
  path: string,
  isIgnored: (path: string) => boolean = () => false,
): PathRuleClassification {
  const canonical = canonicalPath(path);
  const outside = { status: "outside-governed", suggestedPaths: [] } as const;
  if (isIgnored(path)) return outside;
  const root = canonical.split("/")[0] ?? "";
  if (!(PLACEMENT_GOVERNED_ROOTS as readonly string[]).includes(root) || !canonical.includes("/"))
    return outside;
  if (PLACEMENT_FILE_ROWS.includes(canonical)) return { status: "placed", suggestedPaths: [] };
  if (PLACEMENT_SUBTREE_ROWS.some((row) => canonical.startsWith(row)))
    return { status: "placed", suggestedPaths: [] };
  const fileName = path.split("/").pop() ?? "";
  const suggested = (PLACEMENT_SUGGEST_DIRS[root] ?? [])
    .map((dir) => `${dir}${fileName}`)
    .filter((candidate) => candidate !== path);
  return { status: "unplaced", suggestedPaths: [...new Set(suggested)].sort() };
}
