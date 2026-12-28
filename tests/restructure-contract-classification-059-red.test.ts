import { describe } from "vitest";
import { greenOracle } from "./support/red-pair.ts";
import {
  expectClassification,
  makeInput,
} from "./support/restructure-contract-classification-fixture.ts";

describe("L6 codemod contract classification: suffix-stable contexts", () => {
  greenOracle(
    "CANDIDATE-U-RCODEMOD-059: suffix_stable is confined to unresolved Markdown mentions",
    (t) => {
      const from = "dev/docs/design/harness/L6-function-design";
      const to = "product/parts/L6-function-design";
      const stableMove = { move: from, destination: to, moveKind: "dir" as const };
      for (const source of ["L6-function-design appears in prose.\n", "`L6-function-design`\n"]) {
        const input = makeInput({
          file: "docs/notes.md",
          source,
          target: "L6-function-design",
          ...stableMove,
        });
        expectClassification(t, input, { action: "no-op", contract_class: "suffix_stable" });
      }

      const excludedContexts = [
        {
          file: "docs/notes.md",
          source: "`../L6-function-design`\n",
          target: "L6-function-design",
        },
        {
          file: "docs/notes.md",
          source: "`git ls-files L6-function-design`\n",
          target: "L6-function-design",
        },
        {
          file: ".claude/CLAUDE.md",
          source: "L6-function-design appears in prose.\n",
          target: "L6-function-design",
        },
        {
          file: "src/example.ts",
          source: 'const name = "L6-function-design";\n',
          target: "L6-function-design",
        },
      ];
      for (const fixture of excludedContexts) {
        const input = makeInput({ ...fixture, ...stableMove });
        expectClassification(t, input, {
          action: "stop",
          pending_reason: fixture.file === ".claude/CLAUDE.md" ? "m_set_member" : "unresolved",
        });
      }
      for (const source of [
        "`git diff <Red の head>..<commit> -- tests src`\n",
        "`biome check --write src tests`\n",
        '`join(root, "tests", "x.test.ts")`\n',
        '`join(root,"tests","x.test.ts")`\n',
      ]) {
        const input = makeInput({
          file: "docs/unreferenced.md",
          source,
          target: "tests",
          move: "tests",
          destination: "dev/tests",
          moveKind: "dir",
        });
        expectClassification(t, input, { action: "stop", pending_reason: "unresolved" });
      }
      const changedBasename = makeInput({
        file: "docs/notes.md",
        source: "L6-function-design\n",
        target: "L6-function-design",
        move: from,
        destination: "docs/design/harness/L6-function-spec",
        moveKind: "dir",
      });
      expectClassification(t, changedBasename, {
        action: "no-op",
        contract_class: "prose_bare",
      });
      const linkDestination = makeInput({
        file: "docs/notes.md",
        source: "[reference](L6-function-design)\n",
        target: "L6-function-design",
        ...stableMove,
      });
      expectClassification(t, linkDestination, {
        action: "stop",
        pending_reason: "unresolved",
      });
    },
  );
});
