import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { decodeReport } from "../src/restructure/independent-report-schema.ts";
import {
  buildRestructureCommit,
  type ReferenceCodemodReport,
} from "../src/restructure/reference-codemod.ts";
import { classifyContractOccurrence } from "../src/restructure/reference-contract-classification.ts";
import { scanReferences } from "../src/restructure/reference-scan.ts";
import { singleLogicalRoot } from "../src/shared/logical-roots.ts";

function git(root: string, args: readonly string[]): Buffer {
  return execFileSync("git", ["-C", root, ...args], { stdio: ["ignore", "pipe", "pipe"] });
}
describe("issue #2237 producer classification adapter", () => {
  let root = "";
  let report!: ReferenceCodemodReport;
  let buildInput!: Parameters<typeof buildRestructureCommit>[0];

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "ut-tdd-restructure-report-contract-"));
    git(root, ["init", "--quiet"]);
    git(root, ["config", "user.name", "Fixture"]);
    git(root, ["config", "user.email", "fixture@example.invalid"]);
    mkdirSync(join(root, "old"), { recursive: true });
    writeFileSync(join(root, "old", "item.md"), "synthetic source\n", "utf8");
    writeFileSync(join(root, "index.md"), "[item](old/item.md)\n", "utf8");
    writeFileSync(join(root, "notes.md"), "old directory is mentioned in prose.\n", "utf8");
    writeFileSync(join(root, "source.ts"), 'const registry = "old";\n', "utf8");
    git(root, ["add", "old/item.md", "index.md", "notes.md", "source.ts"]);
    git(root, ["commit", "--quiet", "-m", "report contract fixture"]);

    const baseCommit = git(root, ["rev-parse", "HEAD"]).toString("ascii").trim();
    const blobOid = git(root, ["rev-parse", "HEAD:old/item.md"]).toString("ascii").trim();
    const blob = git(root, ["cat-file", "blob", blobOid]);
    const indexOid = git(root, ["rev-parse", "HEAD:index.md"]).toString("ascii").trim();
    const indexBlob = git(root, ["cat-file", "blob", indexOid]);
    const notesOid = git(root, ["rev-parse", "HEAD:notes.md"]).toString("ascii").trim();
    const notesBlob = git(root, ["cat-file", "blob", notesOid]);
    const sourceOid = git(root, ["rev-parse", "HEAD:source.ts"]).toString("ascii").trim();
    const sourceBlob = git(root, ["cat-file", "blob", sourceOid]);
    const moves = [{ from: "old", to: "new", kind: "dir" as const }];
    const scan = scanReferences({ repo: root, baseCommit, moves });
    expect(scan.hits.length).toBeGreaterThan(0);
    buildInput = {
      repo: root,
      baseCommit,
      codemodCommit: baseCommit,
      moveTablePath:
        "docs/governance/candidates/v4-roadmap/migration/issue2234-move-table-production-r2.json",
      moveTableSha256: "a".repeat(64),
      moves,
      baseEntries: [
        { mode: "100644", oid: blobOid, path: "old/item.md" },
        { mode: "100644", oid: indexOid, path: "index.md" },
        { mode: "100644", oid: notesOid, path: "notes.md" },
        { mode: "100644", oid: sourceOid, path: "source.ts" },
      ],
      baseBlobs: new Map([
        [blobOid, blob],
        [indexOid, indexBlob],
        [notesOid, notesBlob],
        [sourceOid, sourceBlob],
      ]),
      hits: scan.hits,
      counts: scan.summary,
      resolutionTables: [],
      normalizePath: (path) => path.toLowerCase(),
      commitMessage: "codemod report contract fixture",
    };
    const result = buildRestructureCommit(buildInput);

    expect(result.ok).toBe(false);
    expect(result.report.stopped).toContainEqual(
      expect.objectContaining({
        reason: "unresolved",
        hits: expect.arrayContaining([expect.objectContaining({ file: "source.ts", text: "old" })]),
      }),
    );
    expect(result.report.hits).toContainEqual(
      expect.objectContaining({
        file: "notes.md",
        kind: "ambiguous",
        text: "old",
        replacement: "old",
        offset: 0,
      }),
    );
    expect(result.report.stopped.flatMap((stop) => stop.hits ?? [])).toContainEqual(
      expect.objectContaining({ file: "notes.md", offset: 0, text: "old" }),
    );

    report = result.report;
  });

  afterAll(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it("keeps the producer blocked when evidence is incomplete", () => {
    expect(report.tree_oid).toBeUndefined();
    expect(report.stop_reasons.map((stop) => stop.reason)).toContain("unresolved");
  });

  // L7 CANDIDATE-U-RCODEMOD-061: 分類器を注入しない (no-op を報告に記録できない) 入力は、no-op 分類だけが
  // 残っても止まり、commit を作らない (止まらない抜け道を作らない)。
  it("CANDIDATE-U-RCODEMOD-061: keeps stopping without a classifier even when only no-op occurrences remain", () => {
    const hits = buildInput.hits.filter((hit) => hit.file !== "source.ts");
    const result = buildRestructureCommit({ ...buildInput, hits });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("no-op-only input must not commit without a class record");
    expect(result.report.tree_oid).toBeUndefined();
    expect(result.report.contract_classes.prose_bare).toMatchObject({ count: 0, occurrences: [] });
    expect(result.report.unclassified).toContainEqual(
      expect.objectContaining({
        file: "notes.md",
        offset: 0,
        text: "old",
        pending_reason: "unresolved",
      }),
    );
    expect(result.report.unclassified_count).toBe(result.report.unclassified.length);
  });

  it("CANDIDATE-U-RCODEMOD-061: an unclassified occurrence still stops when no-op classes are recorded", () => {
    const result = buildRestructureCommit({
      ...buildInput,
      classifyOccurrence: classifyContractOccurrence,
    });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("an unclassified occurrence must stop the producer");
    expect(result.report.tree_oid).toBeUndefined();
    expect(result.report.contract_classes.prose_bare.count).toBe(1);
    expect(result.report.unclassified).toEqual([
      expect.objectContaining({ file: "source.ts", text: "old", pending_reason: "unresolved" }),
    ]);
    expect(result.report.unclassified_count).toBe(1);
  });

  it("CANDIDATE-U-RCODEMOD-063: records no-op classes with HEAD coordinates before exempting them", () => {
    const hits = buildInput.hits.filter((hit) => hit.file !== "source.ts");
    const input = { ...buildInput, hits, classifyOccurrence: classifyContractOccurrence };
    const result = buildRestructureCommit(input);
    const again = buildRestructureCommit(input);

    expect(result.ok).toBe(true);
    if (!result.ok || !again.ok) throw new Error("recorded no-op occurrences must not stop");
    const prose = result.report.contract_classes.prose_bare;
    const row = prose.occurrences[0];
    expect(prose.count).toBe(1);
    expect(row).toMatchObject({
      file: "notes.md",
      offset: 0,
      end: 3,
      text: "old",
      head_file: "notes.md",
      head_offset: 0,
      head_end: 3,
      class: "prose_bare",
    });
    const headBlob = git(root, ["rev-parse", `${result.commitOid}:notes.md`])
      .toString("ascii")
      .trim();
    expect(row?.head_blob).toBe(headBlob);
    const digestRow = [row?.file, row?.blob, 0, 3, "old", "notes.md", headBlob, 0, 3].join("\t");
    expect(prose.digest).toBe(createHash("sha256").update(`${digestRow}\n`).digest("hex"));
    expect(result.report.unclassified).toEqual([]);
    expect(result.report.machine_read_md.paths).toEqual([
      ".claude/CLAUDE.md",
      "AGENTS.md",
      "CLAUDE.md",
      "docs/governance/README.md",
    ]);
    expect(decodeReport(result.report)).not.toBeNull();
    expect(JSON.stringify(again.report)).toBe(JSON.stringify(result.report));
  });

  it("CANDIDATE-U-RCODEMOD-063: stops with an explicit error when M2 source blobs are missing", () => {
    const sourceEntry = { mode: "100644", oid: "b".repeat(40), path: "src/reader.ts" };
    const hits = buildInput.hits.filter((hit) => hit.file !== "source.ts");

    expect(() =>
      buildRestructureCommit({
        ...buildInput,
        baseEntries: [...buildInput.baseEntries, sourceEntry],
        hits,
        classifyOccurrence: classifyContractOccurrence,
      }),
    ).toThrow("machine-read md sources (M2) are not loaded: src/reader.ts");
  });

  it("CANDIDATE-U-RCODEMOD-063: derives M2 from T0 paths even when the named md has no hits", () => {
    const reader = Buffer.from('readFileSync("docs/data.md");\n', "utf8");
    const data = Buffer.from("machine data\n", "utf8");
    const readerEntry = { mode: "100644", oid: "d".repeat(40), path: "src/reader.ts" };
    const dataEntry = { mode: "100644", oid: "e".repeat(40), path: "docs/data.md" };
    const build = (blobs: ReadonlyMap<string, Buffer>) =>
      buildRestructureCommit({
        ...buildInput,
        baseEntries: [...buildInput.baseEntries, readerEntry, dataEntry],
        baseBlobs: blobs,
        classifyOccurrence: classifyContractOccurrence,
      }).report.machine_read_md;
    const withoutMdBlob = build(new Map([...buildInput.baseBlobs, [readerEntry.oid, reader]]));
    const withMdBlob = build(
      new Map([...buildInput.baseBlobs, [readerEntry.oid, reader], [dataEntry.oid, data]]),
    );

    expect(withoutMdBlob.paths).toContain("docs/data.md");
    expect(withoutMdBlob).toEqual(withMdBlob);
  });

  it("reports a duplicated occurrence key as unresolved", () => {
    const original = buildInput.hits.find(
      (hit) => hit.file === "notes.md" && hit.kind === "ambiguous" && hit.text === "old",
    );
    if (!original) throw new Error("ambiguous prose hit missing from scanner fixture");
    const duplicate = { ...original, end: original.end + 1 };
    const hits = [
      ...buildInput.hits.filter((hit) => hit.file !== "source.ts"),
      original,
      duplicate,
    ];
    const result = buildRestructureCommit({ ...buildInput, hits });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("duplicate occurrence key must remain unresolved");
    expect(result.report.stopped).toContainEqual(
      expect.objectContaining({
        reason: "unresolved",
        hits: expect.arrayContaining([
          expect.objectContaining({ file: "notes.md", offset: 0, kind: "ambiguous", text: "old" }),
        ]),
      }),
    );
  });
});

