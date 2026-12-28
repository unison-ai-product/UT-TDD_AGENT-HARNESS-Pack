import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadGithubCiPolicyDocs } from "../src/lint/load-github-ci-policy-docs.ts";
import { loadTemplates } from "../src/setup/node-setup-deps.ts";
import { BUILTIN_GITHUB_TEMPLATES } from "../src/setup/templates.ts";

describe("TPR-003 setup template roots", () => {
  it.each([
    {
      layout: "old-only",
      putOldA: true,
      putOldB: true,
      putNewA: false,
      putNewB: false,
      expectedA: "old-A",
      expectedB: "old-B",
    },
    {
      layout: "new-only",
      putOldA: false,
      putOldB: false,
      putNewA: true,
      putNewB: true,
      expectedA: "new-A",
      expectedB: "new-B",
    },
    {
      layout: "split",
      putOldA: true,
      putOldB: false,
      putNewA: false,
      putNewB: true,
      expectedA: "old-A",
      expectedB: "new-B",
    },
    {
      layout: "both",
      putOldA: true,
      putOldB: true,
      putNewA: true,
      putNewB: true,
      expectedA: "new-A",
      expectedB: "new-B",
    },
  ] as const)("CANDIDATE-U-TGROOT-009: $layout preserves required template roles and contents", (fixture) => {
    const repo = mkdtempSync(join(tmpdir(), "ut-tdd-setup-dual-template-"));
    try {
      mkdirSync(join(repo, "docs", "templates", "adapter"), { recursive: true });
      writeFileSync(
        join(repo, "package.json"),
        JSON.stringify({ utTdd: { artifactProfile: "source" } }),
      );
      const oldRoot = join(repo, "docs", "templates", "github");
      const movedRoot = join(repo, "product", "parts", "templates", "github");
      if (fixture.putOldA || fixture.putOldB)
        mkdirSync(join(oldRoot, "common"), { recursive: true });
      if (fixture.putNewA || fixture.putNewB)
        mkdirSync(join(movedRoot, "common"), { recursive: true });
      if (fixture.putOldA) writeFileSync(join(oldRoot, "common", "harness-check.yml"), "old-A\n");
      if (fixture.putOldB)
        writeFileSync(join(oldRoot, "common", "pack-harness-check.yml"), "old-B\n");
      if (fixture.putNewA) writeFileSync(join(movedRoot, "common", "harness-check.yml"), "new-A\n");
      if (fixture.putNewB)
        writeFileSync(join(movedRoot, "common", "pack-harness-check.yml"), "new-B\n");
      writeFileSync(join(repo, "docs", "templates", "adapter", "AGENTS.md"), "adapter-custom\n");
      const source = loadTemplates(repo);
      expect(source["common/harness-check.yml"]).toBe(`${fixture.expectedA}\n`);
      expect(source["common/pack-harness-check.yml"]).toBe(`${fixture.expectedB}\n`);
      expect(BUILTIN_GITHUB_TEMPLATES["common/pack-harness-check.yml"]).toBeUndefined();
      expect(source["adapter/AGENTS.md"]).toBe("adapter-custom\n");

      const docs = loadGithubCiPolicyDocs({ repoRoot: repo, runtimeProfile: "source" });
      expect(
        docs.map(({ file, role, profile, content }) => [file, role, profile, content]),
      ).toEqual([
        [
          "docs/templates/github/common/harness-check.yml",
          "source_template",
          "source",
          `${fixture.expectedA}\n`,
        ],
        [
          "docs/templates/github/common/pack-harness-check.yml",
          "pack_template",
          "pack",
          `${fixture.expectedB}\n`,
        ],
      ]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("CANDIDATE-U-TGROOT-009: Pack consumer keeps custom docs and adapter, ignores fake product tree", () => {
    const consumer = mkdtempSync(join(tmpdir(), "ut-tdd-pack-template-dual-"));
    try {
      mkdirSync(join(consumer, "product", "parts", "templates", "github", "common"), {
        recursive: true,
      });
      mkdirSync(join(consumer, "docs", "templates", "github", "common"), { recursive: true });
      mkdirSync(join(consumer, "docs", "templates", "adapter"), { recursive: true });
      writeFileSync(
        join(consumer, "product", "parts", "templates", "github", "common", "harness-check.yml"),
        "fake-product\n",
      );
      writeFileSync(
        join(consumer, "docs", "templates", "github", "common", "harness-check.yml"),
        "consumer-custom\n",
      );
      writeFileSync(
        join(consumer, "docs", "templates", "adapter", "AGENTS.md"),
        "adapter-custom\n",
      );
      const pack = loadTemplates(consumer);
      expect(pack["common/harness-check.yml"]).toBe("consumer-custom\n");
      expect(pack["adapter/AGENTS.md"]).toBe("adapter-custom\n");
      expect(pack["common/recovery.md"]).toBe(BUILTIN_GITHUB_TEMPLATES["common/recovery.md"]);
    } finally {
      rmSync(consumer, { recursive: true, force: true });
    }
  });

  it("CANDIDATE-U-TGROOT-009: asserts required-key loss for unrelated-only old and new roots", () => {
    const repo = mkdtempSync(join(tmpdir(), "ut-tdd-setup-dual-missing-"));
    try {
      mkdirSync(join(repo, "docs", "templates", "github", "other"), { recursive: true });
      mkdirSync(join(repo, "product", "parts", "templates", "github", "other"), {
        recursive: true,
      });
      writeFileSync(
        join(repo, "package.json"),
        JSON.stringify({ utTdd: { artifactProfile: "source" } }),
      );
      writeFileSync(
        join(repo, "docs", "templates", "github", "other", "README.md"),
        "old unrelated\n",
      );
      writeFileSync(
        join(repo, "product", "parts", "templates", "github", "other", "README.md"),
        "new unrelated\n",
      );
      const actual = loadTemplates(repo);
      const expectedKeys = [
        "common/harness-check.yml",
        "common/pack-harness-check.yml",
        "team/CODEOWNERS",
      ];
      const missing = expectedKeys.filter((key) => !Object.hasOwn(actual, key));
      expect(missing).toEqual(["common/pack-harness-check.yml"]);
      expect(actual["common/pack-harness-check.yml"]).toBeUndefined();
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
