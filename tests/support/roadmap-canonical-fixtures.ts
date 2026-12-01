/**
 * issue #2084 Red の fixture (FR-081 / AC-097)。実装 (src/roadmap/*) には依存しない。
 * 期待値は literal で持ち、実装の定数から組み立てない (L7 §3)。
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "vitest";
import { parse as parseYaml } from "yaml";
import { loadIfPresent } from "./human-free-acceptance-fixtures.ts";
import { headSnapshotRoot } from "./workspace-roots.ts";

export type Json = Record<string, unknown>;
export type Violation = { code: string; stage: string | null; path: string; detail: string };
export type Io = { readText: (path: string) => string };
export type Catalog = {
  oracleIds: Set<string>;
  cliCommands: Set<string>;
  fileExists: (path: string) => boolean;
  npmScripts: Set<string>;
};
export type Ref = {
  kind: "issue" | "pull_request" | "not_found" | "unavailable";
  state?: "open" | "closed";
};
export type Resolver = { lookup: (n: number) => Promise<Ref> };
export type Source = {
  children: (n: number) => Promise<number[] | { kind: "unavailable" }>;
  state: (n: number) => Promise<"open" | "closed" | { kind: "unavailable" }>;
};
export type Load =
  | { kind: "ok"; roadmap: Json }
  | { kind: "violations"; violations: Violation[] }
  | { kind: "unreadable"; reason: string };
export type Check = { exitCode: number; violations: Violation[] };
export type StatusOut = {
  exitCode: number;
  output: {
    fetchedAt?: string;
    stale: boolean;
    snapshot?: string;
    stages: { id: string; members: number[] | null; open?: number; closed?: number }[];
  };
};
export type Parents =
  | { kind: "checked"; violations: Violation[] }
  | { kind: "unavailable"; unresolved: number[] };
// 本 Red が固定する形 (L6 は 4 つの関数の名前と引数・戻り値の概形までを定める)。Green は、変える場合は L6 に反映する。
export type Mod = {
  loadRoadmap?: (path: string, io: Io) => Load;
  checkRoadmap?: (roadmap: Json, catalog: Catalog) => Violation[];
  verifyParents?: (roadmap: Json, resolver: Resolver) => Promise<Parents>;
  deriveStageMembers?: (roadmap: Json, source: Source) => Promise<unknown>;
  collectDeclaredCheckIds?: (docs: { path: string; text: string }[]) => Set<string>;
  runRoadmapCheck?: (input: {
    path: string;
    io: Io;
    catalog: Catalog;
    resolver: Resolver;
    offline?: boolean;
    cwd?: string;
  }) => Promise<Check>;
  runRoadmapStatus?: (input: {
    path: string;
    io: Io;
    catalog: Catalog;
    source: Source;
    cachePath: string;
    now: () => Date;
    cwd?: string;
  }) => Promise<StatusOut>;
};

export const MODULE_PATH = "src/roadmap/canonical.ts";
export const MODULE_SPEC = ["..", "..", "src", "roadmap", "canonical.ts"].join("/");
export const loadModule = () => import(/* @vite-ignore */ MODULE_SPEC);
export const snapshotRoot = headSnapshotRoot();
export const ROADMAP_PATH = "docs/governance/roadmap.json";
export const ACCEPTANCE_LEDGER = "docs/governance/candidates/ut-tdd-concept-v4-acceptance.md";
export const tempRoots: string[] = [];

export function cleanupTempRoots(): void {
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true });
}

export async function fn<K extends keyof Mod>(name: K): Promise<NonNullable<Mod[K]>> {
  const m = await loadIfPresent<Mod>(MODULE_PATH, loadModule);
  expect(m[name]).toBeTypeOf("function");
  return m[name] as NonNullable<Mod[K]>;
}

// ---- fixture (L7 §3) ----

export const BASE: Json = {
  schema_version: "ut-tdd.roadmap/v1",
  stages: [
    {
      id: "S01",
      title: "基準 1",
      parent_issue: 3101,
      lane: "control",
      depends_on: [],
      entry: [],
      exit: [{ kind: "oracle", id: "UTV4-AC-097" }],
    },
    {
      id: "S02",
      title: "基準 2",
      parent_issue: 3102,
      lane: "claude",
      depends_on: ["S01"],
      entry: [{ kind: "command", argv: ["npm", "run", "typecheck"] }],
      exit: [
        { kind: "oracle", id: "AT-FIXTURE-001" },
        { kind: "command", argv: ["node", "scripts/fixture-check.mjs"] },
      ],
    },
    {
      id: "S03",
      title: "基準 3",
      parent_issue: 2084,
      lane: "codex",
      depends_on: ["S02"],
      entry: [],
      exit: [{ kind: "oracle", id: "UTV4-AC-084" }],
    },
  ],
};

