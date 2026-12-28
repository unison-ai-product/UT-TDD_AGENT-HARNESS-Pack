/**
 * Issue #770 / UTV4-FR-002 / UTV4-AC-003: RACI A-count Red tests.
 * Contract: dev/docs/design/harness/L6-function-design/raci-table-lint.md.
 * Oracle: dev/docs/test-design/harness/L7-unit/L7-raci-table-lint-test-design.md, 003-005.
 * The implementation is intentionally absent in this Red PR; Green promotes
 * these `it.fails` cases without changing their assertions.
 */
import { describe, expect, it } from "vitest";
import { loadIfPresent, moduleLoadState } from "./support/human-free-acceptance-fixtures.ts";
import { specifierFrom } from "./support/repo-layout.ts";

const MODULE_PATH = "src/lint/raci-table.ts";
const TEST_PATH = "dev/tests/raci-table-lint-red.test.ts";
const MODULE_SPEC = specifierFrom(TEST_PATH, MODULE_PATH);
const loadModule = () => import("../src/lint/raci-table.ts");

type RaciResult = {
  ok: boolean;
  findings: { code: string }[];
};

type RaciModule = {
  checkRaciTable(input: { text: string }): RaciResult;
};

const GATES = [
  "G0.5",
  "G1",
  "G2",
  "G3",
  "G4",
  "G5-G6",
  "G7",
  "G8-G9",
  "G10",
  "G11",
  "G12-G14",
] as const;

const ROLES = [
  "po",
  "pm",
  "tl",
  "se",
  "aim",
  "qa",
  "uiux",
  "control",
  "worker",
  "reviewer",
] as const;

function raciOk(): string {
  const header = ["工程", ...ROLES];
  const divider = header.map(() => "---");
  const rows = GATES.map((gate) => {
    const cells = Array<string>(ROLES.length).fill("");
    cells[0] = "A";
    if (gate === "G1" || gate === "G3" || gate === "G4") cells[ROLES.length - 1] = "C";
    return [gate, ...cells];
  });
  return [header, divider, ...rows].map((row) => `| ${row.join(" | ")} |`).join("\n");
}

function replaceGateRow(text: string, gate: string, cells: readonly string[]): string {
  const row = [gate, ...cells];
  const line = `| ${row.join(" | ")} |`;
  const pattern = new RegExp(`^\\| ${gate.replaceAll(".", "\\.")} \\|.*\\|$`, "m");
  return text.replace(pattern, line);
}

async function loadRaci(): Promise<Partial<RaciModule>> {
  return loadIfPresent<RaciModule>(MODULE_PATH, loadModule);
}

function check(impl: Partial<RaciModule>, text: string): RaciResult {
  const checkRaciTable = impl.checkRaciTable;
  if (typeof checkRaciTable !== "function") throw new Error("checkRaciTable is missing");
  return checkRaciTable({ text });
}

