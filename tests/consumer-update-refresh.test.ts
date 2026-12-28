import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createSetupRefreshHarness } from "./support/consumer-setup-refresh-harness.ts";
import { describe, heavyAfterAll, heavyBeforeAll } from "./support/hook-bounds.ts";

const START = "<!-- UT-TDD:managed:start -->";
const DOCS = ["AGENTS.md", "CLAUDE.md", join(".claude", "CLAUDE.md")];

describe("B03: a runtime update refreshes the generated files", () => {
  let harness: Awaited<ReturnType<typeof createSetupRefreshHarness>>;
  heavyBeforeAll("pack", async () => {
    harness = await createSetupRefreshHarness();
  });
  heavyAfterAll("teardown", () => harness?.remove());

  it("brings managed blocks to the new version, keeps consumer text, and is stable on replay", async () => {
    const current = new Map<string, string>();
    const ownWorkflow = "name: 利用者が直した CI\n";
    await harness.run({
      beforeUpdate: ({ consumerRoot }) => {
        for (const path of DOCS) {
          const text = readFileSync(join(consumerRoot, path), "utf8");
          current.set(path, `# 利用者の規約\n\n${text}`);
          writeFileSync(
            join(consumerRoot, path),
            `# 利用者の規約\n\n${text.replace(START, `${START}\n旧版の文`)}`,
          );
        }
        writeFileSync(join(consumerRoot, ".github/workflows/harness-check.yml"), ownWorkflow);
        rmSync(join(consumerRoot, ".gitignore"));
      },
      afterUpdate: async ({ consumerRoot, nextFixture }) => {
        for (const path of DOCS)
          expect(readFileSync(join(consumerRoot, path), "utf8"), path).toBe(current.get(path));
        expect(
          readFileSync(join(consumerRoot, ".github/workflows/harness-check.yml"), "utf8"),
        ).toBe(ownWorkflow);
        expect(readFileSync(join(consumerRoot, ".gitignore"), "utf8")).toContain(".ut-tdd/");
        const replay = await harness.install(nextFixture, { consumerRoot });
        expect(replay).toMatchObject({ status: "already-installed" });
        expect(replay).not.toHaveProperty("written");
      },
    });
  });
});
