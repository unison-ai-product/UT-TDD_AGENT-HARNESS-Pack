import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  analyzeCodingRules,
  type CodingRulesDoc,
  codingRulesMessages,
  loadCodingRuleDocs,
  loadCodingRulePolicy,
  loadCodingWorkflowDocs,
} from "../src/lint/coding-rules.ts";
import { removeTestTree } from "./support/temp-tree.ts";

describe("U-CODE coding-rules lint", () => {
  it("keeps all three workflow identities across dual roots and fails closed when both are empty", () => {
    const root = mkdtempSync(join(tmpdir(), "coding-workflow-dual-root-"));
    try {
      const paths = ["forward/L00-L06-design-phase.md", "modes/add-feature.md", "modes/README.md"];
      for (const rel of paths) {
        const oldPath = join(root, "docs", "process", rel);
        const newPath = join(root, "dev", "docs", "process", rel);
        mkdirSync(join(oldPath, ".."), { recursive: true });
        mkdirSync(join(newPath, ".."), { recursive: true });
        writeFileSync(oldPath, "same workflow\n");
        writeFileSync(newPath, "same workflow\n");
      }
      const policyPath = join(root, "docs", "governance", "coding-rules.md");
      mkdirSync(join(policyPath, ".."), { recursive: true });
      const policyText = [
        "- id: no-explicit-any",
        "- id: no-suppression-comment",
        "- id: file-name-kebab",
        "- id: max-source-params",
        "- id: structured-error-handling",
        "- id: module-boundary",
        "- id: machine-surface-language",
        "",
      ].join("\n");
      writeFileSync(policyPath, policyText);
      const movedPolicyPath = join(root, "dev", "docs", "governance", "coding-rules.md");
      mkdirSync(join(movedPolicyPath, ".."), { recursive: true });
      writeFileSync(movedPolicyPath, policyText);
      expect(loadCodingRulePolicy(root)?.ruleIds).toHaveLength(7);
      rmSync(movedPolicyPath);
      expect(loadCodingRulePolicy(root)?.path).toBe("docs/governance/coding-rules.md");
      writeFileSync(movedPolicyPath, policyText);
      const docs = loadCodingWorkflowDocs(root);
      expect(docs).toHaveLength(4);
      expect(
        docs
          .filter(
            (doc) => doc.path.includes("docs/process/") || doc.path.includes("dev/docs/process/"),
          )
          .filter((doc) => doc.exists),
      ).toHaveLength(3);
      expect(analyzeCodingRules([], undefined, docs).violations).not.toContainEqual(
        expect.objectContaining({ rule: "coding-workflow-missing-doc" }),
      );
      writeFileSync(
        join(root, "dev", "docs", "process", "modes", "add-feature.md"),
        "conflicting workflow\n",
      );
      expect(() => loadCodingWorkflowDocs(root)).toThrow(/dual_root_doc_conflict/);
      writeFileSync(movedPolicyPath, "- id: conflicting-policy\n");
      expect(() => loadCodingRulePolicy(root)).toThrow(/dual_root_doc_conflict/);
      const emptyRoot = mkdtempSync(join(tmpdir(), "coding-workflow-empty-"));
      try {
        const emptyDocs = loadCodingWorkflowDocs(emptyRoot);
        expect(loadCodingRulePolicy(emptyRoot)).toBeNull();
        expect(emptyDocs).toHaveLength(4);
        expect(emptyDocs.every((doc) => !doc.exists)).toBe(true);
        expect(
          analyzeCodingRules([], undefined, emptyDocs).violations.filter(
            (violation) => violation.rule === "coding-workflow-missing-doc",
          ),
        ).toHaveLength(4);
      } finally {
        removeTestTree(emptyRoot);
      }
    } finally {
      removeTestTree(root);
    }
  });
  it("loads all four coding workflow requirements from the moved root alone", () => {
    const root = mkdtempSync(join(tmpdir(), "coding-workflow-moved-only-"));
    try {
      for (const rel of [
        "governance/coding-rules.md",
        "process/forward/L00-L06-design-phase.md",
        "process/modes/add-feature.md",
        "process/modes/README.md",
      ]) {
        const path = join(root, "dev", "docs", rel);
        mkdirSync(join(path, ".."), { recursive: true });
        writeFileSync(
          path,
          rel === "governance/coding-rules.md" ? "- id: no-explicit-any\n" : "moved workflow\n",
        );
      }
      const docs = loadCodingWorkflowDocs(root);
      expect(docs).toHaveLength(4);
      expect(docs.every((doc) => doc.exists && doc.path.startsWith("dev/docs/"))).toBe(true);
      expect(loadCodingRulePolicy(root)?.path).toBe("dev/docs/governance/coding-rules.md");
      expect(
        analyzeCodingRules([], undefined, docs).violations.filter(
          (violation) => violation.rule === "coding-workflow-missing-doc",
        ),
      ).toHaveLength(0);
    } finally {
      removeTestTree(root);
    }
  });
  it("detects source naming, explicit any, suppression comments, and >3 source params", () => {
    const suppression = ["// @ts", "-ignore"].join("");
    const docs: CodingRulesDoc[] = [
      {
        path: "src/badName.ts",
        scope: "source",
        text: `
${suppression}
export function tooMany(a: string, b: string, c: string, d: string): unknown {
  const value: any = d;
  return value;
}
`,
      },
    ];
    const result = analyzeCodingRules(docs);
    expect(result.ok).toBe(false);
    expect(result.violations.map((v) => v.rule).sort()).toEqual([
      "file-name-kebab",
      "max-source-params",
      "no-explicit-any",
      "no-suppression-comment",
    ]);
  });

  it("allows >3 params in test helpers while keeping strict typing rules active", () => {
    const docs: CodingRulesDoc[] = [
      {
        path: "tests/runtime-hook-entrypoints.test.ts",
        scope: "test",
        text: "function runCli(cwd: string, args: string[], input: unknown, env: Record<string, string>): void {}",
      },
    ];
    expect(analyzeCodingRules(docs).ok).toBe(true);
  });

  it("formats doctor messages with path and rule samples", () => {
    const result = analyzeCodingRules([
      { path: "src/bad-name.ts", scope: "source", text: "const x: any = 1;" },
    ]);
    expect(codingRulesMessages(result)[0]).toContain("src/bad-name.ts");
    expect(codingRulesMessages(result)[0]).toContain("no-explicit-any");
  });

  it("detects coding-rule SSoT policy drift", () => {
    const result = analyzeCodingRules([], {
      path: "docs/governance/coding-rules.md",
      ruleIds: ["no-explicit-any", "unknown-rule"],
    });
    expect(result.ok).toBe(false);
    expect(result.violations.map((v) => v.rule).sort()).toEqual([
      "coding-policy-missing-rule",
      "coding-policy-missing-rule",
      "coding-policy-missing-rule",
      "coding-policy-missing-rule",
      "coding-policy-missing-rule",
      "coding-policy-missing-rule",
      "coding-policy-unknown-rule",
    ]);
  });

  it("detects missing coding-rule workflow placement", () => {
    const result = analyzeCodingRules(
      [],
      {
        path: "docs/governance/coding-rules.md",
        ruleIds: [
          "no-explicit-any",
          "no-suppression-comment",
          "file-name-kebab",
          "max-source-params",
          "structured-error-handling",
          "module-boundary",
          "machine-surface-language",
        ],
      },
      [
        {
          path: "docs/governance/coding-rules.md",
          exists: true,
          text: "Workflow Placement\nForward L6\nAdd-feature\n",
        },
      ],
    );
    expect(result.ok).toBe(false);
    expect(result.violations.map((v) => v.rule)).toContain("coding-workflow-missing-doc");
  });

  it("detects empty and rethrow-only catch blocks in source", () => {
    const result = analyzeCodingRules([
      {
        path: "src/runtime/bad-error.ts",
        scope: "source",
        text: `
export function emptyCatch(): void {
  try {
    JSON.parse("bad");
  } catch {
  }
}

export function rethrowOnly(): void {
  try {
    JSON.parse("bad");
  } catch (error) {
    throw error;
  }
}
`,
      },
    ]);
    expect(result.ok).toBe(false);
    expect(result.violations.filter((v) => v.rule === "structured-error-handling")).toHaveLength(2);
  });

  it("allows a catch block to convert a parser error into a domain integrity error", () => {
    const result = analyzeCodingRules([
      {
        path: "src/execution/parser.ts",
        scope: "source",
        text: `
export function parse(): never {
  try {
    JSON.parse("bad");
    throw new Error("unreachable");
  } catch {
    throw new Error("journal-integrity-failure");
  }
}
`,
      },
    ]);
    expect(result.violations).toEqual([]);
  });

  it("detects source module boundary drift", () => {
    const result = analyzeCodingRules([
      {
        path: "src/lint/bad-boundary.ts",
        scope: "source",
        text: 'import { detectMode } from "../runtime/detect";\nexport const x = detectMode;',
      },
    ]);
    expect(result.ok).toBe(false);
    expect(result.violations.map((v) => v.rule)).toContain("module-boundary");
  });

  it("U-CODE-010: detects machine-facing status messages without ASCII decision tokens", () => {
    const result = analyzeCodingRules([
      {
        path: "src/lint/bad-language.ts",
        scope: "source",
        text: 'export function badMessages(): string[] { return ["bad-rule — 警告: 日本語だけの判定語"]; }',
      },
      {
        path: "src/lint/good-language.ts",
        scope: "source",
        text: 'export function goodMessages(): string[] { return ["good-rule - warning: 日本語の説明を続けてもよい"]; }',
      },
    ]);

    expect(result.violations.map((v) => v.rule)).toEqual(["machine-surface-language"]);
    expect(result.violations[0].path).toBe("src/lint/bad-language.ts");
  });

  it("real repo guard has no coding-rule violations", () => {
    const result = analyzeCodingRules(
      loadCodingRuleDocs(process.cwd()),
      loadCodingRulePolicy(),
      loadCodingWorkflowDocs(),
    );
    expect(result.violations).toEqual([]);
  });
});

