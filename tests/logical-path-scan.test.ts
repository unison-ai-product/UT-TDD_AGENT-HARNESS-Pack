import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runQualityAudit } from "../src/audit/quality.ts";
import { baselineGates } from "../src/feedback/baseline-conflict.ts";
import { checkDesignProtection } from "../src/github/design-protection.ts";
import { SystemGitCommandPort } from "../src/github/git-diff.ts";
import { defaultIncludes } from "../src/lint/autofix-io.ts";
import { CODE_SIZE_BASELINE_PATH } from "../src/lint/code-size.ts";
import {
  checkCodeSize,
  loadCodeSizeSources,
  syncCodeSizeBaseline,
} from "../src/lint/code-size-inputs.ts";
import { checkDocSplit, DOC_SPLIT_BASELINE_PATH } from "../src/lint/doc-split-inputs.ts";
import { collectOracleIds, oracleTestTraceMessages } from "../src/lint/oracle-test-trace.ts";
import { PRIVACY_SCAN_BASELINE_PATH } from "../src/lint/privacy-scan.ts";
import { loadPreviousPrivacyBaseline } from "../src/lint/privacy-scan-inputs.ts";
import {
  analyzeProposalDocumentCoverage,
  loadProposalDocumentCoverageLintInput,
} from "../src/lint/proposal-document-coverage.ts";
import { placedAuthoringSourcePath } from "../src/shared/design-root.ts";
import { placedDocId } from "../src/shared/dual-root-docs.ts";
import { classifyProposalDocumentCoverage } from "../src/task/classify.ts";
import { removeTestTree } from "./support/temp-tree.ts";

// Issue #2868 logical-path-roots.md §4・§5。一時の repo だけを使う。
// path は区切りを分けて組み立てる。再編の変換が文字列を書き換えても、旧・新の両配置を表せるようにする。
const DEV = ["dev", ""].join("/");
const at = (...segments: string[]): string => segments.join("/");
const sides = (path: string): { old: string; moved: string } => {
  const old = path.startsWith(DEV) ? path.slice(DEV.length) : path;
  return { old, moved: `${DEV}${old}` };
};

type Files = Record<string, string>;
const SOURCE_MARK = JSON.stringify({ utTdd: { artifactProfile: "source" } });
const harness = (files: Files): Files => ({ "package.json": SOURCE_MARK, ...files });
let scratch = "";

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "logpath-scan-"));
});
afterAll(() => removeTestTree(scratch));

function git(root: string, ...args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true,
  });
}

function writeFiles(root: string, files: Files): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text, "utf8");
  }
}

function tree(files: Files): string {
  const root = mkdtempSync(join(scratch, "tree-"));
  writeFiles(root, files);
  return root;
}

function commit(root: string, message: string): string {
  git(root, "add", "-A");
  git(root, "commit", "--allow-empty", "-m", message);
  return git(root, "rev-parse", "HEAD").trim();
}

/** base を origin/main にし、head を作業木に置いて commit した repo。 */
function repo(base: Files, head: Files = base) {
  const root = tree({ "keep.txt": "keep\n", ...base });
  git(root, "init", "-b", "main");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "user.name", "Logpath Test");
  git(root, "config", "core.autocrlf", "false");
  const baseSha = commit(root, "base");
  git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
  for (const path of Object.keys(base)) rmSync(join(root, path));
  writeFiles(root, head);
  return { root, baseSha, headSha: commit(root, "head") };
}

const lines = (count: number): string => "export {};\n".repeat(count);
const kinds = (findings: readonly { kind: string }[]): string[] =>
  findings.map((finding) => finding.kind);

const test = sides(at("tests", "a.test.ts"));
const stray = at("dev", "tests", "stray.test.ts");
const citing = 'it("U-LOGFIX-001 cites", () => {});\n';
const oldTree = (): string => tree(harness({ [test.old]: citing }));
const movedTree = (): string => tree(harness({ [test.moved]: citing }));
const consumerTree = (): string => tree({ [test.old]: citing });
const strayTree = (): string => tree({ [test.old]: citing, [stray]: citing });

