import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import * as designProtection from "../src/github/design-protection.ts";
import { headSnapshotRoot } from "./support/workspace-roots.ts";

interface RestructureMovePin {
  moveTablePath: string;
  moveTableSha256: string;
  handEditsPath: string;
  handEditsSha256: string;
  codemodEntryPath: string;
  resolutionsSha256: string | null;
}

const PIN_API = designProtection as unknown as {
  RESTRUCTURE_MOVE_PIN: RestructureMovePin | null;
  allowedRestructurePins?: (l6Text: string) => RestructureMovePin[] | null;
  parseLiteralRestructurePin?: (
    source: string,
  ) => { valid: true; pin: RestructureMovePin | null } | null;
};
const L6_PATH = "docs/design/harness/L6-function-design/design-protection-restructure-move.md";
const RP_PATH = "docs/design/harness/L4-basic-design/repository-placement.md";
const PIN_SOURCE_PATH = "src/github/design-protection.ts";
const TABLE_HEADER =
  "| moveTablePath | moveTableSha256 | handEditsPath | handEditsSha256 | codemodEntryPath | resolutionsSha256 | 用途 |";
const TABLE_SEPARATOR = "|---|---|---|---|---|---|---|";
const PIN_TABLE_MARKER = /^許可した pin の一覧 \(\d+ 行\):$/;

const PIN_ONE: RestructureMovePin = {
  moveTablePath: "docs/governance/candidates/v4-roadmap/migration/issue2344-red-moves.json",
  moveTableSha256: "a".repeat(64),
  handEditsPath: "docs/governance/candidates/v4-roadmap/migration/issue2344-red-hand-edits.json",
  handEditsSha256: "b".repeat(64),
  codemodEntryPath: "scripts/codemod-restructure.mjs",
  resolutionsSha256: "c".repeat(64),
};
const PIN_TWO: RestructureMovePin = {
  moveTablePath: "docs/governance/candidates/v4-roadmap/migration/issue2344-red-moves-2.json",
  moveTableSha256: "d".repeat(64),
  handEditsPath: "docs/governance/candidates/v4-roadmap/migration/issue2344-red-hand-edits-2.json",
  handEditsSha256: "e".repeat(64),
  codemodEntryPath: "scripts/codemod-restructure-2.mjs",
  resolutionsSha256: "f".repeat(64),
};

function pinRow(pin: RestructureMovePin, purpose: string): string {
  return `| ${pin.moveTablePath} | ${pin.moveTableSha256} | ${pin.handEditsPath} | ${pin.handEditsSha256} | ${pin.codemodEntryPath} | ${pin.resolutionsSha256} | ${purpose} |`;
}

function l6Snapshot(): string {
  return headSnapshotFile(L6_PATH);
}

function headSnapshotFile(path: string): string {
  return readFileSync(join(headSnapshotRoot(), path), "utf8");
}

function literalSource(pin: RestructureMovePin | null): string {
  return `export const RESTRUCTURE_MOVE_PIN = ${JSON.stringify(pin)};\n`;
}

function rpRows(text: string): string[] {
  const lines = text.split(/\r?\n/);
  const marker = lines.findIndex((line) => line.trim() === "**凍結した表の一覧**");
  if (marker < 0) return [];
  const header = lines.findIndex(
    (line, index) => index > marker && line.includes("版 (表の file)"),
  );
  if (header < 0) return [];
  const rows: string[] = [];
  for (let index = header + 2; lines[index]?.trim().startsWith("|"); index += 1) {
    rows.push(lines[index]?.trim() ?? "");
  }
  return rows;
}

function rpFixture(rows: string[]): string {
  return [
    "**凍結した表の一覧**",
    "",
    "| 版 (表の file) | digest (git blob の sha256) | `base_commit` | 用途 | 凍結 |",
    "|---|---|---|---|---|",
    ...rows,
  ].join("\n");
}

function rpRow(pin: RestructureMovePin, baseCommit = "1".repeat(40)): string {
  return `| \`${pin.moveTablePath}\` | \`${pin.moveTableSha256}\` | \`${baseCommit}\` | fixture | fixture |`;
}

function replaceAllowedTable(text: string, rows: string[]): string {
  const lines = text.split(/\r?\n/);
  const markerIndex = lines.findIndex((line) => PIN_TABLE_MARKER.test(line.trim()));
  expect(
    markerIndex,
    "actual L6 empty-list marker exists in detached HEAD snapshot",
  ).toBeGreaterThanOrEqual(0);
  const headerIndex = lines.findIndex(
    (line, index) => index > markerIndex && line.trim() === TABLE_HEADER,
  );
  expect(headerIndex, "actual L6 table header follows the empty-list marker").toBeGreaterThan(
    markerIndex,
  );
  expect(lines[headerIndex + 1]?.trim(), "actual L6 table separator follows the header").toBe(
    TABLE_SEPARATOR,
  );
  let endIndex = headerIndex + 2;
  while (lines[endIndex]?.trim().startsWith("|")) endIndex += 1;
  lines.splice(headerIndex + 2, endIndex - headerIndex - 2, ...rows);
  lines[markerIndex] = lines[markerIndex]?.replace(/\(\d+ 行\)/, `(${rows.length} 行)`) ?? "";
  return lines.join("\n");
}

function parsedPins(text: string): RestructureMovePin[] | null {
  if (typeof PIN_API.allowedRestructurePins !== "function") {
    throw new Error("Green contract missing: allowedRestructurePins(l6Text)");
  }
  return PIN_API.allowedRestructurePins(text);
}

