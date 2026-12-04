/**
 * issue #2084 (PO 承認済み 2026-12-01): harness-check-static の権限は `contents: read` と
 * `issues: read` だけ。FR-081 の `roadmap check` が親 Issue の存在を GITHUB_TOKEN で読むため。
 */
import { describe, expect, it } from "vitest";
import { analyzeGithubCiPolicy, loadGithubCiPolicyDocs } from "../src/lint/github-ci-policy.ts";
import { mutateJob } from "./support/github-workflow-fixture.ts";
import { headSnapshotRoot } from "./support/workspace-roots.ts";

const RUNTIME_FILE = ".github/workflows/harness-check.yml";
const DETAIL =
  "jobs.harness-check-static must match its fail-close Linux split manifest and need exactly classify";
function loadSourceDocs(repoRoot: string) {
  return loadGithubCiPolicyDocs({ repoRoot, runtimeProfile: "source" });
}
const sourceDocs = loadSourceDocs(headSnapshotRoot());
const runtime = sourceDocs.find((doc) => doc.file === RUNTIME_FILE);

function withRuntime(content: string) {
  return sourceDocs.map((doc) => (doc.file === RUNTIME_FILE ? { ...doc, content } : doc));
}

describe("Issue #2084: harness-check-static permissions", () => {
  it("U-CIPOL-020ak: the repository workflow passes with exactly {contents: read, issues: read}", () => {
    expect(runtime).toBeDefined();
    expect(analyzeGithubCiPolicy(sourceDocs).violations).toEqual([]);
  });

  it.each([
    ["missing", undefined],
    ["issues write", { contents: "read", issues: "write" }],
    ["contents write", { contents: "write", issues: "read" }],
    ["extra scope", { contents: "read", issues: "read", actions: "read" }],
    ["issues only", { issues: "read" }],
    ["scalar", "read-all"],
  ])("U-CIPOL-020al: rejects static job permissions: %s", (_label, permissions) => {
    const malformed = mutateJob(runtime?.content ?? "", "harness-check-static", (job) => {
      if (permissions === undefined) delete job.permissions;
      else job.permissions = permissions;
    });
    expect(analyzeGithubCiPolicy(withRuntime(malformed)).violations).toContainEqual({
      file: RUNTIME_FILE,
      profile: "source",
      reason: "missing_runtime_leg",
      detail: DETAIL,
    });
  });

  it("U-CIPOL-020am: rejects permissions on any other Linux split job", () => {
    const malformed = mutateJob(runtime?.content ?? "", "harness-check-linux", (job) => {
      job.permissions = { contents: "read", issues: "read" };
    });
    expect(analyzeGithubCiPolicy(withRuntime(malformed)).violations.map((v) => v.reason)).toContain(
      "missing_runtime_leg",
    );
  });

  it.each([
    { contents: "write", issues: "write" },
    { contents: "read" },
    {},
  ])("U-CIPOL-020an: rejects job-level permissions on the aggregate job: %j", (permissions) => {
    const malformed = mutateJob(runtime?.content ?? "", "harness-check", (job) => {
      job.permissions = permissions;
    });
    expect(analyzeGithubCiPolicy(withRuntime(malformed)).violations).toContainEqual({
      file: RUNTIME_FILE,
      profile: "source",
      reason: "missing_permission",
      detail: "jobs.harness-check must not carry job-level permissions",
    });
  });
});
