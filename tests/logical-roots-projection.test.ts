import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildTrackedTargetRegistry } from "../src/disposition/adapters/tracked-target-registry.ts";
import { resolveCanonicalTarget } from "../src/disposition/domain/target-resolver.ts";
import { loadRelationGraphSourceSet } from "../src/graph/loader.ts";
import { artifactRowsForFile } from "../src/lint/descent-obligation.ts";
import { projectVerificationDefectRoutingRefactorCandidates } from "../src/state-db/feedback-projections.ts";
import { type HarnessDb, openHarnessDb, upsertRow } from "../src/state-db/index.ts";
import { migrate } from "../src/state-db/migration.ts";
import { projectTestCaseCatalog } from "../src/state-db/projection-writer.ts";
import { isRightLungTestDesignEvidence } from "../src/state-db/right-lung-evidence.ts";
import {
  hasVmodelAuthoring,
  projectVmodelAuthoring,
} from "../src/state-db/vmodel-projections.ts";
import { removeTestTree } from "./support/temp-tree.ts";

/** 再編の変換がこの file の文字列を書き換えても、論理名 (導入先の配置) を表せるようにする。 */
const logical = (path: string): string => path.replace(/^(?:dev|product\/parts)\//, "");
const TESTS = logical("tests");
const SCRIPTS = logical("scripts");
const SKILLS = logical("skills");
const PROCESS = logical("dev/docs/process");
const GOVERNANCE = logical("docs/governance");
const TEST_DESIGN = logical("docs/test-design/harness");

type Files = Readonly<Record<string, string>>;
type Layout = "old" | "new";

const created: string[] = [];
afterEach(() => {
  for (const root of created.splice(0)) removeTestTree(root);
});

function write(root: string, files: Files): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text, "utf8");
  }
}

function repo(kind: "harness" | "consumer", files: Files = {}): string {
  const root = mkdtempSync(join(tmpdir(), "ut-logical-projection-"));
  created.push(root);
  const pkg = kind === "harness" ? { utTdd: { artifactProfile: "source" } } : {};
  write(root, { "package.json": JSON.stringify(pkg), ...files });
  return root;
}

const TEST_BODY = [
  'import { widget } from "../src/widget.ts";',
  'it("widget works", () => widget);',
  "",
].join("\n");

function surface(layout: Layout): Files {
  const dev = layout === "new" ? "dev/" : "";
  const parts = layout === "new" ? "product/parts/" : "";
  return {
    "src/widget.ts": "export const widget = 1;\n",
    [`${dev}${TESTS}/widget.test.ts`]: TEST_BODY,
    [`${parts}${SKILLS}/widget.md`]: "# skill\n",
    [`${dev}${SCRIPTS}/ut-tdd`]: "#!/bin/sh\n",
    [`${dev}${SCRIPTS}/ut-tdd.ps1`]: "exit 0\n",
    [`${dev}vitest.config.ts`]: "export default {};\n",
    [`${dev}${PROCESS}/gates.md`]: "# gates\n",
  };
}

const STRAY: Files = { [`dev/${TESTS}/stray.test.ts`]: 'it("stray", () => 1);\n' };

function testCaseRows(root: string): Array<{ test_file: string; test_name: string }> {
  const db = openHarnessDb(":memory:");
  try {
    migrate(db);
    projectTestCaseCatalog(root, db);
    return db
      .prepare("SELECT test_file, test_name FROM test_cases ORDER BY test_name")
      .all() as Array<{ test_file: string; test_name: string }>;
  } finally {
    db.close();
  }
}

function graphCounts(root: string) {
  const set = loadRelationGraphSourceSet(root);
  const docs = (set.designDocs ?? []).map((doc) => doc.path);
  const ends = (suffix: string): number => docs.filter((path) => path.endsWith(suffix)).length;
  return {
    tests: (set.tests ?? []).length,
    covered: (set.sourceFiles ?? []).filter((file) => (file.tests ?? []).length > 0).length,
    skills: ends(`${SKILLS}/widget.md`),
    shim: ends(`${SCRIPTS}/ut-tdd`),
    shimPs: ends(`${SCRIPTS}/ut-tdd.ps1`),
    vitestConfig: ends("vitest.config.ts"),
  };
}

const VMODEL_DOCS = [
  "vmodel-source-manifest.md",
  "vmodel-document-disposition-catalog.md",
  "vmodel-semantic-item-catalog.md",
  "vmodel-source-target-edges.md",
  "vmodel-item-target-ledger.md",
  "vmodel-document-scale-profiles.md",
  "vmodel-document-catalog.md",
].map((name) => `${GOVERNANCE}/${name}`);

