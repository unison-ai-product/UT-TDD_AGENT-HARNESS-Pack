import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

/*
 * Issue #2412, L6 target-placement-registry §5/§6/§10, L7 CANDIDATE-U-TPREG-001..014.
 * Subjects are loaded dynamically so the contract can be recorded Red before the modules exist.
 */

type Row = Record<string, unknown>;
type Trn = { id: string; path: string; ownerIssue: number; reason: string };
interface Violation {
  code: string;
  ids: string[];
}
interface Classification {
  status: "placed" | "unplaced" | "outside-governed";
  suggestedPaths: readonly string[];
}
interface Api {
  checkTargetPlacementRows(input: {
    rows: readonly Row[];
    transitional: readonly Trn[];
    selectedIds: readonly string[];
  }): { ok: boolean; violations: Violation[] };
  rowsToMoves(input: {
    rows: readonly Row[];
    transitional: readonly Trn[];
    selectedIds: readonly string[];
    trackedFiles: readonly string[];
    trackedTrees: readonly string[];
  }):
    | {
        ok: true;
        moves: { from: string; to: string; kind: string }[];
        report: {
          transitional: { id: string; ownerIssue: number; files: number }[];
          emptyLayerRows: string[];
        };
      }
    | { ok: false; code: string; detail: string[] };
  classifyTargetPlacement(input: {
    rows: readonly Row[];
    transitional: readonly Trn[];
    selectedIds: readonly string[];
    isIgnored: (path: string) => boolean;
  }): { classify(path: string): Classification };
}
interface GenApi {
  generateMoveTable(input: {
    repo: string;
    baseCommit: string;
    selectedIds: readonly string[];
    outputPath: string;
    rows?: readonly Row[];
    transitional?: readonly Trn[];
  }): { ok: true; text: string; sha256: string } | { ok: false; code: string; detail: string[] };
}

const load = async <T>(name: string): Promise<T> =>
  (await import(/* @vite-ignore */ `../src/restructure/${name}.ts`)) as T;
const api = () => load<Api>("target-placement");

const p = (
  id: string,
  placementClass: string,
  target: string,
  source: string | null,
  keep?: string[],
): Row => ({
  id,
  placementClass,
  form: "path",
  target,
  source,
  ...(keep ? { keep } : {}),
});
const lf = (
  id: string,
  target: string,
  sourceDir: string,
  fromLayer: number,
  toLayer: number,
): Row => ({
  id,
  placementClass: "dev",
  form: "layer-files",
  target,
  sourceDir,
  fromLayer,
  toLayer,
});
const t = (id: string, path: string, ownerIssue = 9, reason = "r"): Trn => ({
  id,
  path,
  ownerIssue,
  reason,
});
const ids = (rows: readonly Row[]) => rows.map((r) => r.id as string);
const treesOf = (files: readonly string[]): string[] => {
  const set = new Set<string>();
  for (const f of files) {
    const parts = f.split("/");
    for (let i = 1; i < parts.length; i++) set.add(parts.slice(0, i).join("/"));
  }
  return [...set].sort();
};
const codes = (r: { violations: Violation[] }) => r.violations.map((v) => v.code);