describe("tests の走査", () => {
  const scanned = (root: string) =>
    loadCodeSizeSources(root)
      .sources.map((source) => source.path)
      .filter((path) => path.endsWith(".test.ts"));

  it("CANDIDATE-U-LOGPATH-010 code-size は旧・新・導入先で同じ論理名の集合を読む", () => {
    for (const root of [oldTree(), movedTree(), consumerTree(), strayTree()]) {
      expect(scanned(root)).toEqual([test.old]);
    }
    // 導入先の oracle の収集も、偶然ある新配置の tests を読まない。
    expect(collectOracleIds(strayTree()).citationSites.map((site) => site.path)).toEqual([
      test.old,
    ]);
  });

  it("CANDIDATE-U-LOGPATH-011 本体で tests が無ければ code-size は失敗する", () => {
    const result = checkCodeSize(repo(harness({ [at("src", "a.ts")]: lines(1) })).root);
    expect(result.ok).toBe(false);
    expect(result.messages).toContain("tests:code-size-input-unreadable:read-failed");
  });

  it("CANDIDATE-U-LOGPATH-014 oracle の収集は実際の path で同じ ID を返す", () => {
    for (const [root, path] of [
      [oldTree(), test.old],
      [movedTree(), test.moved],
      [consumerTree(), test.old],
    ]) {
      const collected = collectOracleIds(root as string);
      expect([...collected.referenced]).toEqual(["U-LOGFIX-001"]);
      expect(collected.citationSites.map((site) => site.path)).toEqual([path]);
    }
  });

  it("CANDIDATE-U-LOGPATH-015 oracle の走査の失敗を空の集合にしない", () => {
    expect(() => collectOracleIds(tree(harness({})))).toThrow("logical_root_missing");
    const removed = tree(harness({ [test.moved]: 'it("no id", () => {});\n' }));
    expect([...collectOracleIds(removed).referenced]).toEqual([]);
  });

  it("CANDIDATE-U-LOGPATH-016 autofix の既定の対象は実在する root から作る", () => {
    const src = at("src", "**", "*.ts");
    expect(defaultIncludes(movedTree())).toEqual([
      src,
      `${test.moved.replace("a.test.ts", "")}**/*.ts`,
    ]);
    for (const root of [consumerTree(), strayTree()]) {
      expect(defaultIncludes(root)).toEqual([src, `${test.old.replace("a.test.ts", "")}**/*.ts`]);
    }
  });

  it("CANDIDATE-U-LOGPATH-022 audit quality は本体の移動先の tests も除く", () => {
    const marked = "// TODO\n";
    // audit quality の拡張子の判定は `.test.ts` を対象にしないので、tests の下の普通の file で確かめる。
    const helper = sides(at("tests", "helper.ts"));
    const strayHelper = at("dev", "tests", "stray.ts");
    const found = (files: Files) =>
      runQualityAudit(tree(files), { includeTests: false }).findings.map((finding) => finding.path);
    expect(found(harness({ [helper.moved]: marked }))).toEqual([]);
    expect(found(harness({ [helper.old]: marked }))).toEqual([]);
    expect(found({ [helper.old]: marked })).toEqual([]);
    expect(found({ [helper.old]: marked, [strayHelper]: marked })).toEqual([strayHelper]);
  });
});

