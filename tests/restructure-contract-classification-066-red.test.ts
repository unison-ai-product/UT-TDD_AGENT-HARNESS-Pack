import { describe } from "vitest";
import { greenOracle } from "./support/red-pair.ts";
import {
  expectClassification,
  makeInput,
} from "./support/restructure-contract-classification-fixture.ts";

describe("L6 codemod contract classification: same basename in code or M", () => {
  greenOracle("CANDIDATE-U-RCODEMOD-066: same basename in code or M is not suffix_stable", (t) => {
    const move = {
      move: "vitest.config.ts",
      destination: "dev/vitest.config.ts",
      moveKind: "file" as const,
    };
    for (const fixture of [
      { file: "src/example.ts", source: 'const name = "vitest.config.ts";\n' },
      { file: "src/example.ts", source: 'name.endsWith("vitest.config.ts");\n' },
      { file: "package.json", source: '{"scripts":"vitest.config.ts"}\n' },
      { file: "CLAUDE.md", source: "vitest.config.ts is configured here.\n" },
    ]) {
      const input = makeInput({ ...fixture, target: "vitest.config.ts", ...move });
      expectClassification(t, input, {
        action: "stop",
        pending_reason: fixture.file === "CLAUDE.md" ? "m_set_member" : "unresolved",
      });
    }
    const humanProse = makeInput({
      file: "docs/notes.md",
      source: "vitest.config.ts is mentioned.\n",
      target: "vitest.config.ts",
      ...move,
    });
    expectClassification(t, humanProse, { action: "no-op", contract_class: "suffix_stable" });
  });
});
