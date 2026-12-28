import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ATTESTATION_WORKFLOW_FILE,
  loadGithubCiPolicyDocs,
  resolveGithubCiRuntimeProfile,
} from "../src/lint/load-github-ci-policy-docs.ts";
import { removeTestTree } from "./support/temp-tree.ts";

const workflow = "name: fixture\njobs: {}\n";

function makeWorkflowTree(): string {
  const repo = mkdtempSync(join(tmpdir(), "ut-tdd-ci-policy-docs-"));
  const workflowDir = join(repo, ".github", "workflows");
  const templateDir = join(repo, "docs", "templates", "github", "common");
  mkdirSync(workflowDir, { recursive: true });
  mkdirSync(templateDir, { recursive: true });
  writeFileSync(join(workflowDir, "harness-check.yml"), workflow);
  writeFileSync(join(repo, ATTESTATION_WORKFLOW_FILE), workflow);
  writeFileSync(join(templateDir, "harness-check.yml"), workflow);
  writeFileSync(join(templateDir, "pack-harness-check.yml"), workflow);
  return repo;
}

describe("GitHub CI policy document loader", () => {
  it("resolves source and Pack profiles from package metadata", () => {
    const repo = mkdtempSync(join(tmpdir(), "ut-tdd-ci-policy-profile-"));
    try {
      const packagePath = join(repo, "package.json");
      writeFileSync(packagePath, JSON.stringify({ utTdd: { artifactProfile: "source" } }));
      expect(resolveGithubCiRuntimeProfile(repo)).toBe("source");
      writeFileSync(packagePath, JSON.stringify({ utTdd: { artifactProfile: "pack" } }));
      expect(resolveGithubCiRuntimeProfile(repo)).toBe("pack");
    } finally {
      removeTestTree(repo);
    }
  });

  it("loads source roles and the optional setup builtin in canonical order", () => {
    const repo = makeWorkflowTree();
    try {
      const docs = loadGithubCiPolicyDocs({
        repoRoot: repo,
        runtimeProfile: "source",
        setupBuiltinWorkflow: workflow,
      });
      expect(docs.map(({ file, role, profile }) => [file, role, profile])).toEqual([
        [".github/workflows/harness-check.yml", "runtime", "source"],
        [ATTESTATION_WORKFLOW_FILE, "attestation_runtime", "source"],
        ["docs/templates/github/common/harness-check.yml", "source_template", "source"],
        ["docs/templates/github/common/pack-harness-check.yml", "pack_template", "pack"],
        ["setup-builtin:common/harness-check.yml", "setup_builtin", "source"],
      ]);
      expect(docs.every((doc) => doc.content === workflow)).toBe(true);
    } finally {
      removeTestTree(repo);
    }
  });

  it("keeps C1 file identifiers while source reads moved template contents and Pack ignores product paths", () => {
    const repo = makeWorkflowTree();
    try {
      const oldPath = "docs/templates/github/common/harness-check.yml";
      const moved = join(
        repo,
        "product",
        "parts",
        "templates",
        "github",
        "common",
        "harness-check.yml",
      );
      mkdirSync(join(moved, ".."), { recursive: true });
      writeFileSync(moved, "MOVED-SOURCE\n");
      writeFileSync(join(repo, oldPath), "OLD-SOURCE\n");
      const source = loadGithubCiPolicyDocs({ repoRoot: repo, runtimeProfile: "source" });
      expect(source.find((doc) => doc.role === "source_template")).toMatchObject({
        file: oldPath,
        content: "MOVED-SOURCE\n",
      });
      const pack = loadGithubCiPolicyDocs({ repoRoot: repo, runtimeProfile: "pack" });
      expect(pack.find((doc) => doc.role === "source_template")).toMatchObject({
        file: oldPath,
        content: "OLD-SOURCE\n",
      });
    } finally {
      removeTestTree(repo);
    }
  });

  it("omits source attestation and setup builtin from a Pack load", () => {
    const repo = makeWorkflowTree();
    try {
      const docs = loadGithubCiPolicyDocs({ repoRoot: repo, runtimeProfile: "pack" });
      expect(docs.map(({ role, profile }) => [role, profile])).toEqual([
        ["runtime", "pack"],
        ["source_template", "source"],
        ["pack_template", "pack"],
      ]);
    } finally {
      removeTestTree(repo);
    }
  });
});
