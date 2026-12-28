import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildCleanDistributionPlan, emitSetup, planSetup } from "../src/setup/index.ts";
import { nodeSetupDeps } from "../src/setup/node-setup-deps.ts";
import { BUILTIN_GITHUB_TEMPLATES } from "../src/setup/templates.ts";
import { placedAuthoringSourcePath } from "../src/shared/design-root.ts";

describe("setup .gitattributes distribution", () => {
  it("U-SETUP-004b3: emits stable builtin bytes and honors consumer overrides", () => {
    // disk の template は旧配置にも移動先 (目標構造の写し) にも無い (#2876)。
    const legacyTemplate = "docs/templates/github/common/.gitattributes";
    for (const path of [
      legacyTemplate,
      placedAuthoringSourcePath(legacyTemplate) ?? legacyTemplate,
    ]) {
      expect(existsSync(join(process.cwd(), path))).toBe(false);
    }
    const builtin = BUILTIN_GITHUB_TEMPLATES["common/.gitattributes"];
    const repo = mkdtempSync(join(tmpdir(), "ut-tdd-setup-gitattributes-"));
    try {
      const deps = nodeSetupDeps(repo);
      emitSetup(planSetup("0-A", { dryRun: false }), deps.templates, {
        ...deps,
        isInteractive: false,
      });
      const emitted = readFileSync(join(repo, ".gitattributes"), "utf8");
      expect(emitted).toBe(builtin);
      expect(Buffer.byteLength(emitted, "utf8")).toBe(230);
      expect(createHash("sha256").update(emitted).digest("hex")).toBe(
        "1e39fd04d7b56e1eaa1f58264abe549cb4906c8084b9e03fc835c3626772b0ef",
      );

      const overrideRepo = mkdtempSync(join(tmpdir(), "ut-tdd-setup-override-"));
      try {
        const overridePath = join(
          overrideRepo,
          "docs",
          "templates",
          "github",
          "common",
          ".gitattributes",
        );
        mkdirSync(join(overrideRepo, "docs", "templates", "github", "common"), {
          recursive: true,
        });
        const override = "# consumer-owned attributes\n*.local text eol=crlf\n";
        writeFileSync(overridePath, override, "utf8");
        const overrideDeps = nodeSetupDeps(overrideRepo);
        emitSetup(planSetup("0-A", { dryRun: false }), overrideDeps.templates, {
          ...overrideDeps,
          isInteractive: false,
        });
        expect(readFileSync(join(overrideRepo, ".gitattributes"), "utf8")).toBe(override);
      } finally {
        rmSync(overrideRepo, { recursive: true, force: true });
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("U-SETUP-011b3: Pack source includes builtin and excludes the duplicate template", () => {
    const sourcePaths = execFileSync("git", ["ls-files"], {
      cwd: process.cwd(),
      encoding: "utf8",
    })
      .trim()
      .split(/\r?\n/);
    const plan = buildCleanDistributionPlan({ sourceTag: "gitattributes", paths: sourcePaths });
    expect(sourcePaths).not.toContain("product/parts/templates/github/common/.gitattributes");
    expect(plan.artifactPaths).not.toContain("docs/templates/github/common/.gitattributes");
    expect(plan.artifactPaths).toContain("src/setup/templates.ts");
    expect(plan.artifactPaths).toContain(".gitattributes");
  });
});
