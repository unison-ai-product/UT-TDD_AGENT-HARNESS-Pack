import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  aggregateMutations,
  aggregateStructureViolations,
  continueOnErrorMutations,
  continueOnErrorViolations,
  githubTrackedPreflight,
  runAggregateGate,
  trackedGithubFiles,
} from "./support/ci-job-split-aggregate.ts";
import {
  cloneWorkflow,
  expectedAggregateNeeds,
  expectedJobByStep,
  expectedSplitJobs,
  extractExecutionPlan,
  linuxJobs,
  manifest,
  mutations,
  planDiffers,
  plansEqual,
  stepPlacementViolations,
  workflow,
} from "./support/ci-job-split-fixture.ts";
import { c1Gov } from "./support/placed-repo-path.ts";
import { removeTestTree } from "./support/temp-tree.ts";

function assertSplitJobs(): void {
  expect(Object.keys(workflow.jobs)).toEqual(expect.arrayContaining(expectedSplitJobs));
}

function allSuccess(): Record<string, string> {
  return Object.fromEntries(expectedAggregateNeeds.map((jobId) => [jobId, "success"]));
}

function expectAggregateExit(
  lane: string,
  results: Record<string, string>,
  status: number | "nonzero",
): void {
  const result = runAggregateGate(workflow, results, lane);
  expect(result.error).toBeUndefined();
  expect(result.status).not.toBeNull();
  if (status === "nonzero") expect(result.status).not.toBe(0);
  else expect(result.status, `${result.stdout}${result.stderr}`).toBe(status);
}