describe("target placement rows consistency", () => {
  it("CANDIDATE-U-TPREG-001: target subtrees are exclusive except shared layer-files targets", async () => {
    const { checkTargetPlacementRows } = await api();
    const run = (rows: Row[]) =>
      checkTargetPlacementRows({ rows, transitional: [], selectedIds: ids(rows) });
    for (const rows of [
      [p("A", "dev", "dev/a/", null), p("B", "dev", "dev/a/b/", null)],
      [p("A", "dev", "dev/a/x.md", null), p("B", "dev", "dev/a/", null)],
      [p("A", "dev", "dev/A/", null), p("B", "dev", "dev/a/", null)],
    ]) {
      const r = run(rows);
      expect(r.ok).toBe(false);
      expect(r.violations).toContainEqual({ code: "target_overlap", ids: ["A", "B"] });
    }
    expect(run([lf("A", "dev/l12/", "td/", 11, 12), lf("B", "dev/l12/", "td/", 12, 12)]).ok).toBe(
      true,
    );
  });

  it("CANDIDATE-U-TPREG-002: sources are exclusive; transitional overlap only against selected rows", async () => {
    const { checkTargetPlacementRows } = await api();
    const r1 = checkTargetPlacementRows({
      rows: [p("A", "dev", "dev/a/", "old/"), p("B", "dev", "dev/b/", "old/a/")],
      transitional: [],
      selectedIds: ["A", "B"],
    });
    expect(codes(r1)).toEqual(["source_overlap"]);
    const layer = [lf("L8", "dev/l9/", "td/", 8, 9), lf("L9", "dev/l10/", "td/", 9, 10)];
    expect(
      checkTargetPlacementRows({ rows: layer, transitional: [], selectedIds: ids(layer) }).ok,
    ).toBe(true);
    const rows = [p("A", "dev", "dev/a/", "old/a/")];
    const tr = [t("T1", "old/a/sub/")];
    expect(codes(checkTargetPlacementRows({ rows, transitional: tr, selectedIds: ["A"] }))).toEqual(
      ["transitional_overlap"],
    );
    expect(checkTargetPlacementRows({ rows, transitional: tr, selectedIds: [] }).ok).toBe(true);
    const extra = [
      ...layer,
      p("O", "parts", "dev/opt/", "td/opt/"),
      p("R", "parts", "dev/README.md", "td/README.md"),
    ];
    expect(
      checkTargetPlacementRows({ rows: extra, transitional: [], selectedIds: ids(extra) }).ok,
    ).toBe(true);
    const bad = [...layer, p("X", "dev", "dev/x.md", "td/L8-x.md")];
    expect(
      codes(checkTargetPlacementRows({ rows: bad, transitional: [], selectedIds: ids(bad) })),
    ).toEqual(["source_overlap"]);
    const dup = [lf("D1", "dev/a/", "td/", 8, 9), lf("D2", "dev/b/", "td/", 8, 10)];
    expect(
      codes(checkTargetPlacementRows({ rows: dup, transitional: [], selectedIds: ids(dup) })),
    ).toEqual(["source_overlap"]);
  });

  it("CANDIDATE-U-TPREG-003: class placement, path form, owner and keep coverage", async () => {
    const { checkTargetPlacementRows } = await api();
    const one = (rows: Row[], transitional: Trn[] = []) =>
      codes(checkTargetPlacementRows({ rows, transitional, selectedIds: ids(rows) }));
    expect(one([p("A", "tool-root", "dev/x.json", "dev/x.json")])).toEqual(["tool_root_misplaced"]);
    expect(one([p("A", "system", "x.json", null)])).toEqual(["tool_root_misplaced"]);
    expect(one([p("A", "dev", "/dev/a/", null)])).toEqual(["path_form_invalid"]);
    expect(one([p("A", "dev", "dev/a/", "old/x.md")])).toEqual(["path_form_invalid"]);
    expect(one([p("A", "dev", "dev/a\\b/", null)])).toEqual(["path_form_invalid"]);
    expect(one([p("A", "dev", "dev/a\u0000/", null)])).toEqual(["path_form_invalid"]);
    expect(one([p("A", "dev", "dev/a/", "old/", ["old\\k/"])])).toEqual(["path_form_invalid"]);
    expect(one([p("A", "dev", "dev/a/", "old/", ["old/k\u0000/"])])).toEqual(["path_form_invalid"]);
    expect(one([], [t("T", "old/", 0)])).toEqual(["owner_missing"]);
    expect(one([], [t("T", "old/", 3, " \n")])).toEqual(["owner_missing"]);
    expect(one([p("A", "dev", "dev/a/", "old/", ["old/k/"])])).toEqual(["keep_uncovered"]);
    expect(one([p("A", "dev", "dev/a/", "old/", ["other/k/"])], [t("T", "other/k/")])).toEqual([
      "keep_uncovered",
    ]);
    expect(one([p("A", "dev", "dev/a/", "old/", ["old/k/"])], [t("T", "old/k/")])).toEqual([]);
  });
});

