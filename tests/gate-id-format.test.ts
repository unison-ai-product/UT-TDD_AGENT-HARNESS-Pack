import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  analyzeGateIdFormat,
  gateIdFormatMessages,
  loadGateIdFormatInput,
} from "../src/lint/gate-id-format.ts";
import { removeTestTree } from "./support/temp-tree.ts";

describe("gate id format lint", () => {
  it("reads either process root without double-counting matching dual-root copies", () => {
    const root = mkdtempSync(join(tmpdir(), "gate-id-dual-root-"));
    try {
      const processText = "| gate | desc |\n|---|---|\n| G1 | first |\n| G14 | last |\n";
      const gateDesign = join(root, "docs", "governance", "gate-design.md");
      mkdirSync(join(gateDesign, ".."), { recursive: true });
      writeFileSync(gateDesign, "# Gate design\n");
      const newProcess = join(root, "dev", "docs", "process", "gates.md");
      mkdirSync(join(newProcess, ".."), { recursive: true });
      writeFileSync(newProcess, processText);
      const movedOnly = analyzeGateIdFormat(loadGateIdFormatInput(root));
      expect(movedOnly.checked).toBe(2);
      expect(movedOnly.ok).toBe(true);
      const oldProcess = join(root, "docs", "process", "gates.md");
      mkdirSync(join(oldProcess, ".."), { recursive: true });
      writeFileSync(oldProcess, processText);
      expect(analyzeGateIdFormat(loadGateIdFormatInput(root)).checked).toBe(2);
      writeFileSync(oldProcess, `${processText}| G15 | conflicting |\n`);
      expect(() => loadGateIdFormatInput(root)).toThrow(/dual_root_doc_conflict/);
    } finally {
      removeTestTree(root);
    }
  });
  it.each([
    { missing: "gates.md", present: "gate-design.md" },
    { missing: "gate-design.md", present: "gates.md" },
  ])("rejects missing $missing even when $present exists", ({ missing, present }) => {
    const root = mkdtempSync(join(tmpdir(), "gate-id-missing-doc-"));
    try {
      const processText = "| gate | desc |\n|---|---|\n| G1 | first |\n";
      const write = (rel: string, text: string): void => {
        const path = join(root, rel);
        mkdirSync(join(path, ".."), { recursive: true });
        writeFileSync(path, text, "utf8");
      };
      if (present === "gates.md") {
        write("docs/process/gates.md", processText);
        write("dev/docs/process/gates.md", processText);
      } else {
        write("docs/governance/gate-design.md", "# Gate design\n");
        write("dev/docs/governance/gate-design.md", "# Gate design\n");
      }
      expect(() => loadGateIdFormatInput(root)).toThrow(
        missing === "gates.md"
          ? /process gates document is missing from both roots/
          : /gate-design document is missing from both roots/,
      );
    } finally {
      removeTestTree(root);
    }
  });
  it("U-GID-001: accepts canonical forward gate ids and split shorthand rows", () => {
    const result = analyzeGateIdFormat({
      markdownDocs: [
        {
          file: "docs/process/gates.md",
          content: [
            "| gate | desc |",
            "|---|---|",
            "| **G0.5** | planning |",
            "| G8/G9 | integration/system |",
            "| G12/G13/G14 | release |",
          ].join("\n"),
        },
      ],
      evidenceManifests: [{ file: ".ut-tdd/evidence/g10.json", gate: "G10" }],
    });

    expect(result.ok).toBe(true);
    expect(result.checked).toBe(7);
    expect(gateIdFormatMessages(result)[0]).toContain("OK");
  });

  it("U-GID-002: rejects out-of-range and non-canonical gate ids", () => {
    const result = analyzeGateIdFormat({
      markdownDocs: [
        {
          file: "docs/governance/gate-design.md",
          content: [
            "| ゲート | desc |",
            "|---|---|",
            "| G15 | out of range |",
            "| gate-3 | non canonical |",
          ].join("\n"),
        },
      ],
      evidenceManifests: [{ file: ".ut-tdd/evidence/bad.json", gate: "G01" }],
    });

    expect(result.ok).toBe(false);
    expect(result.violations.map((violation) => violation.gate)).toEqual(["G15", "gate-3", "G01"]);
  });

  it("U-GID-003: live repo keeps forward gate ids in canonical range", () => {
    const result = analyzeGateIdFormat(loadGateIdFormatInput());

    expect(result.ok).toBe(true);
  });
});
