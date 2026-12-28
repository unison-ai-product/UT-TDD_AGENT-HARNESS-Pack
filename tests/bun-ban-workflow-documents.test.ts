import { describe, expect, it } from "vitest";
import { loadNodeBanDocuments } from "../src/lint/bun-permanent-ban.ts";

describe("bun permanent ban: workflow documents", () => {
  const { workflows, debtBaseline } = loadNodeBanDocuments();

  it("loads repository workflows as source and the distributed templates as pack", () => {
    const files = workflows.map((workflow) => workflow.file);
    expect(files).toEqual([...new Set(files)].sort());
    expect(files.every((file) => /\.ya?ml$/i.test(file))).toBe(true);
    for (const workflow of workflows) {
      const source = workflow.file.startsWith(".github/workflows/");
      expect(workflow).toMatchObject(
        source
          ? { profile: "source", role: "runtime" }
          : { profile: "pack", role: "pack_template" },
      );
      if (!source) expect(workflow.file).toContain("/templates/github/");
    }
    expect(files).toContain(".github/workflows/harness-check.yml");
    expect(files.some((file) => file.endsWith("/common/pack-harness-check.yml"))).toBe(true);
  });

  it("reads the debt baseline from the governance documents", () => {
    expect(debtBaseline).toContain("bun-migration-debt.v1");
  });
});