describe("rows to moves", () => {
  const gen = async (
    rows: Row[],
    files: string[],
    transitional: Trn[] = [],
    selectedIds = ids(rows),
  ) =>
    (await api()).rowsToMoves({
      rows,
      transitional,
      selectedIds,
      trackedFiles: files,
      trackedTrees: treesOf(files),
    });

  it("CANDIDATE-U-TPREG-004: path rows make dir/file moves; keep splits into the minimal move set", async () => {
    const r = await gen(
      [
        p("A", "dev", "new/a/", "old/a/"),
        p("B", "dev", "new/x.md", "old/x.md"),
        p("C", "dev", "new/c/", null),
        p("D", "tool-root", "keep.json", "keep.json"),
      ],
      ["old/a/1.md", "old/x.md", "keep.json"],
    );
    expect(r.ok && r.moves).toEqual([
      { from: "old/a", to: "new/a", kind: "dir" },
      { from: "old/x.md", to: "new/x.md", kind: "file" },
    ]);
    const files = [
      "g/a.md",
      "g/b/x.md",
      "g/c/d.md",
      "g/c/v/e.md",
      "g/c/v/f/y.md",
      "g/c/v/m/t.json",
    ];
    const k = await gen([p("G", "dev", "new/g/", "g/", ["g/c/v/m/"])], files, [t("T", "g/c/v/m/")]);
    expect(k.ok && k.moves).toEqual([
      { from: "g/a.md", to: "new/g/a.md", kind: "file" },
      { from: "g/b", to: "new/g/b", kind: "dir" },
      { from: "g/c/d.md", to: "new/g/c/d.md", kind: "file" },
      { from: "g/c/v/e.md", to: "new/g/c/v/e.md", kind: "file" },
      { from: "g/c/v/f", to: "new/g/c/v/f", kind: "dir" },
    ]);
  });

  it("CANDIDATE-U-TPREG-005: layer-files renames the layer prefix of direct children only", async () => {
    const files = ["td/L1-a.md", "td/L10-b.md", "td/L8-c.md", "td/sub/L8-d.md"];
    const r = await gen(
      [lf("L8", "new/l9/", "td/", 8, 9), lf("L1", "new/l1/", "td/", 1, 1)],
      files,
      [t("T1", "td/L10-b.md"), t("T2", "td/sub/")],
    );
    expect(r.ok && r.moves).toEqual([
      { from: "td/L1-a.md", to: "new/l1/L1-a.md", kind: "file" },
      { from: "td/L8-c.md", to: "new/l9/L9-c.md", kind: "file" },
    ]);
  });

  it("CANDIDATE-U-TPREG-006: a layer-files row with no match is reported, not failed", async () => {
    const r = await gen(
      [lf("L11", "new/l12/", "td/", 11, 12)],
      ["td/L12-x.md"],
      [t("T", "td/L12-x.md")],
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.moves).toEqual([]);
      expect(r.report.emptyLayerRows).toEqual(["L11"]);
    }
  });

  it("CANDIDATE-U-TPREG-007: a missing source fails without any move", async () => {
    const ok = p("A", "dev", "new/a/", "old/a/");
    for (const bad of [
      p("B", "dev", "new/gone/", "old/gone/"),
      p("B", "dev", "new/gone.md", "old/gone.md"),
      p("B", "dev", "new/dir.md", "old/dir"),
    ]) {
      const r = await gen([ok, bad], ["old/a/1.md", "old/dir/x.md"], [t("T", "old/dir/")]);
      expect(r).toEqual({ ok: false, code: "source_missing", detail: ["B"] });
    }
  });

  it("CANDIDATE-U-TPREG-008: order of rows and files does not change the result", async () => {
    const rows = [p("A", "dev", "new/a/", "a/"), p("Z", "dev", "new/Z/", "Z/")];
    const files = ["a/1.md", "Z/1.md"];
    const first = await gen(rows, files);
    expect(await gen([...rows].reverse(), [...files].reverse())).toEqual(first);
    expect(await gen(rows, files)).toEqual(first);
    expect(first.ok && first.moves.map((m) => m.from)).toEqual(["Z", "a"]);
  });

  it("CANDIDATE-U-TPREG-009: every tracked file is covered exactly once", async () => {
    const gap = await gen([p("A", "dev", "new/a/", "old/a/")], ["old/a/1.md", "stray/x.md"]);
    expect(gap).toEqual({ ok: false, code: "coverage_gap", detail: ["stray/x.md"] });
    const overlap = await gen(
      [p("A", "dev", "new/a/", "old/a/")],
      ["old/a/1.md"],
      [t("T", "old/")],
    );
    expect(overlap).toEqual({ ok: false, code: "coverage_overlap", detail: ["old/a/1.md"] });
    const tool = p("K", "tool-root", "keep.json", "keep.json");
    const okr = await gen(
      [p("A", "dev", "new/a/", "old/a/"), tool],
      [
        ".github/workflows/x.yml",
        "CLAUDE.md",
        "AGENTS.md",
        "keep.json",
        "old/a/1.md",
        "old/b/1",
        "old/b/2",
        "old/b/3",
      ],
      [t("TB", "old/b/", 77)],
      ["A"],
    );
    expect(okr.ok).toBe(true);
    if (okr.ok) {
      expect(okr.report.transitional).toEqual([{ id: "TB", ownerIssue: 77, files: 3 }]);
      expect(okr.moves).toEqual([{ from: "old/a", to: "new/a", kind: "dir" }]);
    }
  });
});