export const base = (): Json => structuredClone(BASE);
export const stages = (r: Json) => r.stages as Json[];

export function with_(edit: (r: Json) => void): Json {
  const r = base();
  edit(r);
  return r;
}

export const catalog = (): Catalog => ({
  oracleIds: new Set(["UTV4-AC-097", "UTV4-AC-084", "AT-FIXTURE-001"]),
  cliCommands: new Set(["roadmap", "status"]),
  fileExists: (p) => p === "scripts/fixture-check.mjs" || p === "scripts/fixture-marker.mjs",
  npmScripts: new Set(["typecheck"]),
});

export const RESOLVED: Record<number, Ref> = {
  3101: { kind: "issue", state: "closed" },
  3102: { kind: "issue", state: "open" },
  2084: { kind: "issue", state: "open" },
  2069: { kind: "pull_request" },
  9999: { kind: "not_found" },
  7777: { kind: "unavailable" },
};

export function resolver(): Resolver & { calls: number[] } {
  const calls: number[] = [];
  return {
    calls,
    lookup: async (n) => {
      calls.push(n);
      return RESOLVED[n] ?? { kind: "not_found" };
    },
  };
}

export const TREE: Record<number, number[]> = { 2084: [3001, 3002], 3001: [3003] };
export const STATES: Record<number, "open" | "closed"> = {
  3001: "open",
  3002: "closed",
  3003: "open",
};
export const source = (): Source => ({
  children: async (n) => TREE[n] ?? [],
  state: async (n) => STATES[n] ?? "open",
});
export const downSource = (): Source => ({
  children: async () => ({ kind: "unavailable" }),
  state: async () => ({ kind: "unavailable" }),
});

export const ioOf = (r: Json | string, path = ROADMAP_PATH): Io => ({
  readText: (p) => {
    if (p !== path) throw new Error(`ENOENT: ${p}`);
    return typeof r === "string" ? r : JSON.stringify(r, null, 2);
  },
});

/** 静的な検査 (load → check)。load が violations なら check には進まない (L6 §4)。 */
export async function staticCodes(r: Json): Promise<{ phase: "load" | "check"; codes: string[] }> {
  const loaded = (await fn("loadRoadmap"))(ROADMAP_PATH, ioOf(r));
  if (loaded.kind === "violations")
    return { phase: "load", codes: loaded.violations.map((v) => v.code) };
  expect(loaded.kind).toBe("ok");
  const violations = (await fn("checkRoadmap"))((loaded as { roadmap: Json }).roadmap, catalog());
  return { phase: "check", codes: violations.map((v) => v.code) };
}

export async function exitOf(
  r: Json | string,
  extra: { offline?: boolean; io?: Io; res?: Resolver } = {},
): Promise<Check> {
  const run = await fn("runRoadmapCheck");
  return await run({
    path: ROADMAP_PATH,
    io: extra.io ?? ioOf(r),
    catalog: catalog(),
    resolver: extra.res ?? resolver(),
    offline: extra.offline,
  });
}

export function tmpRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(root);
  return root;
}

export function listFiles(root: string, dir = ""): string[] {
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? listFiles(root, join(dir, entry.name))
      : [join(dir, entry.name).replaceAll("\\", "/")],
  );
}

export function snapshotFile(rel: string): string {
  return readFileSync(join(snapshotRoot, rel), "utf8");
}

export function walkMd(rel: string): string[] {
  return readdirSync(join(snapshotRoot, rel), { withFileTypes: true }).flatMap((entry) => {
    const sub = `${rel}/${entry.name}`;
    if (entry.isDirectory()) return walkMd(sub);
    return entry.name.endsWith(".md") ? [sub] : [];
  });
}

export function declarationDocs(): { path: string; text: string }[] {
  return [...walkMd("docs/test-design"), ACCEPTANCE_LEDGER].map((path) => ({
    path,
    text: snapshotFile(path),
  }));
}

export type Workflow = {
  permissions?: Json;
  jobs: Record<
    string,
    {
      needs?: string[];
      if?: string;
      permissions?: Json;
      "continue-on-error"?: unknown;
      steps: Json[];
    }
  >;
};
export const workflow = (): Workflow =>
  parseYaml(snapshotFile(".github/workflows/harness-check.yml")) as Workflow;
export const rmapStep = (job: Workflow["jobs"][string]) =>
  job.steps.find((s) => /roadmap check/.test(String(s.run ?? "")));

export const CODE_ORDER = [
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
];

export const cycle = (r: Json) => {
  stages(r)[0].depends_on = ["S02"];
  stages(r)[1].depends_on = ["S03"];
  stages(r)[2].depends_on = ["S01"];
};
export const FIX = "scripts/fixture-check.mjs";
export const setTitle = (title: string) => (r: Json) => {
  stages(r)[1].title = title;
};
export const setExit = (exit: unknown) => (r: Json) => {
  stages(r)[1].exit = exit;
};
export const cmd = (...argv: string[]) => [{ kind: "command", argv }];
export const setParent = (idx: number, parent: number) => (r: Json) => {
  stages(r)[idx].parent_issue = parent;
};
export const uniq = (codes: string[]) => [...new Set(codes)];

