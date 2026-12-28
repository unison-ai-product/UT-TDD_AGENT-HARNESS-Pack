/**
 * issue #2067 Red: 受入文書の検査 `acceptance-human-step` (FR-085 / AC-101 (c))。
 * 契約: dev/docs/design/harness/L6-function-design/human-free-acceptance.md §7
 * test-design: dev/docs/test-design/harness/L7-unit/L7-human-free-acceptance-test-design.md の
 * CANDIDATE-U-HFACC-001〜007。
 *
 * 実装 (Green) の PR で `it.fails` を `it` に戻す。実装が無い間は、各 oracle の最初の assertion
 * (関数が存在すること) で赤になる。fixture の健全性は、実装に依存しない通常テストで先に確かめる。
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  SOURCE_DOC_LANE_OUTPUT_IDS,
  TOOLCHAIN_DOCTOR_OUTPUT_IDS,
} from "../src/doctor/profiles.ts";
import { analyzeArtifacts } from "../src/lint/readability.ts";
import { resolveVModelRoots } from "../src/shared/design-root.ts";
import { listRootFiles } from "../src/shared/dual-root-docs.ts";
import { logicalName } from "../src/shared/logical-scan.ts";
import { loadIfPresent, moduleLoadState } from "./support/human-free-acceptance-fixtures.ts";
import { headSnapshotRoot } from "./support/workspace-roots.ts";

type Violation = { path: string; line: number; rule: string; text: string };
type Result = { ok: boolean; violations: Violation[] };
type Doc = { path: string; text: string };
type Lint = {
  analyzeAcceptanceHumanSteps?: (docs: Doc[]) => Result;
  checkAcceptanceHumanStep?: (repoRoot: string) => Result;
};

const MODULE_PATH = "src/lint/acceptance-human-step.ts";
const loadModule = () => import("../src/lint/acceptance-human-step.ts");
const CHECK_ID = "acceptance-human-step";
const snapshotRoot = headSnapshotRoot();
/** snapshot の test-design root の下 (再帰) の L12 文書。移動後は層 dir の下に入る (#2876)。 */
const snapshotL12Docs = (): string[] =>
  listRootFiles(snapshotRoot, resolveVModelRoots(snapshotRoot).testDesignRoot, /^L12-.*\.md$/);
const tempRoots: string[] = [];

afterAll(() => {
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true });
});

async function loadLint(): Promise<Lint> {
  return await loadIfPresent<Lint>(MODULE_PATH, loadModule);
}

async function analyze(docs: Doc[]): Promise<Result> {
  const lint = await loadLint();
  expect(lint.analyzeAcceptanceHumanSteps).toBeTypeOf("function");
  return (lint.analyzeAcceptanceHumanSteps as (docs: Doc[]) => Result)(docs);
}

async function check(repoRoot: string): Promise<Result> {
  const lint = await loadLint();
  expect(lint.checkAcceptanceHumanStep).toBeTypeOf("function");
  return (lint.checkAcceptanceHumanStep as (repoRoot: string) => Result)(repoRoot);
}

function lineOf(text: string, needle: string): number {
  const index = text.split("\n").findIndex((line) => line.includes(needle));
  if (index < 0) throw new Error(`fixture line not found: ${needle}`);
  return index + 1;
}

function rulesAt(result: Result, line: number): string[] {
  return result.violations
    .filter((violation) => violation.line === line)
    .map((violation) => violation.rule)
    .sort();
}

const L12_PATH = "docs/test-design/harness/L12-x.md";

// L7 §2.1 の fixture。H1: 例外節の外の人の操作の記述 3 件 (表のセル 1、地の文 2)。
// 表は AT の表ではない (見出しに AT ID が無い) ので、構造検査の違反は混ざらない。
const H1 = [
  "# 受入 fixture",
  "",
  "| 項目 | 内容 |",
  "|---|---|",
  "| 手順 | 人が操作する |",
  "",
  "手動で確認する。",
  "",
  "PO が実機を操作する。",
  "",
].join("\n");