describe("Issue #1981 Red: harness-check Linux job split", () => {
  it("CANDIDATE-U-CISPLIT-034: gates early L6 completion on full lane and retains doctor", () => {
    const pullRequest = extractExecutionPlan(workflow, "full", "pull_request");
    const push = extractExecutionPlan(workflow, "full", "push");
    const docPullRequest = extractExecutionPlan(workflow, "doc", "pull_request");
    const docPush = extractExecutionPlan(workflow, "doc", "push");
    const early = (plan: typeof pullRequest) =>
      plan.filter((entry) => entry.check_id === "l6-completion-early");
    expect(early(pullRequest)).toHaveLength(1);
    expect(early(push)).toHaveLength(1);
    expect(early(docPullRequest)).toHaveLength(0);
    expect(early(docPush)).toHaveLength(0);
    expect(early(pullRequest)[0]?.continue_on_error).toBe(false);
    expect(pullRequest.some((entry) => entry.check_id === "doctor-full")).toBe(true);
    expect(push.some((entry) => entry.check_id === "doctor-full")).toBe(true);
    expect(early(pullRequest)[0]?.command).toEqual(expect.stringContaining("checkL6Completion"));
  });

  it("CANDIDATE-U-CISPLIT-035: runs the extracted command against draft and confirmed temp repos", () => {
    const entry = extractExecutionPlan(workflow, "full", "pull_request").find(
      (item) => item.check_id === "l6-completion-early",
    );
    expect(typeof entry?.command).toBe("string");
    if (!entry || typeof entry.command !== "string") throw new Error("early command missing");
    const staticJob = workflow.jobs["harness-check-static"];
    const steps = staticJob?.steps ?? [];
    const installIndex = steps.findIndex((step) => step.name === "install deps (frozen)");
    expect(steps[installIndex + 1]?.name).toBe("l6-completion-early");
    expect(steps[installIndex + 2]?.name).toBe("typecheck (tsc --noEmit)");

    const root = mkdtempSync(join(tmpdir(), "ut-tdd-l6-early-command-"));
    try {
      const match = entry.command.match(/^node --input-type=module -e '([\s\S]*)'$/);
      expect(match?.[1]).toContain("checkL6Completion(process.cwd())");
      const script = match?.[1];
      if (!script) throw new Error("early command JavaScript missing");
      const writeFixture = (path: string, contents: string) => {
        const absolute = join(root, path);
        mkdirSync(dirname(absolute), { recursive: true });
        writeFileSync(absolute, contents, "utf8");
      };
      symlinkSync(join(process.cwd(), "src"), join(root, "src"), "junction");
      symlinkSync(join(process.cwd(), "node_modules"), join(root, "node_modules"), "junction");
      const status = "confirmed";
      const l6Path = "dev/docs/design/harness/L6-function-design/L6-fixture.md";
      const l6 = (docStatus: string) =>
        `---\nstatus: ${docStatus}\nissue: 1035\npair_artifact: dev/docs/test-design/harness/L7-unit/L7-unit-test-design.md\n---\nL6 contract marker: resolve(input: string) => Result. DbC pre/post. Oracle family U-L6COMP-010.\n`;
      const l7 = `---\nlayer: L6\nexecuted_at_layer: L7\nartifact_type: test_design\nstatus: confirmed\n---\nL6-fixture.md\n`;
      const gate = "| Gate | Status | Evidence |\n|---|---|---|\n| G6 | PASS | A-200 |\n";
      writeFixture(l6Path, l6(status));
      writeFixture("dev/docs/test-design/harness/L7-unit/L7-unit-test-design.md", l7);
      writeFixture(c1Gov("gate-design"), gate);
      const command = (source: string) =>
        spawnSync(process.execPath, ["--input-type=module", "-e", source], {
          cwd: root,
          encoding: "utf8",
          windowsHide: true,
        });
      writeFixture(l6Path, l6("draft"));
      const draftResult = command(script);
      expect(draftResult.status, `${draftResult.stdout}${draftResult.stderr}`).toBe(1);
      writeFixture(l6Path, l6(status));
      const confirmedResult = command(script);
      expect(confirmedResult.status, `${confirmedResult.stdout}${confirmedResult.stderr}`).toBe(0);
      const linux = workflow.jobs["harness-check-linux"]?.if ?? "";
      const windows = workflow.jobs["harness-check-windows"]?.if ?? "";
      expect(linux).toContain("needs.harness-check-static.result == 'success'");
      expect(windows).toContain("needs.harness-check-static.result == 'success'");
      for (const condition of [linux, windows]) {
        expect(condition).toMatch(
          /github\.event_name != 'pull_request'.*needs\.harness-check-static\.result == 'success'/,
        );
        expect(condition.includes("github.event_name != 'pull_request'")).toBe(true);
        expect(condition.includes("github.event_name == 'pull_request'")).toBe(false);
      }
      const moved = structuredClone(workflow);
      const movedSteps = moved.jobs["harness-check-static"]?.steps ?? [];
      const earlyIndex = movedSteps.findIndex((step) => step.name === "l6-completion-early");
      const [earlyStep] = movedSteps.splice(earlyIndex, 1);
      const typecheckIndex = movedSteps.findIndex(
        (step) => step.name === "typecheck (tsc --noEmit)",
      );
      if (earlyStep) movedSteps.splice(typecheckIndex + 1, 0, earlyStep);
      expect(stepPlacementViolations(moved)).toContain("l6-completion-early-position");
    } finally {
      unlinkSync(join(root, "src"));
      unlinkSync(join(root, "node_modules"));
      removeTestTree(root);
    }
  });
  it("precondition: YAML, static manifest, Git/Bash fixtures, and current-YAML mutations are valid", () => {
    expect(githubTrackedPreflight).toMatch(/^git version /);
    expect(trackedGithubFiles.filter((path) => /branch[-_ ]protection/i.test(path))).toEqual([]);
    // #2084 (FR-081): static job の roadmap check を全 lane/event に 1 件ずつ足した。
    // #2179 (G2): 単位ごとの JSON 報告の upload (static と linux の 2 step) を全 lane/event に足した。
    // #2159 (FR-080): static job の derived regenerate check も同様に 1 件ずつ足した。
    // #2074 (FR-084): static job の autofix check も同様に 1 件ずつ足した。
    // #2524: 完了印の write と upload (pr-discipline・static・linux の 3 job × 2 step) を全 lane/event に足した。
    // #2556: pr-discipline job の harness-policy (段 A) を pull_request の full/doc lane に 1 件ずつ足した。
    expect(manifest.full.pull_request).toHaveLength(27);
    expect(manifest.full.push).toHaveLength(24);
    expect(manifest.doc.pull_request).toHaveLength(23);
    expect(manifest.doc.push).toHaveLength(20);

    for (const mutated of mutations.removed)
      expect(planDiffers(mutated, "full", "pull_request")).toBe(true);
    for (const mutated of mutations.condition)
      expect(planDiffers(mutated, "full", "push")).toBe(true);
    expect(planDiffers(mutations.duplicateLint, "full", "push")).toBe(true);
    for (const mutated of mutations.inputs)
      expect(planDiffers(mutated, "full", "pull_request")).toBe(true);

    const unknown = cloneWorkflow();
    const unknownLinux = unknown.jobs["harness-check-linux"];
    if (!unknownLinux) throw new Error("precondition: Linux workflow job missing");
    const unknownSteps = unknownLinux.steps;
    if (!unknownSteps) throw new Error("precondition: Linux workflow steps missing");
    unknownSteps.push({ name: "unmanifested check", run: "true" });
    expect(() => extractExecutionPlan(unknown, "full", "pull_request")).toThrow(
      "unmanifested Linux step: unmanifested check",
    );
    const inheritedEnv = cloneWorkflow();
    const inheritedLinux = inheritedEnv.jobs["harness-check-linux"];
    if (!inheritedLinux) throw new Error("precondition: Linux workflow job missing");
    inheritedLinux.env = { CONTRACT_PROBE: "$" + "{{ github.sha }}" };
    expect(planDiffers(inheritedEnv, "full", "pull_request")).toBe(true);
  });

  it("U-CISPLIT-001: fixed pre-split manifest matches all four lane/event plans", () => {
    for (const lane of ["full", "doc"] as const) {
      for (const event of ["pull_request", "push"] as const) {
        expect(plansEqual(extractExecutionPlan(workflow, lane, event), manifest[lane][event])).toBe(
          true,
        );
      }
    }
  });

  it("U-CISPLIT-002: required-check removal changes the plan after split", () => {
    for (const mutated of mutations.removed)
      expect(planDiffers(mutated, "full", "pull_request")).toBe(true);
    assertSplitJobs();
  });

  it("U-CISPLIT-003: lane/event condition changes alter the plan after split", () => {
    for (const mutated of mutations.condition)
      expect(planDiffers(mutated, "full", "push")).toBe(true);
    assertSplitJobs();
  });

  it("U-CISPLIT-004: duplicating a check across Linux jobs changes the plan", () => {
    expect(planDiffers(mutations.duplicateLint, "full", "push")).toBe(true);
    assertSplitJobs();
  });

  it("U-CISPLIT-005: command and environment changes alter the plan after split", () => {
    for (const mutated of mutations.inputs)
      expect(planDiffers(mutated, "full", "pull_request")).toBe(true);
    assertSplitJobs();
  });

  it("U-CISPLIT-006: aggregate fails for any skipped job in either lane", () => {
    const success = allSuccess();
    for (const lane of ["full", "doc"] as const) {
      expectAggregateExit(lane, success, 0);
      for (const jobId of expectedAggregateNeeds)
        expectAggregateExit(lane, { ...success, [jobId]: "skipped" }, "nonzero");
    }
  });

  it("U-CISPLIT-007: aggregate rejects invalid lanes and unsuccessful classify", () => {
    const success = allSuccess();
    for (const lane of ["", "Full", "docs", "unknown"])
      expectAggregateExit(lane, success, "nonzero");
    for (const result of ["failure", "cancelled", "skipped"])
      expectAggregateExit("full", { ...success, classify: result }, "nonzero");
    expectAggregateExit("full", success, 0);
    expectAggregateExit("doc", success, 0);
  });

  it("U-CISPLIT-008: aggregate fails on failure or cancellation from any job", () => {
    const success = allSuccess();
    for (const jobId of expectedAggregateNeeds) {
      for (const result of ["failure", "cancelled"])
        expectAggregateExit("full", { ...success, [jobId]: result }, "nonzero");
    }
  });

  it("U-CISPLIT-009: aggregate structure and its three mutations are rejected", () => {
    for (const mutated of aggregateMutations)
      expect(aggregateStructureViolations(mutated).length).toBeGreaterThan(0);
    expect(aggregateStructureViolations(workflow)).toEqual([]);
    expect(workflow.jobs["harness-check"]).toBeDefined();
    expect(Object.keys(workflow.jobs)).toEqual(expect.arrayContaining(expectedSplitJobs));
  });

  it("U-CISPLIT-010: classify runs once in its Linux job and is consumed through needs", () => {
    const calls = (parsed: typeof workflow) =>
      linuxJobs(parsed).flatMap(([jobId, job]) =>
        (job.steps ?? [])
          .filter((step) => step.run?.includes("github classify-changes"))
          .map(() => jobId),
      );
    expect(calls(mutations.duplicateClassify)).not.toEqual(["classify"]);
    assertSplitJobs();
    expect(calls(workflow)).toEqual(["classify"]);
    const classify = workflow.jobs.classify;
    if (!classify) throw new Error("precondition: classify job missing");
    const classifyStep = classify.steps?.find((step) => step.id === "classify");
    expect(classifyStep?.run).toContain("github classify-changes");
    expect(classify.outputs?.lane).toBe("$" + "{{ steps.classify.outputs.lane }}");
    for (const jobId of [
      "harness-check-pr-discipline",
      "harness-check-static",
      "harness-check-linux",
    ]) {
      const job = workflow.jobs[jobId];
      if (!job) throw new Error(`precondition: split job missing: ${jobId}`);
      // fail-fast (L6 ci-unit-selection §10.1): 回帰の job だけは、軽量 2 単位の結果を待つ needs も持つ
      expect(job.needs).toEqual(
        jobId === "harness-check-linux"
          ? ["classify", "harness-check-pr-discipline", "harness-check-static"]
          : ["classify"],
      );
      expect((job.steps ?? []).some((step) => step.if?.includes("steps.classify"))).toBe(false);
    }
    expect(JSON.stringify(workflow.jobs)).not.toMatch(/outputs\.lane\s*!=/);
  });

  it("U-CISPLIT-011: step placement, handoffs, and order match the split", () => {
    expect(stepPlacementViolations(mutations.movedDoctor)).toContain(
      "job:doctor (governance hard gates):harness-check-static",
    );
    expect(stepPlacementViolations(workflow)).toEqual([]);
    for (const [stepName, jobId] of Object.entries(expectedJobByStep)) {
      const matches = linuxJobs(workflow).flatMap(([candidateJob, job]) =>
        (job.steps ?? []).filter((step) => step.name === stepName).map(() => candidateJob),
      );
      expect(matches).toEqual([jobId]);
    }
  });

  it("U-CISPLIT-012: step/job continuation mutations fail while explicit false passes", () => {
    for (const mutated of continueOnErrorMutations.mutations)
      expect(continueOnErrorViolations(mutated).length).toBeGreaterThan(0);
    expect(continueOnErrorViolations(continueOnErrorMutations.explicitFalse)).toEqual([]);
    expect(continueOnErrorViolations(workflow)).toEqual([]);
    assertSplitJobs();
  });
});
