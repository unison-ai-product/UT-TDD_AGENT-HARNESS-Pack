import { describe, expect, it } from "vitest";
import { analyzeDddTddRules } from "../src/lint/ddd-tdd-rules.ts";

const STRONG_HELPER = "function h() { expect(1).toBe(1); }";
const MISSING = "Test cases must contain an explicit expect/assert oracle.";
const WEAK = "Test cases must not rely only on toBeTruthy/toBeFalsy weak assertions.";

function oracleViolations(text: string) {
  return analyzeDddTddRules({
    policy: null,
    workflowDocs: [],
    docs: [{ path: "dev/tests/scope-fixture.test.ts", scope: "test", text }],
    l7Text: "",
    l8Text: "",
  }).violations.filter((violation) => violation.rule === "test-oracle-strength");
}

describe("oracle helper resolution: scope bindings", () => {
  it.each([
    ["for", "for (let h = noop; ready(); ) { h(); }"],
    ["for-in", "for (const h in table) { h(); }"],
    ["for-of", "for (const h of [noop]) { h(); }"],
    ["catch", "try { run(); } catch (h) { h(); }"],
    ["destructuring", "const { a: [h] } = table; h();"],
    ["switch case", "switch (kind) { case 1: const h = noop; h(); }"],
    ["function-scoped var", "if (ready()) { var h = noop; } h();"],
    ["class", "class h {} h();"],
  ])("treats a %s binding as a shadow of the outer helper", (_name, body) => {
    const text = `${STRONG_HELPER}\nit("shadowed", () => { ${body} });`;
    expect(oracleViolations(text).map((violation) => violation.message)).toEqual([MISSING]);
  });

  it.each([
    ["for", "for (let i = 0; i < 1; i += 1) { h(); }"],
    ["for with an existing variable", "let i; for (i = 0; i < 1; i += 1) { h(); }"],
    ["for-in", "for (const key in table) { h(); }"],
    ["for-of", "for (const item of [1]) { h(); }"],
  ])("resolves the outer helper inside a %s loop", (_name, body) => {
    expect(oracleViolations(`${STRONG_HELPER}\nit("loop", () => { ${body} });`)).toEqual([]);
  });

  it.each([
    ["for-of target", "for (h of [noop]) { run(); }"],
    ["array destructuring target", "[h] = [noop];"],
    ["object destructuring target", "({ h } = table);"],
    ["increment", "h++;"],
  ])("rejects a helper that is written through a %s", (_name, write) => {
    const text = `${STRONG_HELPER}\n${write}\nit("written", () => { h(); });`;
    expect(oracleViolations(text).map((violation) => violation.message)).toEqual([MISSING]);
  });

  it("reports the line of the test call for missing and weak oracles", () => {
    const text = [
      'it("missing", () => {});',
      "",
      'test("weak", () => { expect(1).toBeTruthy(); });',
    ].join("\n");
    expect(oracleViolations(text)).toEqual([
      {
        path: "dev/tests/scope-fixture.test.ts",
        line: 1,
        rule: "test-oracle-strength",
        message: MISSING,
      },
      {
        path: "dev/tests/scope-fixture.test.ts",
        line: 3,
        rule: "test-oracle-strength",
        message: WEAK,
      },
    ]);
  });
});