describe("Issue #770 Red: UTV4-AC-003 — 工程行の A は必ず 1 個", () => {
  it("fixture は必須 gate と role 列を過不足なく持つ", () => {
    const rows = raciOk().split("\n");
    expect(rows).toHaveLength(13);
    expect(rows[0]).toBe(`| 工程 | ${ROLES.join(" | ")} |`);
    expect(GATES.every((gate) => rows.some((row) => row.startsWith(`| ${gate} |`)))).toBe(true);
  });

  it("CANDIDATE-U-RACI-003 UTV4-AC-003: A が 0 個の行を raci.row_a_zero で拒否する", async () => {
    const impl = await loadRaci();
    const cells = Array<string>(ROLES.length).fill("");
    const result = check(impl, replaceGateRow(raciOk(), "G0.5", cells));
    expect(result.ok).toBe(false);
    expect(result.findings.map((finding) => finding.code)).toContain("raci.row_a_zero");
  });

  it("CANDIDATE-U-RACI-004 UTV4-AC-003: A が複数の行を raci.row_a_multiple で拒否する", async () => {
    const impl = await loadRaci();
    const cells = Array<string>(ROLES.length).fill("");
    cells[0] = "A";
    cells[1] = "A/R";
    const result = check(impl, replaceGateRow(raciOk(), "G1", cells));
    expect(result.ok).toBe(false);
    expect(result.findings.map((finding) => finding.code)).toContain("raci.row_a_multiple");
  });

  it("CANDIDATE-U-RACI-005 UTV4-AC-003: A/R は A 1 個として有効にする", async () => {
    const impl = await loadRaci();
    const cells = Array<string>(ROLES.length).fill("");
    cells[0] = "A/R";
    const result = check(impl, replaceGateRow(raciOk(), "G0.5", cells));
    expect(result.ok).toBe(true);
    expect(result.findings).toEqual([]);
  });

  it("コードフェンス内の表を採用せず、後ろの実表を検査する", async () => {
    const impl = await loadRaci();
    const broken = replaceGateRow(raciOk(), "G1", Array<string>(ROLES.length).fill(""));
    const text = ["```markdown", raciOk(), "```", "", broken].join("\n");
    const result = check(impl, text);
    expect(result.ok).toBe(false);
    expect(result.findings.map((finding) => finding.code)).toContain("raci.row_a_zero");
  });

  it.each([
    ["````", "```"],
    ["~~~~", "~~~"],
  ])("開始 fence (%s) より短い %s 行では閉じず、内側の表を採用しない", async (open, inner) => {
    const impl = await loadRaci();
    const broken = replaceGateRow(raciOk(), "G1", Array<string>(ROLES.length).fill(""));
    const text = [open, inner, raciOk(), inner, open, "", broken].join("\n");
    const result = check(impl, text);
    expect(result.ok).toBe(false);
    expect(result.findings.map((finding) => finding.code)).toContain("raci.row_a_zero");
  });

  it.each(
    ["```", "~~~"].flatMap((fence) =>
      ["    ", "\t", " \t", "  \t"].map((pad) => [fence, pad] as const),
    ),
  )("indent 幅 4 以上の code 内の表 (%s, %j) を採用せず、後ろの実表を検査する", async (fence, pad) => {
    const impl = await loadRaci();
    const broken = replaceGateRow(raciOk(), "G1", Array<string>(ROLES.length).fill(""));
    const indent = (t: string) =>
      t
        .split("\n")
        .map((l) => `${pad}${l}`)
        .join("\n");
    const text = [indent([fence, raciOk(), fence].join("\n")), "", broken].join("\n");
    const result = check(impl, text);
    expect(result.ok).toBe(false);
    expect(result.findings.map((finding) => finding.code)).toContain("raci.row_a_zero");
  });

  it("巨大な gate 範囲でも終了し、cell_invalid を返す", async () => {
    const impl = await loadRaci();
    const cells = Array<string>(ROLES.length).fill("");
    cells[0] = "A";
    const text = `${raciOk()}\n| ${["G9007199254740992-G9007199254740993", ...cells].join(" | ")} |`;
    const result = check(impl, text);
    expect(result.ok).toBe(false);
    expect(result.findings.map((finding) => finding.code)).toContain("raci.cell_invalid");
  });

  it("module が存在する場合は AC-003 の契約関数を export する", async () => {
    const fixtureTestUrl = new URL(TEST_PATH, "file:///fixture/");
    const importPath = new URL(MODULE_SPEC, fixtureTestUrl);
    const sourcePath = new URL(MODULE_PATH, "file:///fixture/");
    expect(importPath.href).toBe(sourcePath.href);
    const state = await moduleLoadState(MODULE_PATH, loadModule);
    expect(["absent", "loaded"]).toContain(state);
    if (state === "loaded") {
      const impl = await loadRaci();
      expect(impl.checkRaciTable).toBeTypeOf("function");
    }
  });
});