/** 移動で dir と層番号が変わるテスト設計の文書の移動先 (期待値は本番の対応関数から作らない)。 */
const MOVED_TEST_DESIGN: Readonly<Record<string, string>> = {
  "L7-unit-test-design.md": "L7-unit/L7-unit-test-design.md",
  "L8-integration-test-design.md": "L9-integration/L9-integration-test-design.md", // v3.1 の配置の file 名
  "L9-system-test-design.md": "L10-system/L10-system-test-design.md", // v3.1 の配置の file 名
  "L10-ux-validation-test-design.md": "L11-ux/L11-ux-validation-test-design.md", // v3.1 の配置の file 名
  "L12-acceptance-test-design.md": "L12-acceptance/L12-acceptance-test-design.md",
  "L14-operational-test-design.md": "L14-operational/L14-operational-test-design.md",
};

function movedDoc(path: string): string {
  if (path.startsWith(`${TEST_DESIGN}/`)) {
    const moved = MOVED_TEST_DESIGN[path.slice(TEST_DESIGN.length + 1)];
    if (moved) return `dev/${TEST_DESIGN}/${moved}`;
  }
  const staysPut = !path.startsWith("docs/") || path.startsWith("docs/adr/");
  return staysPut ? path : `dev/${path}`;
}

const real = (path: string): string => {
  const found = [path, `dev/${path}`].find((form) => existsSync(form));
  if (!found) throw new Error(`fixture source missing: ${path}`);
  return readFileSync(found, "utf8");
};

/** 再編の変換が正本の参照先を移動先へ書き換えた後も、論理名の参照を持つ内容にする。 */
function logicalRefs(text: string): string {
  const files = Object.entries(MOVED_TEST_DESIGN).reduce(
    (out, [name, moved]) => out.replaceAll(`dev/${TEST_DESIGN}/${moved}`, `${TEST_DESIGN}/${name}`),
    text,
  );
  return files.replaceAll("dev/docs/", logical("dev/docs/"));
}

interface VmodelFixture {
  readonly extra?: Files;
  readonly kind?: "harness" | "consumer";
  /** 旧配置の fixture で、この参照先だけを移動先に置く。 */
  readonly movedOnly?: string;
}

function git(root: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
    cwd: root,
    stdio: "ignore",
  });
}

