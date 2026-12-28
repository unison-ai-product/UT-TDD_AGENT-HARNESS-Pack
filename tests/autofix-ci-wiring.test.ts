/**
 * issue #2074: FR-084 / AC-100 の CI 側。L7 `L7-autofix-before-fail-test-design.md` の
 * `CANDIDATE-U-AUTOFIX-020` (b) と、`023` の CI 側 (起点を呼び出し側が渡す) を静的に判定する。
 * 置き場は FR-064 の job 構造に従う (本 oracle は job 名を固定せず、どこかの job にあれば足りる)。
 * CI に書き込み権限を足さない (L7 §5)。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { headSnapshotRoot } from "./support/workspace-roots.ts";

type Step = { name?: string; run?: string; env?: Record<string, string>; [k: string]: unknown };
type Job = { permissions?: Record<string, string>; steps?: Step[]; [k: string]: unknown };
type Workflow = { permissions?: Record<string, string>; jobs: Record<string, Job> };

const workflow = parseYaml(
  readFileSync(join(headSnapshotRoot(), ".github/workflows/harness-check.yml"), "utf8"),
) as Workflow;

// GitHub Actions の式 (biome の noTemplateCurlyInString を避けて組み立てる)。
const expr = (body: string): string => `$\{{ ${body} }}`;

const autofixSteps = Object.entries(workflow.jobs).flatMap(([jobId, job]) =>
  (job.steps ?? [])
    .filter((step) => typeof step.run === "string" && /\bautofix\s+--check\b/.test(step.run))
    .map((step) => ({ jobId, job, step })),
);

describe("Issue #2074: CI の autofix --check (FR-084 oracle 020 b / 023 CI 側)", () => {
  it("CANDIDATE-U-AUTOFIX-020(b): some CI job has exactly one `autofix --check` step", () => {
    expect(autofixSteps.map((s) => s.jobId)).toHaveLength(1);
  });

  it("CANDIDATE-U-AUTOFIX-020(b): the step is fail-close (no swallowed exit, no continue-on-error)", () => {
    const [found] = autofixSteps;
    expect(found).toBeDefined();
    const run = found?.step.run ?? "";
    expect(run).not.toMatch(/\|\|\s*(true|:)|;\s*true\b|--no-fail|set \+e/);
    expect(found?.step["continue-on-error"]).toBeUndefined();
    expect(found?.step.if).toBeUndefined();
  });

  it("CANDIDATE-U-AUTOFIX-023 (CI side): --base comes from the PR base sha or the push before sha, never origin/main", () => {
    const [found] = autofixSteps;
    const run = found?.step.run ?? "";
    const env = found?.step.env ?? {};
    expect(run).toMatch(/autofix\s+--check\s+--base\s+"\$\{?[A-Z_]+\}?"/);
    expect(run).not.toContain("origin/main");
    expect(Object.values(env)).toContain(expr("github.event.pull_request.base.sha"));
    expect(Object.values(env)).toContain(expr("github.event.before"));
    expect(run).toContain("pull_request");
  });

  it("L7 §5: the step adds no write permission to the workflow, its job, or any job", () => {
    // #2556: 例外は harness-policy status を投稿する pr-discipline job の `statuses: write` だけ。
    const owners: Array<[string, Record<string, string> | undefined]> = [
      ["(workflow)", workflow.permissions],
      ...Object.entries(workflow.jobs).map(
        ([id, j]): [string, Record<string, string> | undefined] => [id, j.permissions],
      ),
    ];
    const writes = owners.flatMap(([id, p]) =>
      Object.entries(p ?? {})
        .filter(([, v]) => v !== "read")
        .map(([k, v]) => `${id}:${k}:${v}`),
    );
    expect(writes).toEqual(["harness-check-pr-discipline:statuses:write"]);
    expect(autofixSteps.map((s) => s.jobId)).not.toContain("harness-check-pr-discipline");
    const [found] = autofixSteps;
    expect(found?.step.run ?? "").not.toMatch(/\bgit\s+(push|commit|add)\b|--write|\bgh\s/);
  });
});
