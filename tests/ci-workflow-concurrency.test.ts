import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

// PR で起動する workflow は、同じ ref の古い head の run を取り消して runner の滞留を防ぐ。
// main では取り消さない (main の run を落とすと証跡が欠ける)。
// working tree は読まず、HEAD の git object から読む (live repo root 参照を避ける)。
const WORKFLOWS_PREFIX = ".github/workflows/";
const DOLLAR = "$";
const CANCEL_EXPR = `${DOLLAR}{{ github.ref != 'refs/heads/main' }}`;
const GROUP_EXPR = `${DOLLAR}{{ github.workflow }}-${DOLLAR}{{ github.head_ref || github.ref }}`;
const PR_EVENTS = ["pull_request", "pull_request_target"];
// merge-hold.yml は status を書く job を PR ごとに直列化する (L6 merge-readiness-required-check §7、I12)。
// 取り消すと同じ PR のラベルの event が落ちるので、workflow 単位の cancel 規則の代わりに
// 下の専用の検査 (workflow 単位の定数 group、cancel-in-progress: false) を適用する。
const SERIALIZED_STATUS_WRITERS = ["merge-hold.yml"];

function listWorkflowFiles(): string[] {
  return execFileSync("git", ["ls-tree", "--name-only", "HEAD", "--", WORKFLOWS_PREFIX], {
    encoding: "utf8",
  })
    .split("\n")
    .filter((p) => p.length > 0)
    .map((p) => p.slice(WORKFLOWS_PREFIX.length))
    .filter((f) => /\.ya?ml$/.test(f));
}

function readWorkflow(file: string): string {
  return execFileSync("git", ["show", `HEAD:${WORKFLOWS_PREFIX}${file}`], { encoding: "utf8" });
}

type Workflow = { on?: unknown; concurrency?: { group?: unknown; "cancel-in-progress"?: unknown } };

function isPrTriggered(on: unknown): boolean {
  if (typeof on === "string") return PR_EVENTS.includes(on);
  if (Array.isArray(on)) return on.some((e) => typeof e === "string" && PR_EVENTS.includes(e));
  if (on !== null && typeof on === "object") return PR_EVENTS.some((e) => e in on);
  return false;
}

function hasSafeConcurrency(wf: Workflow): boolean {
  const c = wf.concurrency;
  return (
    typeof c?.group === "string" &&
    c.group.includes(GROUP_EXPR) &&
    c["cancel-in-progress"] === CANCEL_EXPR
  );
}

describe("CI workflow concurrency (superseded run の取り消し)", () => {
  it("isPrTriggered は string / array / mapping の 3 形式を検出する", () => {
    expect(isPrTriggered("pull_request")).toBe(true);
    expect(isPrTriggered(["push", "pull_request"])).toBe(true);
    expect(isPrTriggered({ push: null, pull_request: null })).toBe(true);
    expect(isPrTriggered(parseYaml("on: pull_request\n").on)).toBe(true);
    expect(isPrTriggered(parseYaml("on: [pull_request]\n").on)).toBe(true);
    expect(isPrTriggered(parseYaml("on:\n  pull_request:\n").on)).toBe(true);
    expect(isPrTriggered("push")).toBe(false);
    expect(isPrTriggered(["push"])).toBe(false);
    expect(isPrTriggered({ schedule: [] })).toBe(false);
    expect(isPrTriggered(undefined)).toBe(false);
  });

  it("hasSafeConcurrency は無し・cancel 固定・main 取り消しを拒否する", () => {
    const good = parseYaml(
      `concurrency:\n  group: x-${GROUP_EXPR}\n  cancel-in-progress: ${CANCEL_EXPR}\n`,
    );
    expect(hasSafeConcurrency(good)).toBe(true);
    expect(hasSafeConcurrency({})).toBe(false);
    expect(
      hasSafeConcurrency({ concurrency: { group: GROUP_EXPR, "cancel-in-progress": true } }),
    ).toBe(false);
  });

  const files = listWorkflowFiles();
  const prTriggered = files.filter(
    (f) =>
      !SERIALIZED_STATUS_WRITERS.includes(f) &&
      isPrTriggered((parseYaml(readWorkflow(f)) as Workflow).on),
  );

  it("pull_request で起動する workflow が少なくとも 1 件ある", () => {
    expect(prTriggered.length).toBeGreaterThan(0);
  });

  it.each(prTriggered)("%s は main を取り消さない concurrency を持つ", (file) => {
    const wf = parseYaml(readWorkflow(file)) as Workflow;
    expect(hasSafeConcurrency(wf)).toBe(true);
  });
});

describe("状態を書く workflow の直列化 (merge-hold)", () => {
  it.each(
    SERIALIZED_STATUS_WRITERS,
  )("%s は定数 group で cancel しない workflow 単位の concurrency を持つ", (file) => {
    const wf = parseYaml(readWorkflow(file)) as Workflow & {
      jobs: Record<string, { concurrency?: unknown }>;
    };
    expect(wf.concurrency).toEqual({ group: "merge-hold", "cancel-in-progress": false });
    for (const job of Object.values(wf.jobs)) expect(job.concurrency).toBeUndefined();
  });
});
