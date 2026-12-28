import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

/**
 * Harness Policy Guard 段 A の本番の配線 (issue #2556)。
 * oracle: CANDIDATE-U-HPG-024 (L7 §5)。本物の harness-check.yml を静的に読む。
 */
interface Step {
  name?: string;
  env?: Record<string, string>;
  run?: string;
  if?: string;
}
interface Job {
  permissions?: Record<string, string>;
  steps?: Step[];
}

const workflow = parse(readFileSync(".github/workflows/harness-check.yml", "utf8")) as {
  jobs: Record<string, Job>;
};
const job = workflow.jobs["harness-check-pr-discipline"] as Job;
const step = job.steps?.find((item) => item.name === "harness-policy (段 A)");

describe("harness-policy 段 A の workflow 配線", () => {
  it("CANDIDATE-U-HPG-024: 段 A は harness-check-pr-discipline の step で、入口の script を呼ぶ", () => {
    expect(step?.run).toContain("dev/scripts/harness-policy-stage-a.mjs");
    expect(step?.if).toContain("github.event_name == 'pull_request'");
    const owners = Object.entries(workflow.jobs)
      .filter(([, item]) => item.steps?.some((s) => s.name === "harness-policy (段 A)"))
      .map(([name]) => name);
    expect(owners).toEqual(["harness-check-pr-discipline"]);
  });

  it("CANDIDATE-U-HPG-024: env は secrets を参照せず、LLM provider の key も無い", () => {
    const text = JSON.stringify(step?.env ?? {});
    expect(text).not.toMatch(/secrets\./u);
    expect(text).not.toMatch(/_API_KEY/u);
    expect(step?.env?.GH_TOKEN).toBe(["$", "{{ github.token }}"].join(""));
    const script = readFileSync("dev/scripts/harness-policy-stage-a.mjs", "utf8");
    expect(script).not.toMatch(/_API_KEY|secrets\./u);
  });

  it("CANDIDATE-U-HPG-024: 足した権限は statuses: write だけで、新しい workflow ファイルは増えない", () => {
    expect(job.permissions).toEqual({ contents: "read", statuses: "write" });
    const referencing = readdirSync(".github/workflows").filter(
      (file) =>
        file.endsWith(".yml") &&
        readFileSync(`.github/workflows/${file}`, "utf8").includes("harness-policy-stage-a"),
    );
    expect(referencing).toEqual(["harness-check.yml"]);
    for (const [name, item] of Object.entries(workflow.jobs)) {
      if (name !== "harness-check-pr-discipline")
        expect(item.permissions?.statuses).toBeUndefined();
    }
  });
});