describe("code-size の照合", () => {
  const baselinePath = sides(CODE_SIZE_BASELINE_PATH);
  const rows = (entries: Record<string, number>): string =>
    JSON.stringify(
      Object.fromEntries(
        Object.entries(entries).map(([path, count]) => [
          path,
          { lines: count, functionExcess: null },
        ]),
      ),
    );
  const base = harness({
    [test.old]: lines(600),
    [baselinePath.old]: rows({ [test.old]: 600 }),
  });
  const moved = (baseline: string, count = 600): Files =>
    harness({ [test.moved]: lines(count), [baselinePath.moved]: baseline });
  const run = (head: Files) => kinds(checkCodeSize(repo(base, head).root).findings);

  it("CANDIDATE-U-LOGPATH-012 移動だけなら key が旧でも新でも違反にしない", () => {
    expect(run(moved(rows({ [test.old]: 600 })))).toEqual([]);
    expect(run(moved(rows({ [test.moved]: 600 })))).toEqual([]);
  });

  it("CANDIDATE-U-LOGPATH-013 移動と同時の引き上げと行の重複は違反にする", () => {
    expect(run(moved(rows({ [test.moved]: 610 }), 610))).toContain("code-size-baseline-grown");
    expect(run(moved(rows({ [test.old]: 600, [test.moved]: 600 })))).toContain(
      "code-size-baseline-base-unreadable",
    );
  });

  it("CANDIDATE-U-LOGPATH-012 配置の移動だけなら sync は成功し、減った行は縮小する", () => {
    const sync = (count: number) =>
      syncCodeSizeBaseline(repo(base, moved(rows({ [test.old]: 600 }), count)).root);
    expect(sync(600)).toMatchObject({ ok: true, changes: [], untouched: [] });
    expect(sync(550)).toMatchObject({
      ok: true,
      changes: [{ path: test.old, kind: "shrunk" }],
      untouched: [],
    });
    // 論理名が変わる rename は、従来どおり自動で書き換えない。
    const renamed = sides(at("tests", "b.test.ts"));
    const head = harness({
      [renamed.moved]: lines(600),
      [baselinePath.moved]: rows({ [test.old]: 600 }),
    });
    expect(syncCodeSizeBaseline(repo(base, head).root)).toMatchObject({
      ok: false,
      untouched: [renamed.old, test.old].sort(),
    });
  });

  it("CANDIDATE-U-LOGPATH-024 code-size の案内は実在する配置を示す", () => {
    const long = Array.from({ length: 600 }, (_, i) => `const v${i} = ${i};\n`).join("");
    for (const [files, path] of [
      [harness({ [test.moved]: long }), test.moved],
      [{ [test.old]: long }, test.old],
    ]) {
      const messages = checkCodeSize(repo(files as Files).root).messages.join("\n");
      expect(messages).toContain(`${path}:code-size-required`);
      expect(messages).toContain(`を ${(path as string).replace("a.test.ts", "")}`);
    }
  });

  it("CANDIDATE-U-LOGPATH-024 oracle の案内は実在する正本の path を示す", () => {
    const source = at("docs", "test-design", "harness", "L7-unit-test-design.md");
    const result = {
      orphans: ["U-LOGFIX-002"],
      duplicates: [],
      staleDuplicateBaseline: [],
      undeclaredCitations: [],
      staleCitationBaseline: [],
      layerMirror: { ok: true, violations: [], staleBaseline: [] },
      ok: false,
    } as unknown as Parameters<typeof oracleTestTraceMessages>[0];
    for (const [root, path] of [
      [tree(harness({ [placedDocId(source)]: "x\n" })), placedDocId(source)],
      [tree({ [source]: "x\n" }), source],
    ]) {
      expect(oracleTestTraceMessages(result, root as string)[0]).toContain(`正本: ${path} `);
    }
  });
});

