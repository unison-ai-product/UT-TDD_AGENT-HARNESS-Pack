import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { placedRootDir } from "../src/shared/design-root.ts";
import { resolveSkillFiles } from "../src/shared/embedded-skills.ts";
import { removeTestTree } from "./support/temp-tree.ts";

describe("resolveSkillFiles root placement", () => {
  it("keeps old roots and resolves placed skills only in the harness source checkout", () => {
    const oldRoot = mkdtempSync(join(tmpdir(), "ut-skills-old-root-"));
    const sourceRoot = mkdtempSync(join(tmpdir(), "ut-skills-source-root-"));
    const packRoot = mkdtempSync(join(tmpdir(), "ut-skills-pack-root-"));
    const missingPackageRoot = mkdtempSync(join(tmpdir(), "ut-skills-missing-package-"));
    const missingProfileRoot = mkdtempSync(join(tmpdir(), "ut-skills-missing-profile-"));
    const placedRoot = placedRootDir("skills");
    if (!placedRoot) throw new Error("skills placement root is unavailable");

    try {
      mkdirSync(join(oldRoot, "skills"), { recursive: true });
      writeFileSync(join(oldRoot, "skills", "legacy.md"), "legacy", "utf8");

      mkdirSync(join(sourceRoot, "skills"), { recursive: true });
      mkdirSync(join(sourceRoot, placedRoot), { recursive: true });
      writeFileSync(
        join(sourceRoot, "package.json"),
        '{"utTdd":{"artifactProfile":"source"}}',
        "utf8",
      );
      writeFileSync(join(sourceRoot, placedRoot, "moved.md"), "moved", "utf8");

      mkdirSync(join(packRoot, placedRoot), { recursive: true });
      writeFileSync(join(packRoot, "package.json"), '{"utTdd":{"artifactProfile":"pack"}}', "utf8");
      writeFileSync(join(packRoot, placedRoot, "not-consumer.md"), "ignored", "utf8");

      mkdirSync(join(missingPackageRoot, placedRoot), { recursive: true });
      writeFileSync(join(missingPackageRoot, placedRoot, "not-consumer.md"), "ignored", "utf8");
      mkdirSync(join(missingProfileRoot, placedRoot), { recursive: true });
      writeFileSync(join(missingProfileRoot, "package.json"), '{"name":"consumer"}', "utf8");
      writeFileSync(join(missingProfileRoot, placedRoot, "not-consumer.md"), "ignored", "utf8");

      expect(resolveSkillFiles(oldRoot, []).map((file) => file.absolutePath)).toEqual([
        join(oldRoot, "skills", "legacy.md"),
      ]);
      expect(resolveSkillFiles(sourceRoot, []).map((file) => file.absolutePath)).toEqual([
        join(sourceRoot, placedRoot, "moved.md"),
      ]);
      expect(resolveSkillFiles(packRoot, [])).toEqual([]);
      expect(resolveSkillFiles(missingPackageRoot, [])).toEqual([]);
      expect(resolveSkillFiles(missingProfileRoot, [])).toEqual([]);
    } finally {
      removeTestTree(oldRoot);
      removeTestTree(sourceRoot);
      removeTestTree(packRoot);
      removeTestTree(missingPackageRoot);
      removeTestTree(missingProfileRoot);
    }
  });
});