/** 正本 7 文書と、台帳の参照先の空の文書を置いた git repo。 */
function vmodelRepo(layout: Layout, options: VmodelFixture = {}): string {
  const { extra = {}, kind = "harness", movedOnly } = options;
  const place = (path: string): string =>
    layout === "new" || path === movedOnly ? movedDoc(path) : path;
  const files: Record<string, string> = {};
  const edges = logicalRefs(real(`${GOVERNANCE}/vmodel-source-target-edges.md`));
  for (const match of edges.matchAll(/`artifact_(path|family)` \| `([^`]+)`/g)) {
    const ref = match[2] as string;
    const path = match[1] === "family" ? `${ref}member.md` : ref;
    files[place(path)] = "# target\n";
  }
  for (const path of VMODEL_DOCS) files[place(path)] = logicalRefs(real(path));
  const root = repo(kind, { ...files, ...extra });
  git(root, "init", "--quiet");
  git(root, "config", "core.autocrlf", "false");
  git(root, "add", "-A");
  git(root, "commit", "--quiet", "-m", "fixture");
  return root;
}

const PROJECTED_TABLES = [
  "vmodel_sources",
  "vmodel_categories",
  "vmodel_meta_source_mappings",
  "vmodel_semantic_items",
  "vmodel_source_item_edges",
  "vmodel_source_target_edges",
  "vmodel_item_target_edges",
  "document_scale_profiles",
] as const;

function projected(root: string) {
  const db: HarnessDb = openHarnessDb(":memory:");
  try {
    migrate(db);
    projectVmodelAuthoring(root, db);
    const rows = Object.fromEntries(
      PROJECTED_TABLES.map((table) => [
        table,
        db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all(),
      ]),
    );
    const evidence = db
      .prepare("SELECT DISTINCT evidence_path FROM findings WHERE source = 'vmodel-item-target'")
      .all()
      .map((row) => String(row.evidence_path));
    return { rows, evidence };
  } finally {
    db.close();
  }
}

describe("logical roots: DB と relation graph (Issue #2868)", () => {
  it("CANDIDATE-U-LOGPATH-030: test の一覧は 3 つの配置で同じになり、導入先の dev/ を含めない", () => {
    const names = (rows: ReturnType<typeof testCaseRows>) => rows.map((row) => row.test_name);
    const old = testCaseRows(repo("harness", surface("old")));
    const moved = testCaseRows(repo("harness", surface("new")));
    const consumer = testCaseRows(repo("consumer", { ...surface("old"), ...STRAY }));

    expect(names(old)).toEqual(["widget works"]);
    expect(names(moved)).toEqual(names(old));
    expect(names(consumer)).toEqual(names(old));
    expect(moved.map((row) => row.test_file)).toEqual([`dev/${TESTS}/widget.test.ts`]);
  });

  it("CANDIDATE-U-LOGPATH-031: relation graph の tests・skills・設定 file の node と対応が同じになる", () => {
    const expected = { tests: 1, covered: 1, skills: 1, shim: 1, shimPs: 1, vitestConfig: 1 };
    expect(graphCounts(repo("harness", surface("old")))).toEqual(expected);
    expect(graphCounts(repo("harness", surface("new")))).toEqual(expected);
    expect(graphCounts(repo("consumer", { ...surface("old"), ...STRAY }))).toEqual(expected);
  });

  it("CANDIDATE-U-LOGPATH-032: 本体で 0 件なら test の一覧も relation graph も失敗する", () => {
    const processOnly = { [`${PROCESS}/gates.md`]: "# gates\n" };
    const empty = repo("harness", processOnly);
    expect(() => testCaseRows(empty)).toThrow(/^logical_root_missing/);
    expect(() => loadRelationGraphSourceSet(empty)).toThrow(/^logical_root_missing/);

    const noSkills = repo("harness", { ...processOnly, [`${TESTS}/a.test.ts`]: TEST_BODY });
    expect(() => loadRelationGraphSourceSet(noSkills)).toThrow(/^logical_root_missing: skills/);

    const noTestFile = repo("harness", { ...processOnly, [`${TESTS}/README.md`]: "x\n" });
    expect(() => testCaseRows(noTestFile)).toThrow(/^logical_root_empty/);
    expect(() => loadRelationGraphSourceSet(noTestFile)).toThrow(/^logical_root_empty/);

    const consumer = repo("consumer", processOnly);
    expect(testCaseRows(consumer)).toEqual([]);
    expect(loadRelationGraphSourceSet(consumer).tests).toEqual([]);
  });

  it("CANDIDATE-U-LOGPATH-033: 移動後の本体と導入先の test file は役割 test・層 L7 になる", () => {
    const body = ["// @ut-tdd", "-trace FR-L1-01\n"].join("");
    for (const [kind, path] of [
      ["harness", `dev/${TESTS}/widget.test.ts`],
      ["consumer", `${TESTS}/widget.test.ts`],
    ] as const) {
      const root = repo(kind, { [path]: body });
      const rows = artifactRowsForFile(root, join(root, path));
      expect(rows.map((row) => [row.role, row.layer, row.path])).toEqual([["test", "L7", path]]);
    }
  });

  it("CANDIDATE-U-LOGPATH-034: 正本 7 文書は旧配置と移動後で同じ行を投影する", () => {
    const old = vmodelRepo("old");
    const moved = vmodelRepo("new");
    expect(hasVmodelAuthoring(old)).toBe(true);
    expect(hasVmodelAuthoring(moved)).toBe(true);
    const before = projected(old);
    const after = projected(moved);
    for (const table of PROJECTED_TABLES) expect(before.rows[table]?.length).toBeGreaterThan(0);
    expect(after.rows).toEqual(before.rows);
    expect(before.evidence).toEqual([`${GOVERNANCE}/vmodel-item-target-ledger.md`]);
    expect(after.evidence).toEqual([`dev/${GOVERNANCE}/vmodel-item-target-ledger.md`]);
  });

  it("CANDIDATE-U-LOGPATH-034: 正本が両配置にあれば失敗する", () => {
    for (const path of [VMODEL_DOCS[0] as string, VMODEL_DOCS[6] as string]) {
      const both = vmodelRepo("old", { extra: { [`dev/${path}`]: real(path) } });
      expect(() => projected(both)).toThrow(/^dual_root_file_ambiguous/);
    }
  });

  it("CANDIDATE-U-LOGPATH-035: 右肺のテスト設計 5 文書は旧・新の path とも証跡になる", () => {
    const rightLung = Object.keys(MOVED_TEST_DESIGN).filter((name) => !name.startsWith("L7-"));
    expect(rightLung).toHaveLength(5);
    for (const name of rightLung) {
      const path = `${TEST_DESIGN}/${name}`;
      expect(isRightLungTestDesignEvidence(path, true), path).toBe(true);
      expect(isRightLungTestDesignEvidence(movedDoc(path), true), movedDoc(path)).toBe(true);
      expect(isRightLungTestDesignEvidence(path, false), path).toBe(true);
      expect(isRightLungTestDesignEvidence(movedDoc(path), false), movedDoc(path)).toBe(false);
    }
    for (const other of [
      `${TEST_DESIGN}/L7-unit-test-design.md`,
      `dev/${TEST_DESIGN}/L9-integration/L9-system-test-design.md`, // v3.1 の名前を拒否する入力
      `${TEST_DESIGN}/L8-integration-test-design-archive.md`, // v3.1 の名前を拒否する入力
    ])
      expect(isRightLungTestDesignEvidence(other, true), other).toBe(false);
  });

  it("CANDIDATE-U-LOGPATH-034: 導入先の target registry は移動先の文書へ解決しない", () => {
    const charter = logical("dev/docs/design/harness/L0-planning/charter.md");
    const attack = `${GOVERNANCE}/attack-only.md`;
    const family = logical("dev/docs/design/harness/L3-functional/");
    const header = [
      "doc_type_id",
      "layer",
      "sub_doc",
      "category",
      "requirement_class",
      "applicability",
      "default_status",
      "source_doc_family",
      "authoring_source_path",
      "projection_table",
      "profile_controlled",
      "skip_reason_required",
    ];
    const cells = header.map((name) => (name === "authoring_source_path" ? charter : "x"));
    const table = [header, header.map(() => "---"), cells]
      .map((row) => `| ${row.join(" | ")} |`)
      .join("\n");
    const files = {
      [`${GOVERNANCE}/vmodel-document-catalog.md`]: `# catalog\n\n${table}\n`,
      [`dev/${charter}`]: "# charter\n",
      [`dev/${attack}`]: "# attack\n",
      [`dev/${family}a.md`]: "# a\n",
    };
    const resolved = (kind: "harness" | "consumer") => {
      const root = repo(kind, files);
      git(root, "init", "--quiet");
      git(root, "add", "-A");
      const registry = buildTrackedTargetRegistry(root, [family], [attack]);
      return [
        { kind: "artifact_path" as const, ref: charter },
        { kind: "artifact_path" as const, ref: attack },
        { kind: "artifact_family" as const, ref: family },
      ].map((target) => resolveCanonicalTarget(target, registry).ok);
    };

    expect(resolved("harness")).toEqual([true, true, true]);
    expect(resolved("consumer")).toEqual([false, false, false]);
  });

  it("CANDIDATE-U-LOGPATH-034: 導入先の投影は移動先にしか無い参照先を解決しない", () => {
    const gates = `${PROCESS}/gates.md`;
    const harness = vmodelRepo("old", { movedOnly: gates });
    expect(() => projected(harness)).not.toThrow();
    const consumer = vmodelRepo("old", { kind: "consumer", movedOnly: gates });
    expect(() => projected(consumer)).toThrow(/target-existence-missing/);
  });

  it("CANDIDATE-U-LOGPATH-035: 導入先の移動先の path の finding から refactor 候補を作らない", () => {
    const path = `${TEST_DESIGN}/L8-integration-test-design.md`; // v3.1 の配置の path
    const projectedRows = (kind: "harness" | "consumer", evidencePath: string) => {
      const root = repo(kind);
      const db = openHarnessDb(":memory:");
      try {
        migrate(db);
        upsertRow(db, {
          table: "findings",
          primaryKey: "finding_id",
          row: {
            finding_id: "finding-1",
            kind: "refactor-structure",
            severity: "warn",
            subject_id: "subject-1",
            source: "review",
            status: "open",
            evidence_path: evidencePath,
          },
        });
        projectVerificationDefectRoutingRefactorCandidates(root, db, {
          nowIso: () => "2026-01-01T00:00:00.000Z",
          stableId: (prefix, value) => `${prefix}:${value}`,
          recordProjectionEvent: (target, event) =>
            upsertRow(target, {
              table: event.table,
              primaryKey: event.table === "quality_signals" ? "signal_id" : "candidate_key",
              row: event.row,
            }),
        });
        return ["refactor_candidates", "quality_signals"].map(
          (table) => db.prepare(`SELECT * FROM ${table}`).all().length,
        );
      } finally {
        db.close();
      }
    };

    expect(projectedRows("harness", movedDoc(path))).toEqual([1, 1]);
    expect(projectedRows("consumer", path)).toEqual([1, 1]);
    expect(projectedRows("consumer", movedDoc(path))).toEqual([0, 0]);
  });
});