describe("stage-3 classify", () => {
  const rows = [
    p("G", "dev", "dev/docs/gov/", "docs/gov/"),
    lf("L8", "dev/td/l9/", "docs/td/", 8, 9),
    p("K", "tool-root", "package.json", "package.json"),
  ];
  const registry = async () =>
    (await api()).classifyTargetPlacement({
      rows,
      transitional: [t("S", "src/")],
      selectedIds: ids(rows),
      isIgnored: (path) => path === "dev/tmp.log",
    });

  it("CANDIDATE-U-TPREG-010: decision order", async () => {
    const r = await registry();
    expect(r.classify("dev/docs/gov/new.md").status).toBe("placed");
    expect(r.classify("docs/gov/new.md").status).toBe("unplaced");
    expect(r.classify("src/x/new.ts").status).toBe("placed");
    expect(r.classify("package.json").status).toBe("outside-governed");
    expect(r.classify("dev/tmp.log").status).toBe("outside-governed");
    expect(r.classify("docs/unknown/new.md").status).toBe("unplaced");
  });

  it("CANDIDATE-U-TPREG-011: suggested paths follow the moved location", async () => {
    const r = await registry();
    expect(r.classify("docs/gov/sub/new.md").suggestedPaths).toEqual(["dev/docs/gov/sub/new.md"]);
    expect(r.classify("docs/td/L8-new.md").suggestedPaths).toEqual(["dev/td/l9/L9-new.md"]);
    expect(r.classify("docs/unknown/new.md").suggestedPaths).toEqual([]);
  });

  it("CANDIDATE-U-TPREG-012: suggestions are placed and results are deterministic", async () => {
    const r = await registry();
    const paths = [
      "docs/gov/sub/new.md",
      "docs/td/L8-new.md",
      "docs/unknown/new.md",
      "dev/docs/gov/x",
      "src/a.ts",
    ];
    for (const path of paths) {
      const c = r.classify(path);
      expect((await registry()).classify(path)).toEqual(c);
      for (const s of c.suggestedPaths) expect(r.classify(s).status).toBe("placed");
    }
  });
});