describe("作業木の baseline", () => {
  const doc = at("docs", "design", "harness", "L5-detailed-design", "big.md");
  const cases = [
    { name: "旧", code: [CODE_SIZE_BASELINE_PATH], mark: true, moved: false },
    { name: "新", code: [CODE_SIZE_BASELINE_PATH], mark: true, moved: true },
    { name: "導入先", code: [CODE_SIZE_BASELINE_PATH], mark: false, moved: false },
  ];
  const place = (path: string, moved: boolean) => (moved ? sides(path).moved : sides(path).old);
  const codeBaseline = JSON.stringify({ "src/a.ts": { lines: 700, functionExcess: null } });
  const docBaseline = (path: string) =>
    JSON.stringify({ [path]: { lines: 1300, responsibilities: null } });
  const common = { [at("src", "a.ts")]: lines(600), [test.old]: lines(1) };

  it("CANDIDATE-U-LOGPATH-017 3 つの baseline を旧・新・導入先で読む", () => {
    for (const { mark, moved } of cases) {
      const docPath = place(doc, moved);
      const files: Files = {
        ...common,
        [place(CODE_SIZE_BASELINE_PATH, moved)]: codeBaseline,
        [docPath]: "x\n".repeat(1300),
        [place(DOC_SPLIT_BASELINE_PATH, moved)]: docBaseline(docPath),
        [place(PRIVACY_SCAN_BASELINE_PATH, moved)]: "[]\n",
      };
      const { root } = repo(mark ? harness(files) : files);
      expect(syncCodeSizeBaseline(root, true).changes).toEqual([
        { path: "src/a.ts", kind: "shrunk" },
      ]);
      expect(checkDocSplit(root).findings).toEqual([]);
      expect(loadPreviousPrivacyBaseline(root)).toEqual({ kind: "found", baseline: [] });
    }
  });

  it("CANDIDATE-U-LOGPATH-018 両方にある baseline を空として続けない", () => {
    const both = (path: string, text: string): Files => ({
      [sides(path).old]: text,
      [sides(path).moved]: text,
    });
    const { root } = repo(
      harness({
        ...common,
        ...both(CODE_SIZE_BASELINE_PATH, codeBaseline),
        ...both(DOC_SPLIT_BASELINE_PATH, "{}\n"),
        ...both(PRIVACY_SCAN_BASELINE_PATH, "[]\n"),
      }),
    );
    expect(syncCodeSizeBaseline(root, true).ok).toBe(false);
    expect(kinds(checkDocSplit(root).findings)).toContain("doc-split-input-unreadable");
    expect(loadPreviousPrivacyBaseline(root)).toEqual({ kind: "unreadable" });
  });
});

describe("導入先は論理名だけを読む", () => {
  const moved = (path: string) => sides(path).moved;
  const old = (path: string) => sides(path).old;

  it("CANDIDATE-U-LOGPATH-017 作業木の baseline は新配置の copy があっても論理名を読む", () => {
    const doc = old(at("docs", "design", "harness", "L5-detailed-design", "big.md"));
    const baseline = (count: number) =>
      JSON.stringify({ "src/a.ts": { lines: count, functionExcess: null } });
    const { root } = repo({
      [at("src", "a.ts")]: lines(600),
      [old(CODE_SIZE_BASELINE_PATH)]: baseline(700),
      [moved(CODE_SIZE_BASELINE_PATH)]: "{",
      [doc]: "x\n".repeat(1300),
      [old(DOC_SPLIT_BASELINE_PATH)]: JSON.stringify({
        [doc]: { lines: 1300, responsibilities: null },
      }),
      [moved(DOC_SPLIT_BASELINE_PATH)]: "{",
    });
    expect(syncCodeSizeBaseline(root, true).changes).toEqual([
      { path: "src/a.ts", kind: "shrunk" },
    ]);
    expect(kinds(checkDocSplit(root).findings)).not.toContain("doc-split-input-unreadable");
  });

  it("CANDIDATE-U-LOGPATH-023 移動先にしか無い文書は導入先では実在しない", () => {
    const empty = analyzeProposalDocumentCoverage(
      loadProposalDocumentCoverageLintInput(tree({}), classifyProposalDocumentCoverage),
    ).violations.filter((item) => item.kind === "missing-required-doc");
    const placedOnly = Object.fromEntries(
      empty.flatMap((item) => {
        const placed = item.path ? placedAuthoringSourcePath(item.path) : null;
        return placed && placed !== item.path ? [[placed, "x\n"]] : [];
      }),
    );
    expect(Object.keys(placedOnly).length).toBeGreaterThan(0);
    const after = analyzeProposalDocumentCoverage(
      loadProposalDocumentCoverageLintInput(tree(placedOnly), classifyProposalDocumentCoverage),
    ).violations.filter((item) => item.kind === "missing-required-doc");
    expect(after).toEqual(empty);
  });

  it("CANDIDATE-U-LOGPATH-010 merge の preview の展開範囲は導入先では変えない", () => {
    const gates = baselineGates(consumerTree());
    const sparse = (name: string) => gates.find((gate) => gate.name === name)?.sparsePaths ?? [];
    expect(sparse("code-size")).toEqual([
      at("src", ""),
      old(at("tests", "")),
      CODE_SIZE_BASELINE_PATH,
    ]);
    expect(sparse("doc-split")).not.toContain("package.json");
    expect(sparse("doc-split")).toContain(DOC_SPLIT_BASELINE_PATH);
  });
});

