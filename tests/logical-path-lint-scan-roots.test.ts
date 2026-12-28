import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { analyzeWindowsHide, loadWindowsHideInput } from "../src/doctor/windows-hide.ts";
import { checkAcceptanceHumanStep } from "../src/lint/acceptance-human-step.ts";
import { loadCodingRuleDocs } from "../src/lint/coding-rules.ts";
import { loadDddTddInputs } from "../src/lint/ddd-tdd-rules.ts";
import { loadDependencyDriftInput } from "../src/lint/dependency-drift.ts";
import { listErasableSyntaxTargets } from "../src/lint/erasable-syntax.ts";
import { loadImportSpecifierInput } from "../src/lint/import-specifier.ts";
import {
  analyzeRuntimePortability,
  loadRuntimePortabilityDocs,
} from "../src/lint/runtime-portability.ts";
import { removeTestTree } from "./support/temp-tree.ts";

// Issue #2868 logical-path-roots.md §3・§4。走査の root を定数で持つ検査が、移動前の本体、移動後の本体、
// 導入先の 3 つで同じ対象を読むことを確かめる。path は区切りを分けて組み立てる
// (再編の変換が文字列を書き換えても、旧・新の両配置を表せるようにする)。
const DEV = ["dev", ""].join("/");
const at = (...segments: string[]): string => segments.join("/");
const TEST = at("tests", "a.test.ts");
const SETUP = at("tests", "setup.ts");
const TOOL = at("scripts", "tool.ts");
const SHELL = at("scripts", "x.sh");
const CONFIG = "vitest.config.ts";
const L12 = at("docs", "test-design", "harness", "L12-x.md");
const STRAY = at("dev", "tests", "stray.test.ts");

type Files = Record<string, string>;
type Layout = "old" | "moved" | "consumer";

/** 移動後の本体の置き場。それ以外は論理名のまま。 */
const place = (layout: Layout, path: string): string => {
  if (layout !== "moved") return path;
  if (path === L12)
    return at("dev", "docs", "test-design", "harness", "L12-acceptance", "L12-x.md");
  const moves = [at("tests", ""), at("scripts", "")].some((root) => path.startsWith(root));
  return moves || path === CONFIG ? `${DEV}${path}` : path;
};

function fixture(layout: Layout): Files {
  const table = [
    "| AT ID | 手順 | 機械検証 |",
    "|---|---|---|",
    "| AT-X-1 | `ut-tdd status` を実行する | `ut-tdd status` |",
    `| AT-X-2 | \`ut-tdd status\` を実行する | \`${place(layout, TEST)}\` |`,
    "",
  ].join("\n");
  // entry の最初の import は wrapper。相対 path は置き場の深さで変わる。
  const up = layout === "moved" ? "../../" : "../";
  const wrapper = `import "${up}src/runtime/windows-hide.ts";\n`;
  const logical: Files = {
    [at("src", "a.ts")]: "export const a = 1;\n",
    [at("src", "cli.ts")]: 'import "./runtime/windows-hide.ts";\n',
    [at("src", "runtime", "windows-hide.ts")]: "export {};\n",
    [at(".claude", "hooks", "h.ts")]: 'import "../../src/runtime/windows-hide.ts";\n',
    [TEST]: "// AT-X-1 AT-X-2\n",
    [SETUP]: wrapper,
    [TOOL]: `${wrapper}import "node:child_process";\n`,
    [SHELL]: "echo x\n",
    [CONFIG]: `export default { test: { setupFiles: ["${place(layout, SETUP)}"] } };\n`,
    [L12]: table,
  };
  const files = Object.fromEntries(
    Object.entries(logical).map(([path, text]) => [place(layout, path), text]),
  );
  const mark = layout === "consumer" ? {} : { utTdd: { artifactProfile: "source" } };
  return { ...files, "package.json": JSON.stringify(mark) };
}

let scratch = "";
beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "logpath-lint-"));
});
afterAll(() => removeTestTree(scratch));

