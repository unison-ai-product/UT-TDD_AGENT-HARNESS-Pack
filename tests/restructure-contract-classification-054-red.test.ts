import { describe } from "vitest";
import { greenOracle } from "./support/red-pair.ts";
import {
  expectClassification,
  markdownInput,
} from "./support/restructure-contract-classification-fixture.ts";

describe("L6 codemod contract classification: M1/M2 machine-read Markdown", () => {
  greenOracle("CANDIDATE-U-RCODEMOD-054: M1 and T0-derived M2 are not prose_bare", (t) => {
    const m1Paths = ["CLAUDE.md", "AGENTS.md", ".claude/CLAUDE.md", "docs/governance/README.md"];
    for (const file of m1Paths) {
      const input = markdownInput({
        file,
        source:
          file === ".claude/CLAUDE.md"
            ? "- Edit|Write hooks handle tests paths\n"
            : "tests is described here.\n",
        target: "tests",
      });
      expectClassification(t, input, { action: "stop", pending_reason: "m_set_member" });
    }

    const referencedDoc = Buffer.from("tests is described here.\n", "utf8");
    for (const [index, root] of ["src/", "tests/", "scripts/", ".claude/hooks/"].entries()) {
      const targetPath = `docs/automation-policy-${index}.md`;
      const caller = Buffer.from(`const policy = "${targetPath}";\n`, "utf8");
      const m2 = markdownInput({
        file: targetPath,
        source: referencedDoc.toString("utf8"),
        target: "tests",
        treeFiles: new Map([[`${root}policy-reader.ts`, caller]]),
      });
      expectClassification(t, m2, { action: "stop", pending_reason: "m_set_member" });
    }

    const unreferenced = markdownInput({
      file: "docs/unreferenced.md",
      source: "tests is described here.\n",
      target: "tests",
      treeFiles: new Map([
        ["docs/design/policy-reader.md", Buffer.from('"docs/unreferenced.md"\n')],
      ]),
    });
    expectClassification(t, unreferenced, { action: "no-op", contract_class: "prose_bare" });
  });
});