describe("設計書保護の判定 path", () => {
  const design = at("docs", "design", "harness", "x.md");
  const script = sides(at("scripts", "x.mjs"));
  const check = (base: Files, head: Files) => {
    const made = repo(base, head);
    return checkDesignProtection({
      baseRef: made.baseSha,
      headRef: made.headSha,
      git: new SystemGitCommandPort(made.root),
    });
  };

  it("CANDIDATE-U-LOGPATH-019 本体の印を外しても dev/scripts の変更は実装 PR になる", () => {
    for (const path of [script.old, script.moved]) {
      const result = check(harness({ [path]: "1\n", [design]: "before\n" }), {
        "package.json": "{}",
        [path]: "2\n",
        [design]: "after\n",
      });
      expect(result.classification).toBe("implementation");
      expect(result.violations.map((violation) => violation.code)).toEqual(["protected-modified"]);
    }
  });

  it("CANDIDATE-U-LOGPATH-020 scripts から dev/scripts への rename は判定 path の外にしない", () => {
    const body = "export const value = 1;\n".repeat(20);
    const codes = (from: string, to: string) =>
      check({ [from]: body }, { [to]: body }).violations.map((violation) => violation.code);
    expect(codes(script.old, script.moved)).toEqual([]);
    expect(codes(script.moved, at("tools", "x.mjs"))).toEqual(["implementation-moved-out"]);
  });
});

describe("task classify の文書 path", () => {
  const scenarioDocs = (): string[] => {
    const empty = analyzeProposalDocumentCoverage(
      loadProposalDocumentCoverageLintInput(tree({}), classifyProposalDocumentCoverage),
    );
    return [...new Set(empty.violations.flatMap((item) => (item.path ? [item.path] : [])))];
  };
  const missing = (files: Files) =>
    analyzeProposalDocumentCoverage(
      loadProposalDocumentCoverageLintInput(tree(files), classifyProposalDocumentCoverage),
    ).violations.filter((item) => item.kind === "missing-required-doc");

  it("CANDIDATE-U-LOGPATH-023 旧・新の配置で実在を確かめ、1 件の欠落は見落とさない", () => {
    const docs = scenarioDocs();
    expect(docs.length).toBeGreaterThan(0);
    const oldFiles = Object.fromEntries(docs.map((path) => [path, "x\n"]));
    const movedFiles = Object.fromEntries(
      docs.map((path) => [placedAuthoringSourcePath(path) ?? path, "x\n"]),
    );
    expect(missing(harness(oldFiles))).toEqual([]);
    expect(missing(harness(movedFiles))).toEqual([]);
    const [dropped, ...rest] = Object.keys(movedFiles).reverse();
    const partial = Object.fromEntries(rest.map((path) => [path, "x\n"]));
    const removed = missing(harness(partial));
    expect(new Set(removed.map((item) => item.path)).size, dropped).toBe(1);
  });
});