export const CASES_002: [string, Json, string][] = [
  ["i", with_(setExit(["テストが通ること"])), "RM-SHAPE"],
  ["ii", with_(setExit([])), "RM-EXIT-EMPTY"],
  [
    "iii",
    with_((r) => {
      delete stages(r)[1].exit;
    }),
    "RM-SHAPE",
  ],
  ["iv", with_(setExit(cmd())), "RM-SHAPE"],
  ["v", with_(setExit([{ kind: "other" }])), "RM-SHAPE"],
  ["vi", with_(setExit(cmd("テストが通ること"))), "RM-COND-COMMAND-INVALID"],
  ["vii", with_(setExit(cmd("tests", "pass"))), "RM-COND-COMMAND-INVALID"],
  ["viii", with_(setExit(cmd("node", "no-such.mjs"))), "RM-COND-COMMAND-INVALID"],
  ["ix", with_(setExit(cmd("npx", "foo"))), "RM-COND-COMMAND-INVALID"],
  ["x", with_(setExit(cmd("npm", "run", "no-such-script"))), "RM-COND-COMMAND-INVALID"],
];

export const EMBEDDED_005: [string, Json][] = [
  ["iii", with_(setTitle("S02 (#3001 を含む)"))],
  ["iv", with_(setTitle("https://github.com/o/r/issues/3001"))],
  ["v", with_(setExit(cmd("node", FIX, "#3001")))],
  ["vii", with_(setTitle("工程の対象 Issue は 3001"))],
  ["viii", with_(setExit(cmd("node", FIX, "--issue=3001")))],
  ["ix", with_(setExit(cmd("node", FIX, "--issue", "3001")))],
  ["x", with_(setTitle("S02 3001"))],
  ["xiii", with_(setExit(cmd("node", FIX, "工程の対象 Issue は 3001")))],
];

export const KEYED_005: [string, Json][] = [
  [
    "i",
    with_((r) => {
      stages(r)[1].issues = [3001, 3002];
    }),
  ],
  [
    "ii",
    with_((r) => {
      stages(r)[1].children = [3001];
    }),
  ],
  [
    "vi",
    with_((r) => {
      stages(r)[1].note = "x";
    }),
  ],
  [
    "xii",
    with_((r) => {
      stages(r)[1].issues = [3001];
      stages(r)[1].title = "S02 (#3001)";
    }),
  ],
];
export const OTHER_VIOLATING: Json[] = [
  with_(cycle),
  with_((r) => {
    stages(r)[1].depends_on = ["S02"];
  }),
  with_(setExit([{ kind: "oracle", id: "UTV4-AC-999" }])),
  with_(setParent(0, 3102)),
  with_((r) => {
    stages(r).push(structuredClone(stages(r)[1]));
  }),
  with_((r) => {
    stages(r)[2].depends_on = ["S99"];
  }),
];
/** 001〜005 と 012 の違反の fixture のうち、リゾルバに依らず静的に違反になるもの全て。 */
export const STATIC_VIOLATING: Json[] = [
  ...OTHER_VIOLATING,
  ...CASES_002.map(([, input]) => input),
  ...EMBEDDED_005.map(([, input]) => input),
  ...KEYED_005.map(([, input]) => input),
];

export const CACHE_REL = ".ut-tdd/cache/roadmap-status.json";
export const TRACKED_RELS = [
  ROADMAP_PATH,
  "README.md",
  "docs/governance/candidates/v4-roadmap/README.md",
  "package.json",
];

/** 実 repo の代表的な tracked file (正本・README・package.json) を持つ隔離 root を作る。 */
export function seedTracked(root: string, roadmapText: string): void {
  for (const rel of TRACKED_RELS) {
    mkdirSync(join(root, rel, ".."), { recursive: true });
    writeFileSync(
      join(root, rel),
      rel === ROADMAP_PATH
        ? roadmapText
        : `seed ${rel}
`,
    );
  }
}

export function contentsOf(root: string): Map<string, string> {
  return new Map(listFiles(root).map((rel) => [rel, readFileSync(join(root, rel), "utf8")]));
}

/** 追加された file は cache だけで、既存の file の内容は 1 byte も変わらない (git status の不変)。 */
export function expectOnlyCacheAdded(root: string, before: Map<string, string>): void {
  const after = contentsOf(root);
  for (const [rel, text] of before) expect([rel, after.get(rel)]).toEqual([rel, text]);
  expect(
    [...after.keys()].filter((rel) => !before.has(rel)).every((rel) => rel === CACHE_REL),
  ).toBe(true);
}