describe("U-CODE-011 test-title literal recognition", () => {
  const fixturePath = "src/candidate-title.ts";
  const machineText = ["bad-rule", " — ", "警告", ": ", "日本語だけ", "の判定語"].join("");
  const literalKinds = ["string", "template"] as const;
  type LiteralKind = (typeof literalKinds)[number];
  const literal = (kind: LiteralKind, value: string): string =>
    kind === "string" ? JSON.stringify(value) : `\`${value}\``;
  const fixtureResult = (text: string) =>
    analyzeCodingRules([{ path: fixturePath, scope: "source", text }]);
  const expectExempt = (text: string): void => {
    const result = fixtureResult(text);
    expect(result.violations).toEqual([]);
  };
  const expectLanguageViolation = (text: string, count = 1): void => {
    const result = fixtureResult(text);
    expect(result.violations.map(({ path, rule }) => ({ path, rule }))).toEqual(
      Array.from({ length: count }, () => ({
        path: fixturePath,
        rule: "machine-surface-language",
      })),
    );
  };

  const modifierCalls = ["describe", "it", "test"].flatMap((receiver) =>
    ["fails", "skip", "only", "todo"].map((modifier) => ({
      name: `${receiver}.${modifier}`,
      expression: `${receiver}.${modifier}`,
    })),
  );
  const eachCalls = [
    { name: "describe.each", expression: "describe.each(data)(TITLE)" },
    { name: "it.each", expression: "it.each(data)(TITLE)" },
    { name: "test.each", expression: "test.each(data)(TITLE)" },
    { name: "it.fails.each", expression: "it.fails.each(data)(TITLE)" },
  ];

  const missingPositiveCases = [
    ...modifierCalls.flatMap(({ name, expression }) =>
      literalKinds.map((kind) => ({
        name: `${name} title ${kind}`,
        kind,
        text: `${expression}(${literal(kind, machineText)});`,
      })),
    ),
    ...eachCalls.flatMap(({ name, expression }) =>
      literalKinds.map((kind) => ({
        name: `${name} returned-call title ${kind}`,
        kind,
        text: `${expression.replace("TITLE", literal(kind, machineText))};`,
      })),
    ),
  ];

  for (const candidate of missingPositiveCases) {
    it(`U-CODE-011: candidate exemption ${candidate.name}`, () => {
      expectExempt(candidate.text);
    });
  }

  for (const receiver of ["describe", "it", "test"]) {
    for (const kind of literalKinds) {
      it(`U-CODE-011: existing bare ${receiver} title ${kind}`, () => {
        expectExempt(`${receiver}(${literal(kind, machineText)});`);
      });
    }
  }

  for (const candidate of missingPositiveCases) {
    it(`U-CODE-011: fixture prerequisite ${candidate.name}`, () => {
      expectLanguageViolation(`const message = ${literal(candidate.kind, machineText)};`);
    });
  }

  for (const { name, expression } of eachCalls) {
    for (const kind of literalKinds) {
      it(`U-CODE-011: data is not a ${name} title (${kind})`, () => {
        const fixture = expression
          .replace("(data)", `(${literal(kind, machineText)})`)
          .replace("(TITLE)", '("neutral")');
        expectLanguageViolation(`${fixture};`);
      });
    }
  }

  const negativeLiteralCases = [
    ...literalKinds.flatMap((kind) => {
      const value = literal(kind, machineText);
      return [
        { name: `unknown receiver ${kind}`, text: `unknownReceiver(${value});` },
        {
          name: `unknown receiver modifier chain ${kind}`,
          text: `unknownReceiver.skip(${value});`,
        },
        {
          name: `unknown receiver each chain ${kind}`,
          text: `unknownReceiver.each(data)(${value});`,
        },
        { name: `unlisted modifier ${kind}`, text: `it.concurrent(${value});` },
        { name: `other chain ${kind}`, text: `it.each(data).skip(${value});` },
        { name: `namespace receiver ${kind}`, text: `vitest.it(${value});` },
        { name: `namespace modifier chain ${kind}`, text: `vitest.it.skip(${value});` },
        { name: `test fails each chain ${kind}`, text: `test.fails.each(data)(${value});` },
        { name: `describe fails each chain ${kind}`, text: `describe.fails.each(data)(${value});` },
        { name: `it only each chain ${kind}`, text: `it.only.each(data)(${value});` },
        { name: `title outside call ${kind}`, text: `const message = ${value}; it("neutral");` },
        { name: `second argument ${kind}`, text: `it("neutral", ${value});` },
        { name: `modifier second argument ${kind}`, text: `it.skip("neutral", ${value});` },
        {
          name: `each returned-call second argument ${kind}`,
          text: `it.each(data)("neutral", ${value});`,
        },
      ];
    }),
  ];
  for (const candidate of negativeLiteralCases) {
    it(`U-CODE-011: negative boundary ${candidate.name}`, () => {
      expectLanguageViolation(candidate.text);
    });
  }

  for (const kind of literalKinds) {
    it(`U-CODE-011: dynamic title expression remains checked (${kind})`, () => {
      expectLanguageViolation(`it(${literal(kind, machineText)} + suffix);`);
    });
  }

  it(`U-CODE-011: template expression remains checked`, () => {
    const expression = ["bad-rule — ", "警告", ": $", "{value}"].join("");
    expectLanguageViolation(`it(\`${expression}\`);`);
  });
});