function tree(files: Files): string {
  const root = mkdtempSync(join(scratch, "tree-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text, "utf8");
  }
  return root;
}

const LAYOUTS: Layout[] = ["old", "moved", "consumer"];
const logicalOf = (path: string): string => (path.startsWith(DEV) ? path.slice(DEV.length) : path);
const under = (paths: string[], ...roots: string[]): string[] =>
  paths
    .map(logicalOf)
    .filter((path) => roots.some((root) => path.startsWith(at(root, ""))))
    .sort();

const loaders: [string, (root: string) => string[], string[]][] = [
  [
    "import-specifier",
    (root) => loadImportSpecifierInput(root).docs.map((doc) => doc.path),
    [SETUP, TEST, TOOL],
  ],
  ["erasable-syntax", listErasableSyntaxTargets, [SETUP, TEST, TOOL]],
  [
    "windows-hide",
    (root) => loadWindowsHideInput(root).sources.map((source) => source.path),
    [SETUP, TEST, TOOL],
  ],
  [
    "runtime-portability",
    (root) => loadRuntimePortabilityDocs(root).map((doc) => doc.path),
    [SETUP, TEST, TOOL, SHELL],
  ],
  [
    "dependency-drift",
    (root) => loadDependencyDriftInput(root).testDocs.map((doc) => doc.path),
    [SETUP, TEST],
  ],
  ["coding-rules", (root) => loadCodingRuleDocs(root).map((doc) => doc.path), [SETUP, TEST]],
  ["ddd-tdd-rules", (root) => loadDddTddInputs(root).docs.map((doc) => doc.path), [SETUP, TEST]],
];

describe("走査の root を定数で持つ検査", () => {
  it.each(loaders)("%s は 3 つの配置で同じ対象を読む", (_name, load, expected) => {
    for (const layout of LAYOUTS) {
      const found = load(tree(fixture(layout)));
      expect(under(found, "tests", "scripts"), layout).toEqual([...expected].sort());
      // 違反と一覧に出す path は、実際の配置にする。
      for (const path of expected) expect(found, layout).toContain(place(layout, path));
    }
  });

  it("導入先は偶然ある dev/tests を読まない", () => {
    const root = tree({ ...fixture("consumer"), [STRAY]: "export {};\n" });
    for (const [name, load] of loaders) expect(load(root), name).not.toContain(STRAY);
  });

  it("本体で走査の root が無ければ失敗する", () => {
    const root = tree({ "package.json": fixture("old")["package.json"] as string });
    for (const load of [listErasableSyntaxTargets, loadCodingRuleDocs]) {
      expect(() => load(root)).toThrow("logical_root_missing");
    }
  });

  it("windows-hide の entry は 3 つの配置で同じ数になる", () => {
    for (const layout of LAYOUTS) {
      const result = analyzeWindowsHide(loadWindowsHideInput(tree(fixture(layout))));
      expect(result.messages.at(-1), layout).toBe("checked=7 entries=4 falses=0 violations=0");
    }
  });

  it("runtime-portability の scripts の違反は 3 つの配置で残る", () => {
    for (const layout of LAYOUTS) {
      const docs = loadRuntimePortabilityDocs(tree(fixture(layout)));
      const unapproved = analyzeRuntimePortability(docs)
        .violations.filter((violation) => violation.rule === "script-wrapper-unapproved")
        .map((violation) => violation.path)
        .sort();
      expect(unapproved, layout).toEqual([place(layout, TOOL), place(layout, SHELL)].sort());
    }
  });

  it("acceptance-human-step は 3 つの配置で tests の引用を読む", () => {
    for (const layout of LAYOUTS) {
      expect(checkAcceptanceHumanStep(tree(fixture(layout))).violations, layout).toEqual([]);
    }
  });

  // git ls-files の経路と、git が無い環境の走査の両方を確かめる。
  const sources: [string, (root: string) => void][] = [
    ["git", (root) => void execFileSync("git", ["init", "-q"], { cwd: root })],
    ["walk", () => {}],
  ];

  it.each(sources)("runtime-portability (%s) は本体の論理名の重複で失敗する", (_source, init) => {
    for (const path of [TEST, TOOL]) {
      // 内容が同じでも、旧・新の両方にあれば例外にする。
      const files = { ...fixture("old"), [place("moved", path)]: fixture("old")[path] as string };
      const root = tree(files);
      init(root);
      expect(() => loadRuntimePortabilityDocs(root), path).toThrow("logical_root_duplicate");
    }
  });

  it.each(
    sources,
  )("runtime-portability (%s) は本体の root が 0 件なら失敗する", (_source, init) => {
    for (const name of ["tests", "scripts"]) {
      const files = Object.entries(fixture("old")).filter(
        ([path]) => !path.startsWith(at(name, "")),
      );
      const absent = tree(Object.fromEntries(files));
      const empty = tree(Object.fromEntries(files));
      mkdirSync(join(empty, name));
      for (const root of [absent, empty]) {
        init(root);
        expect(() => loadRuntimePortabilityDocs(root), name).toThrow("logical_root_");
      }
    }
  });

  it("ほかの検査も本体の重複と tests の不在・空で失敗する", () => {
    const duplicated = tree({ ...fixture("old"), [place("moved", TEST)]: "// AT-X-1\n" });
    const files = Object.entries(fixture("old")).filter(
      ([path]) => !path.startsWith(at("tests", "")),
    );
    const absent = tree(Object.fromEntries(files));
    const empty = tree(Object.fromEntries(files));
    mkdirSync(join(empty, "tests"));
    const others = loaders.filter(([name]) => name !== "runtime-portability");
    for (const [name, load] of others) {
      for (const root of [duplicated, absent, empty]) {
        expect(() => load(root), name).toThrow("logical_root_");
      }
    }
    for (const root of [duplicated, absent, empty]) {
      expect(() => checkAcceptanceHumanStep(root)).toThrow("logical_root_");
    }
  });

  it("runtime-portability の package.json の照合は論理名と移動後の表記の両方で成り立つ", () => {
    for (const prefix of ["", DEV]) {
      const script = (...names: string[]): string =>
        ["node", ...names.map((name) => `${prefix}${name}`)].join(" ");
      const runner = at("scripts", "run-vitest-snapshot.ts");
      const lane = (...names: string[]): string =>
        `${script(runner)} ${names.map((name) => `${prefix}${at("tests", name)}`).join(" ")}`;
      const scripts = {
        build: script(at("scripts", "build-node.mjs")),
        test: script(runner),
        "test:fast": `${script(runner)} --exclude ${prefix}${at("tests", "projection-writer.test.ts")} --exclude ${prefix}${at("tests", "cli-surface.test.ts")}`,
        "test:db": lane("db-projection-ingestion.test.ts", "projection-writer.test.ts"),
        "test:cli": lane("cli-surface.test.ts", "runtime-hook-entrypoints.test.ts"),
        "test:node-fallback": lane("state-db.test.ts", "runtime-portability.test.ts"),
      };
      const { violations } = analyzeRuntimePortability([
        { path: "package.json", text: JSON.stringify({ scripts }) },
      ]);
      const rules = violations.map((violation) => violation.rule);
      expect(
        rules.filter((rule) => /compiled-build|vitest|lane|fallback/.test(rule)),
        prefix,
      ).toEqual([]);
    }
  });

  it("runtime-portability は runner の path の終端まで照合する", () => {
    const rules = (test: string): string[] =>
      analyzeRuntimePortability([
        { path: "package.json", text: JSON.stringify({ scripts: { test } }) },
      ]).violations.map((violation) => violation.rule);
    for (const prefix of ["", DEV]) {
      const runner = `${prefix}${at("scripts", "run-vitest-snapshot.ts")}`;
      const lanes = at("tests", "state-db.test.ts");
      for (const test of [
        `node ${runner}`,
        `node ${runner} ${lanes}`,
        `node "${runner}" && echo`,
      ]) {
        expect(rules(test), test).not.toContain("package-missing-vitest-full-suite");
      }
      for (const test of [
        `node ${runner}DISABLED ${lanes}`,
        `node ${runner}.bak`,
        `node my${runner} ${lanes}`,
      ]) {
        expect(rules(test), test).toContain("package-missing-vitest-full-suite");
      }
    }
  });
});