// H2: 同じ記述が、`## 未検証の確認` の節の中で、未検証と理由を持つ。
const H2 = [
  "# 受入 fixture",
  "",
  "## 未検証の確認",
  "",
  "- 未検証 (#2023): 人が操作する。",
  "- 未検証 (#2023): 手動で確認する。",
  "- 未検証 (#2023): PO が実機を操作する。",
  "",
].join("\n");

// H3: 否定の形だけを含む。
const H3 = ["# 受入 fixture", "", "人の操作を要しない。人の操作なしで完了する。", ""].join("\n");

const CITED_004 = ["AT-R2", "AT-R3", "AT-R4", "AT-R9", "AT-R10", "AT-R12", "AT-R13"];

/** 004 の fixture の repo。作成と健全性は precondition の通常テストでも確かめる。 */
// 一時 repo は導入先の形なので、test file は論理名で置く。
const OK_TEST = logicalName("dev/tests/ok.test.ts");
const MISSING_TEST = logicalName("dev/tests/missing.test.ts");

function buildRepo004(): { root: string; doc: string } {
  const root = mkdtempSync(join(tmpdir(), "hfacc-004-"));
  tempRoots.push(root);
  mkdirSync(dirname(join(root, OK_TEST)), { recursive: true });
  mkdirSync(join(root, ".github/workflows"), { recursive: true });
  mkdirSync(join(root, "docs/test-design/harness"), { recursive: true });
  writeFileSync(
    join(root, OK_TEST),
    `// ${CITED_004.join(" ")}\nimport { it, expect } from "vitest";\nit("ok", () => expect(1).toBe(1));\n`,
  );
  writeFileSync(
    join(root, ".github/workflows/ci.yml"),
    "name: ci\non: [push]\njobs:\n  harness-check:\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n",
  );
  writeFileSync(
    join(root, "docs/test-design/harness/L7-x.md"),
    "# L7 x\n\n| ID | 内容 |\n|---|---|\n| `CANDIDATE-U-X-001` | AT-R9 を検証する |\n",
  );
  const doc = [
    "# 受入 fixture",
    "",
    "| AT-ID | 手順 | 機械検証 |",
    "|---|---|---|",
    "| AT-R1 | 状態を取得する | |",
    `| AT-R2 | \`ut-tdd status\` を実行する | \`${OK_TEST}\` |`,
    "| AT-R6 | 担当者が画面のボタンをクリックする | 目視 |",
    "| AT-R7 | 状態を取得する | 確認する |",
    `| AT-R8 | 状態を取得する | \`${MISSING_TEST}\` |`,
    "| AT-R9 | `ut-tdd status` を実行する | `CANDIDATE-U-X-001` `harness-check` |",
    "| AT-R10 | 画面で承認ボタンを押す | `ut-tdd status` |",
    `| AT-R11 | 状態を取得する | \`${OK_TEST}\` |`,
    `| AT-R12 | 担当者による画面ボタンの打鍵後、結果を照合する | \`${OK_TEST}\` |`,
    `| AT-R13 | (1) \`ut-tdd status\` を実行する (2) 画面のボタンを打鍵する | \`${OK_TEST}\` |`,
    "",
    "| AT ID | 手順 | 実行コマンド |",
    "|---|---|---|",
    "| AT-R3 | `ut-tdd status` を実行する | `ut-tdd status` |",
    "",
    "| AT ID | 手順 |",
    "|---|---|",
    "| AT-R4 | `claude -p` を直接起動する |",
    "| AT-R5 | 結果を調べる |",
    "",
  ].join("\n");
  writeFileSync(join(root, "docs/test-design/harness/L12-r.md"), doc);
  return { root, doc };
}