describe("issue #2237 producer no-op HEAD coordinates", () => {
  // L7 CANDIDATE-U-RCODEMOD-063: 先行する書き換えで長さが変わる file の no-op は、累積の byte 差で
  // HEAD 側の offset を導き、exact head の同じ bytes を指す。
  it("CANDIDATE-U-RCODEMOD-063: shifts no-op HEAD offsets by preceding rewrites in the same file", () => {
    const root = mkdtempSync(join(tmpdir(), "ut-tdd-restructure-noop-head-"));
    try {
      git(root, ["init", "--quiet"]);
      git(root, ["config", "user.name", "Fixture"]);
      git(root, ["config", "user.email", "fixture@example.invalid"]);
      mkdirSync(join(root, "old"), { recursive: true });
      writeFileSync(join(root, "old", "item.md"), "synthetic source\n", "utf8");
      writeFileSync(join(root, "shift.md"), "See [item](old/item.md) and the old dir.\n", "utf8");
      git(root, ["add", "old/item.md", "shift.md"]);
      git(root, ["commit", "--quiet", "-m", "head coordinate fixture"]);
      const baseCommit = git(root, ["rev-parse", "HEAD"]).toString("ascii").trim();
      const paths = ["old/item.md", "shift.md"];
      const baseEntries = paths.map((path) => ({
        mode: "100644",
        oid: git(root, ["rev-parse", `HEAD:${path}`])
          .toString("ascii")
          .trim(),
        path,
      }));
      const moves = [{ from: "old", to: "newer", kind: "dir" as const }];
      const scan = scanReferences({ repo: root, baseCommit, moves });
      const result = buildRestructureCommit({
        repo: root,
        baseCommit,
        codemodCommit: baseCommit,
        moveTablePath: "docs/governance/candidates/v4-roadmap/migration/noop-head.json",
        moveTableSha256: "c".repeat(64),
        moves,
        baseEntries,
        baseBlobs: new Map(
          baseEntries.map((entry) => [entry.oid, git(root, ["cat-file", "blob", entry.oid])]),
        ),
        hits: scan.hits,
        counts: scan.summary,
        resolutionTables: [],
        normalizePath: (path) => path.toLowerCase(),
        commitMessage: "noop head fixture",
        classifyOccurrence: classifyContractOccurrence,
      });

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(JSON.stringify(result.report.stopped));
      const head = git(root, ["show", `${result.commitOid}:shift.md`]);
      expect(head.toString("utf8")).toBe("See [item](newer/item.md) and the old dir.\n");
      const row = result.report.contract_classes.prose_bare.occurrences[0];
      expect(row).toMatchObject({
        file: "shift.md",
        offset: 32,
        text: "old",
        head_offset: 34,
        head_end: 37,
      });
      expect(head.subarray(row?.head_offset, row?.head_end).toString("utf8")).toBe("old");
      expect(row?.head_blob).toBe(
        git(root, ["rev-parse", `${result.commitOid}:shift.md`])
          .toString("ascii")
          .trim(),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("issue #2237 producer suffix exclusions and classifier loading", () => {
  let root = "";

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "ut-tdd-restructure-suffix-e3-"));
    git(root, ["init", "--quiet"]);
    git(root, ["config", "user.name", "Fixture"]);
    git(root, ["config", "user.email", "fixture@example.invalid"]);
    mkdirSync(join(root, "tests"), { recursive: true });
    writeFileSync(join(root, "tests", "keep.txt"), "synthetic\n", "utf8");
    writeFileSync(join(root, "notes.md"), "Run `git ls-files tests` here.\n", "utf8");
    writeFileSync(join(root, "other.md"), "Call `list(tests)` here.\n", "utf8");
    git(root, ["add", "tests/keep.txt", "notes.md", "other.md"]);
    git(root, ["commit", "--quiet", "-m", "suffix exclusion fixture"]);
  });

  afterAll(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  function buildFromRepo(): ReturnType<typeof buildRestructureCommit> {
    const baseCommit = git(root, ["rev-parse", "HEAD"]).toString("ascii").trim();
    const baseEntries = git(root, [
      "ls-tree",
      "-r",
      "--format=%(objectmode) %(objectname)\t%(path)",
      "HEAD",
    ])
      .toString("utf8")
      .trim()
      .split("\n")
      .map((line) => {
        const [meta = "", path = ""] = line.split("\t");
        const [mode = "", oid = ""] = meta.split(" ");
        return { mode, oid, path };
      });
    const moves = [{ from: "tests", to: "dev/tests", kind: "dir" as const }];
    const scan = scanReferences({ repo: root, baseCommit, moves });
    return buildRestructureCommit({
      repo: root,
      baseCommit,
      codemodCommit: baseCommit,
      moveTablePath: "docs/governance/candidates/v4-roadmap/migration/suffix-e3.json",
      moveTableSha256: "f".repeat(64),
      moves,
      baseEntries,
      baseBlobs: new Map(
        baseEntries.map((entry) => [entry.oid, git(root, ["cat-file", "blob", entry.oid])]),
      ),
      hits: scan.hits,
      counts: scan.summary,
      resolutionTables: [],
      normalizePath: (path) => path.toLowerCase(),
      commitMessage: "suffix exclusion fixture",
      classifyOccurrence: classifyContractOccurrence,
    });
  }

  // L7 CANDIDATE-U-RCODEMOD-063: command を含む code span (`git ls-files tests`) は (e3)、
  // 字句から文脈を決められない code span (`list(tests)`) は (e5) に数える。
  it("CANDIDATE-U-RCODEMOD-063: counts a command code span as e3 and an undetermined one as e5", () => {
    const result = buildFromRepo();
    const suffix = result.report.contract_classes.suffix_stable;

    expect(result.ok).toBe(false);
    expect(suffix.kept).toBe(0);
    expect(suffix.upper_bound).toBe(2);
    expect(suffix.excluded_counts).toMatchObject({ e1: 0, e3: 1, e5: 1 });
  });

  // L7 CANDIDATE-U-RCODEMOD-061: 分類器を読み込めないときは、分類なしで続けず明示の error で止め、
  // 報告も commit も作らない (fail-close)。
  it("CANDIDATE-U-RCODEMOD-061: refuses to run when the contract classifier cannot be loaded", async () => {
    const scriptUrl = pathToFileURL(
      join(process.cwd(), singleLogicalRoot(process.cwd(), "scripts"), "codemod-restructure.mjs"),
    ).href;
    const script = (await import(scriptUrl)) as {
      runCodemodWithClassifierLoad: (args: string[], load: { error?: unknown }) => unknown;
      ClassifierLoadError: new (...args: never[]) => Error;
    };
    const error = Object.assign(new Error("Cannot find package 'marked'"), {
      code: "ERR_MODULE_NOT_FOUND",
    });
    const before = git(root, ["count-objects", "-v"]).toString("utf8");

    expect(() => script.runCodemodWithClassifierLoad([], { error })).toThrow(
      "contract classifier could not be loaded: ERR_MODULE_NOT_FOUND: Cannot find package 'marked'",
    );
    expect(() => script.runCodemodWithClassifierLoad([], {})).toThrow(script.ClassifierLoadError);
    expect(git(root, ["count-objects", "-v"]).toString("utf8")).toBe(before);
  });
});