describe("generation entry and real rows", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const git = (cwd: string, args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();
  const initRepo = (files: Record<string, string>): { repo: string; head: string } => {
    const repo = mkdtempSync(join(tmpdir(), "tpreg-"));
    dirs.push(repo);
    git(repo, ["init", "-q", "-b", "main"]);
    git(repo, ["config", "user.email", "t@example.invalid"]);
    git(repo, ["config", "user.name", "t"]);
    git(repo, ["config", "core.autocrlf", "false"]);
    for (const [path, body] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), body);
    }
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-q", "-m", "base"]);
    return { repo, head: git(repo, ["rev-parse", "HEAD"]) };
  };

  it("CANDIDATE-U-TPREG-013: the entry writes canonical, validated, reproducible bytes or nothing", async () => {
    const { generateMoveTable } = await load<GenApi>("move-table-generation");
    const { MoveTableSchema, serializeMoveTable } = await import("../src/schema/file-placement.ts");
    const { repo, head } = initRepo({
      "old/a/x.md": "x",
      "old/y.md": "y",
      "keep.json": "{}",
      "old/a/mig/k.json": "k",
    });
    const rows = [
      p("A", "dev", "new/a/", "old/a/", ["old/a/mig/"]),
      p("Y", "dev", "new/y.md", "old/y.md"),
      p("K", "tool-root", "keep.json", "keep.json"),
    ];
    const transitional = [t("M", "old/a/mig/")];
    const out = join(repo, "old/a/mig/table.json");
    const base = { repo, baseCommit: head, selectedIds: ids(rows), rows, transitional };
    const first = generateMoveTable({ ...base, outputPath: out });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const bytes = readFileSync(out, "utf8");
    const parsed = MoveTableSchema.parse(JSON.parse(bytes));
    expect(bytes).toBe(serializeMoveTable(parsed));
    expect(first.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
    const second = generateMoveTable({ ...base, outputPath: out });
    expect(second.ok && second.text).toBe(bytes);
    const selfMoving = join(repo, "old/a/table.json");
    const rejected = generateMoveTable({
      ...base,
      rows: [p("A", "dev", "new/a/", "old/a/"), rows[1], rows[2]],
      transitional: [],
      outputPath: selfMoving,
    });
    expect(rejected.ok).toBe(false);
    expect(existsSync(selfMoving)).toBe(false);
    const missing = join(repo, "missing.json");
    expect(
      generateMoveTable({
        ...base,
        rows: [...rows, p("B", "dev", "new/b/", "old/b/")],
        selectedIds: [...ids(rows), "B"],
        outputPath: missing,
      }).ok,
    ).toBe(false);
    expect(existsSync(missing)).toBe(false);
    writeFileSync(join(repo, "later.txt"), "z");
    git(repo, ["add", "later.txt"]);
    git(repo, ["commit", "-q", "-m", "later"]);
    expect(generateMoveTable({ ...base, outputPath: join(repo, "o.json") }).ok).toBe(false);
  });

  it("CANDIDATE-U-TPREG-014: the real production rows are consistent and keep the table location in place", async () => {
    const fp = (await import("../src/schema/file-placement.ts")) as unknown as {
      TARGET_PLACEMENT_ROWS: readonly Row[];
      TRANSITIONAL_PLACEMENT_ROWS: readonly Trn[];
      PRODUCTION_ROW_IDS: readonly string[];
      PRODUCTION_MOVE_TABLE_PATH: string;
    };
    const { checkTargetPlacementRows, rowsToMoves, classifyTargetPlacement } = await api();
    const rows = fp.TARGET_PLACEMENT_ROWS;
    const transitional = fp.TRANSITIONAL_PLACEMENT_ROWS;
    const selectedIds = fp.PRODUCTION_ROW_IDS;
    expect(checkTargetPlacementRows({ rows, transitional, selectedIds })).toEqual({
      ok: true,
      violations: [],
    });
    const files: string[] = [];
    for (const row of rows) {
      if (!selectedIds.includes(row.id as string)) continue;
      if (row.form === "layer-files") files.push(`${row.sourceDir}L${row.fromLayer}-${row.id}.md`);
      else if (typeof row.source === "string" && row.source !== row.target)
        files.push(row.source.endsWith("/") ? `${row.source}x.md` : row.source);
    }
    for (const tr of transitional) files.push(tr.path.endsWith("/") ? `${tr.path}x.md` : tr.path);
    const r = rowsToMoves({
      rows,
      transitional,
      selectedIds,
      trackedFiles: files,
      trackedTrees: treesOf(files),
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const registry = classifyTargetPlacement({
      rows,
      transitional,
      selectedIds,
      isIgnored: () => false,
    });
    for (const m of r.moves) expect(registry.classify(m.to).status).toBe("placed");
    const table = fp.PRODUCTION_MOVE_TABLE_PATH;
    expect(table).toBe(
      "docs/governance/candidates/v4-roadmap/migration/issue2234-move-table-production.json",
    );
    for (const m of r.moves) {
      for (const end of [m.from, m.to])
        expect(table === end || table.startsWith(`${end}/`)).toBe(false);
    }
    expect(transitional.some((tr) => table.startsWith(tr.path))).toBe(true);
    // 前処理で削除・追跡停止した path は経過措置に残さない (L6 §3.5)。
    // .vscode/ は governed root の外で classify だけでは検出できないので行そのものを見る
    const gone = [".vscode/", "docs/design/.gitkeep", "docs/test-design/.gitkeep"];
    expect(transitional.filter((tr) => gone.includes(tr.path))).toEqual([]);
    for (const path of gone.filter((g) => !g.endsWith("/")))
      expect(registry.classify(path).status).not.toBe("placed");
  });
});