function parsedLiteral(source: string): { valid: true; pin: RestructureMovePin | null } | null {
  if (typeof PIN_API.parseLiteralRestructurePin !== "function") {
    throw new Error("Green contract missing: parseLiteralRestructurePin(source)");
  }
  return PIN_API.parseLiteralRestructurePin(source);
}

describe("issue #2344 L6 static pin table and pure parser", () => {
  it("CANDIDATE-U-DPROT-041: actual pin source and L6 table agree", () => {
    const actualL6 = l6Snapshot();
    const actualSource = headSnapshotFile(PIN_SOURCE_PATH);
    const literal = parsedLiteral(actualSource);
    const allowedPins = parsedPins(actualL6);
    expect(literal).not.toBeNull();
    expect(literal?.valid).toBe(true);
    expect(allowedPins).not.toBeNull();
    expect(allowedPins?.length).toBeLessThanOrEqual(1);
    expect(literal?.pin).toEqual(PIN_API.RESTRUCTURE_MOVE_PIN);
    if (literal?.pin) expect(allowedPins).toEqual([literal.pin]);
  });

  it("CANDIDATE-U-DPROT-041(a): two allowed rows fail closed", () => {
    const twoRows = replaceAllowedTable(l6Snapshot(), [
      pinRow(PIN_ONE, "fixture one"),
      pinRow(PIN_TWO, "fixture two"),
    ]);
    expect(
      parsedPins(twoRows),
      "more than one row must be rejected, not partially accepted",
    ).toBeNull();
  });

  it("CANDIDATE-U-DPROT-041(b): changed table heading fails closed", () => {
    const changedHeading = l6Snapshot().replace(
      TABLE_HEADER,
      TABLE_HEADER.replace("moveTableSha256", "moveTableHash"),
    );
    expect(changedHeading).not.toBe(l6Snapshot());
    expect(
      parsedPins(changedHeading),
      "an unrecognized schema must not look like the valid zero-row table",
    ).toBeNull();
  });

  it("CANDIDATE-U-DPROT-041(c): one-field pin mismatch reports the differing field", () => {
    const oneRowL6 = replaceAllowedTable(l6Snapshot(), [pinRow(PIN_ONE, "fixture one")]);
    const mismatchedPin = { ...PIN_ONE, handEditsSha256: "9".repeat(64) };
    const differingFields = (Object.keys(PIN_ONE) as (keyof RestructureMovePin)[]).filter(
      (field) => PIN_ONE[field] !== mismatchedPin[field],
    );
    const parsed = parsedPins(oneRowL6);
    expect(parsed).toEqual([PIN_ONE]);
    const fieldsAgainstDocument = (Object.keys(PIN_ONE) as (keyof RestructureMovePin)[]).filter(
      (field) => parsed?.[0]?.[field] !== mismatchedPin[field],
    );
    expect(differingFields, "fixture construction must differ in one field").toEqual([
      "handEditsSha256",
    ]);
    expect(fieldsAgainstDocument, "diagnosis must identify the constant/document mismatch").toEqual(
      ["handEditsSha256"],
    );
  });

  it.fails("CANDIDATE-U-DPROT-058(e): pin parser ignores comments and strings without executing source", () => {
    const source = [
      '// RESTRUCTURE_MOVE_PIN = { "moveTableSha256": "decoy" };',
      'const decoy = "RESTRUCTURE_MOVE_PIN";',
      'throw new Error("pin source must be parsed as data, not executed");',
      `export const RESTRUCTURE_MOVE_PIN = ${JSON.stringify(PIN_ONE)};`,
    ].join("\n");
    expect(parsedLiteral(source)).toEqual({ valid: true, pin: PIN_ONE });
  });

  it.fails("CANDIDATE-U-DPROT-066: actual parser follows the allowed pin lifecycle", () => {
    const rp = headSnapshotFile(RP_PATH);
    expect(rpRows(rp).length).toBeGreaterThan(0);
    const pin = PIN_ONE;
    const cases = [
      { state: "a", rows: [] as string[], literal: null, current: [] as string[] },
      { state: "b", rows: [], literal: null, current: [rpRow(pin)] },
      { state: "c", rows: [pinRow(pin, "fixture")], literal: null, current: [rpRow(pin)] },
      {
        state: "d",
        rows: [pinRow(pin, "fixture")],
        literal: pin,
        current: [rpRow(pin), rpRow({ ...pin, moveTablePath: "old/moves.json" }, "2".repeat(40))],
      },
    ];
    for (const state of cases) {
      const l6 = replaceAllowedTable(l6Snapshot(), state.rows);
      expect(parsedPins(l6), `${state.state}: pin row count`).toEqual(
        state.rows.length === 0 ? [] : [pin],
      );
      expect(
        parsedLiteral(literalSource(state.literal))?.pin,
        `${state.state}: literal pin`,
      ).toEqual(state.literal);
      const rpMatches = rpRows(rpFixture(state.current));
      expect(rpMatches).toEqual(state.current);
      expect(state.current.filter((row) => row.includes(pin.moveTablePath))).toHaveLength(
        state.state === "a" ? 0 : 1,
      );
    }

    const pinRowAfter = replaceAllowedTable(l6Snapshot(), [pinRow(pin, "fixture")]);
    const mismatch = { ...pin, handEditsSha256: "9".repeat(64) };
    expect(parsedPins(pinRowAfter)).toEqual([pin]);
    expect(parsedLiteral(literalSource(mismatch))?.pin).not.toEqual(parsedPins(pinRowAfter)?.[0]);
    expect(parsedPins(replaceAllowedTable(l6Snapshot(), []))).toEqual([]);
    expect(parsedLiteral(literalSource(pin))?.pin).toEqual(pin);
  });
});