describe("Issue #2067 Red: 受入文書の検査 (AC-101 (c))", () => {
  it("precondition: fixture の行と語彙は実装に依存せず想定どおり", () => {
    expect(lineOf(H1, "人が操作する")).toBe(5);
    expect(lineOf(H1, "手動で確認する")).toBe(7);
    expect(lineOf(H1, "PO が実機を操作する")).toBe(9);
    expect(H2).toContain("## 未検証の確認");
    expect(H2.split("\n").filter((line) => line.includes("未検証 (#2023)"))).toHaveLength(3);
    expect(H3).toContain("人の操作を要しない");
    // 検査の対象外の実在ファイルが、検査の前提 (L12 の glob) を満たす。
    const l12 = snapshotL12Docs().map((path) => basename(path));
    expect(l12.length).toBeGreaterThan(0);
    expect(l12).toContain("L12-consumer-runtime-upgrade-acceptance-test-design.md");
  });

  it("precondition: 004 の fixture の repo は作成でき、参照先と AT ID の引用が在る", () => {
    const { root, doc } = buildRepo004();
    const tests = readFileSync(join(root, OK_TEST), "utf8");
    for (const id of CITED_004) expect(tests).toContain(id);
    expect(tests).not.toContain("AT-R11");
    expect(readFileSync(join(root, ".github/workflows/ci.yml"), "utf8")).toContain(
      "  harness-check:",
    );
    expect(readFileSync(join(root, "docs/test-design/harness/L7-x.md"), "utf8")).toContain(
      "`CANDIDATE-U-X-001` | AT-R9",
    );
    expect(doc.match(/^\| AT-ID \|/gm)).toHaveLength(1);
    expect(doc.match(/^\| AT ID \|/gm)).toHaveLength(2);
    for (const id of ["AT-R1", "AT-R2", "AT-R3", "AT-R4", "AT-R5", "AT-R6", "AT-R7"]) {
      expect(doc).toContain(`| ${id} |`);
    }
  });

  it("precondition: 実装の module は、在るなら読み込める", async () => {
    expect(["absent", "loaded"]).toContain(await moduleLoadState(MODULE_PATH, loadModule));
  });

  it("CANDIDATE-U-HFACC-001: 例外節の外の人の操作を全件、行つきで返す", async () => {
    const result = await analyze([{ path: L12_PATH, text: H1 }]);
    expect(result.ok).toBe(false);
    expect(result.violations.map((v) => v.rule)).toEqual([
      "human_step_phrase",
      "human_step_phrase",
      "human_step_phrase",
    ]);
    expect(result.violations.map((v) => v.line)).toEqual([5, 7, 9]);
    expect(result.violations.every((v) => v.path === L12_PATH)).toBe(true);
  });

  it("CANDIDATE-U-HFACC-002: 例外節の中は許し、節の外から指す行は検出する", async () => {
    const inside = await analyze([{ path: L12_PATH, text: H2 }]);
    expect(inside.violations.filter((v) => v.rule === "human_step_phrase")).toEqual([]);
    const outsideText = `${H2}\n## 補足\n\n未検証の確認の項目を、人が操作して確かめる。\n`;
    const outside = await analyze([{ path: L12_PATH, text: outsideText }]);
    expect(
      outside.violations.filter((v) => v.rule === "human_step_phrase").map((v) => v.line),
    ).toEqual([lineOf(outsideText, "人が操作して確かめる")]);
  });

  it("CANDIDATE-U-HFACC-003: 例外節の項目は未検証と理由が要る。見出しは完全一致", async () => {
    const text = [
      "# 受入 fixture",
      "",
      "## 未検証の確認",
      "",
      "- 人が操作する。",
      "- 未検証。人が確認する。",
      "- 未検証 (#2023): 手動で確認する。",
      "",
    ].join("\n");
    const result = await analyze([{ path: L12_PATH, text }]);
    expect(
      result.violations.filter((v) => v.rule === "unverified_without_reason").map((v) => v.line),
    ).toEqual([5, 6]);
    expect(result.violations.filter((v) => v.rule === "human_step_phrase")).toEqual([]);

    const partial = [
      "# 受入 fixture",
      "",
      "## 未検証の確認事項",
      "",
      "- 未検証 (#2023): 人が操作する。",
      "",
    ].join("\n");
    const mismatch = await analyze([{ path: L12_PATH, text: partial }]);
    expect(mismatch.violations.map((v) => [v.rule, v.line])).toEqual([["human_step_phrase", 5]]);
  });

  it("CANDIDATE-U-HFACC-004: AT 行の機械検証は実行できる参照に解決でき、手順を完遂する", async () => {
    const { root, doc } = buildRepo004();
    const result = await check(root);
    const at = (id: string) => rulesAt(result, lineOf(doc, `| ${id} |`));
    expect(at("AT-R1")).toContain("no_machine_verifier");
    expect(at("AT-R5")).toContain("no_machine_verifier");
    for (const id of ["AT-R6", "AT-R7", "AT-R8"]) expect(at(id)).toContain("unresolvable_verifier");
    expect(at("AT-R6")).toContain("human_step_phrase");
    expect(at("AT-R10")).toContain("human_step_phrase");
    expect(at("AT-R11")).toContain("verifier_not_bound");
    expect(at("AT-R11")).not.toContain("unresolvable_verifier");
    expect(at("AT-R12")).toContain("step_without_executable");
    expect(at("AT-R13")).toContain("step_without_executable");
    for (const id of ["AT-R2", "AT-R3", "AT-R4", "AT-R9"]) expect(at(id)).toEqual([]);
  });

  it("CANDIDATE-U-HFACC-005: 否定の形は人の操作の記述にならない", async () => {
    const result = await analyze([{ path: L12_PATH, text: H3 }]);
    expect(result.ok).toBe(true);
    expect(result.violations).toEqual([]);
  });

  // 006 は L7 の改訂 (#2105) どおり、HEAD の snapshot を root として checkAcceptanceHumanStep を呼ぶ。
  // L12 の全件を、同じ root の resolver (test・oracle・CI job の実在と引用) で解決する。
  it("CANDIDATE-U-HFACC-006: 実 repo の L12 の受入文書は全件通る (登録の門)", async () => {
    expect(snapshotL12Docs().length).toBeGreaterThan(0);
    const result = await check(snapshotRoot);
    expect(result.violations).toEqual([]);
  });

  it("CANDIDATE-U-HFACC-007: group と profile への登録、glob での対象範囲", async () => {
    const groups = readFileSync(
      join(snapshotRoot, "src/doctor/check-definition-groups.ts"),
      "utf8",
    );
    const start = groups.indexOf('id: "completion-and-readability"');
    expect(start).toBeGreaterThan(0);
    const rest = groups.slice(start + 1);
    const end = rest.search(/\n {4}\{\n {6}id: /);
    const block = end < 0 ? rest : rest.slice(0, end);
    expect(block.match(new RegExp(`full\\("${CHECK_ID}"`, "g"))).toHaveLength(1);
    expect(groups.match(new RegExp(`"${CHECK_ID}"`, "g"))).toHaveLength(1);
    expect(SOURCE_DOC_LANE_OUTPUT_IDS as readonly string[]).toContain(CHECK_ID);
    expect(TOOLCHAIN_DOCTOR_OUTPUT_IDS as readonly string[]).not.toContain(CHECK_ID);
    const readability = analyzeArtifacts([
      { path: L12_PATH, bytes: Buffer.from(H1, "utf8"), text: H1 },
    ]);
    expect(readability.violations).toEqual([]);

    const root = mkdtempSync(join(tmpdir(), "hfacc-007-"));
    tempRoots.push(root);
    mkdirSync(join(root, "docs/test-design/harness"), { recursive: true });
    writeFileSync(join(root, "docs/test-design/harness/L12-new.md"), H1);
    writeFileSync(join(root, "docs/test-design/harness/L14-x.md"), H1);
    const result = await check(root);
    const byPath = (name: string) =>
      result.violations.filter(
        (v) => v.path.replaceAll("\\", "/") === `docs/test-design/harness/${name}`,
      );
    expect(byPath("L12-new.md").filter((v) => v.rule === "human_step_phrase")).toHaveLength(3);
    expect(byPath("L14-x.md")).toEqual([]);
  });
});
