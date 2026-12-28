/**
 * #2321: CANDIDATE-U-CIUPG-009 — PR の文書だけの変更で release-upgrade を省く判定 (fail-close)。
 * 契約: dev/docs/design/harness/L6-function-design/release-harness-development.md §5.3、
 * dev/docs/test-design/harness/L7-unit/L7-release-harness-development-test-design.md §5。
 * 期待値は literal で持つ。
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parse as parseYaml } from "yaml";
import { buildCleanDistributionPlan } from "../src/setup/distribution.ts";
import { selectPackBuildInputs } from "../src/setup/pack-build-inputs.ts";
import {
  RELEASE_UPGRADE_SKIP_PREFIXES,
  releaseUpgradeScope,
} from "../src/shared/change-lane.ts";
import { describe, expect, it } from "./support/hook-bounds.ts";
import { FIXTURE_PACK_BUILD_INPUT_C1_NAMES } from "./support/pack-build-inputs-wiring-oracle.ts";
import { headSnapshotRoot } from "./support/workspace-roots.ts";

const ROOT = headSnapshotRoot();
const pr = (changedFiles: readonly string[] | null) =>
  releaseUpgradeScope({ eventName: "pull_request", changedFiles });

function git(cwd: string, ...args: string[]) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

/** base と head の 2 commit を持つ一時 repo で前段 script を実際に実行し、`run=` 出力を返す。 */
function runScope(
  eventName: string,
  setup: (dir: string) => void,
  change: (dir: string) => void,
): string {
  const dir = mkdtempSync(join(tmpdir(), "ru-scope-wire-"));
  try {
    git(dir, "init", "-q");
    git(dir, "config", "user.email", "t@example.invalid");
    git(dir, "config", "user.name", "t");
    git(dir, "config", "commit.gpgsign", "false");
    setup(dir);
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "base", "--allow-empty");
    const base = git(dir, "rev-parse", "HEAD");
    change(dir);
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "head", "--allow-empty");
    const head = git(dir, "rev-parse", "HEAD");
    const output = join(dir, "..", `out-${base}.txt`);
    const result = spawnSync(
      process.execPath,
      [join(ROOT, "dev/scripts/release-upgrade-scope.mjs")],
      {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...process.env,
          GITHUB_OUTPUT: output,
          GITHUB_STEP_SUMMARY: "",
          SCOPE_EVENT_NAME: eventName,
          SCOPE_BASE_SHA: base,
          SCOPE_HEAD_SHA: head,
        },
      },
    );
    expect(result.status).toBe(0);
    const text = readFileSync(output, "utf8");
    rmSync(output, { force: true });
    return text;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const put = (dir: string, path: string, body: string) => {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), body);
};

describe("CANDIDATE-U-CIUPG-009 wiring: successful diff reaches the job output", () => {
  it("(i) docs-only diff outputs run=false", () => {
    expect(
      runScope(
        "pull_request",
        () => {},
        (d) => put(d, "docs/plans/z.md", "a"),
      ),
    ).toBe("run=false\n");
  });
  it("(j) mixed src and docs diff outputs run=true", () => {
    expect(
      runScope(
        "pull_request",
        () => {},
        (d) => {
          put(d, "docs/plans/z.md", "a");
          put(d, "src/x.ts", "a");
        },
      ),
    ).toBe("run=true\n");
  });
  it("(k) empty diff outputs run=true", () => {
    expect(
      runScope(
        "pull_request",
        () => {},
        () => {},
      ),
    ).toBe("run=true\n");
  });
  it("(l) push and workflow_dispatch output run=true for a docs-only diff", () => {
    for (const eventName of ["push", "workflow_dispatch"]) {
      expect(
        runScope(
          eventName,
          () => {},
          (d) => put(d, "docs/plans/z.md", "a"),
        ),
        eventName,
      ).toBe("run=true\n");
    }
  });
  it("(m) a rename out of a Pack path into a skipped tree outputs run=true", () => {
    expect(
      runScope(
        "pull_request",
        (d) => put(d, "README.md", "readme body that is long enough to be detected as a rename\n"),
        (d) => {
          mkdirSync(join(d, "docs/archive"), { recursive: true });
          renameSync(join(d, "README.md"), join(d, "docs/archive/README.md"));
        },
      ),
    ).toBe("run=true\n");
  });
});

describe("CANDIDATE-U-CIUPG-009: release-upgrade scope (fail-close)", () => {
  it("(a)(b) skips a PR that only changes non-shipped doc trees", () => {
    expect(
      pr(["dev/docs/design/harness/L6-function-design/x.md", "docs/test-design/harness/y.md"]).run,
    ).toBe(false);
    expect(pr(["docs/plans/z.md", "docs/archive/w.md"]).run).toBe(false);
    // 再編後の新配置も同じ文書の tree。再編の変換が書き換えないよう、断片の結合で作る。
    for (const prefix of RELEASE_UPGRADE_SKIP_PREFIXES) {
      expect(pr([["dev", `${prefix}moved.md`].join("/")]).run, prefix).toBe(false);
    }
  });

  it("(c)-(g) runs when any path may reach the Pack, or the diff is empty or unknown", () => {
    const base = "dev/docs/design/harness/L6-function-design/x.md";
    for (const other of [
      "dev/docs/governance/vmodel-document-catalog.md",
      "docs/reference/pack-release-runbook.md",
      "docs/templates/vmodel/x.md",
      "docs/skills/x.md",
      "README.md",
      "docs/test-design/x.json",
      "src/cli.ts",
      ".github/workflows/release-upgrade.yml",
    ]) {
      expect(pr([base, other]).run, other).toBe(true);
    }
    expect(pr([]).run).toBe(true);
    expect(pr(null).run).toBe(true);
  });

  it("(h) never skips outside pull_request", () => {
    for (const eventName of ["push", "workflow_dispatch", ""]) {
      expect(
        releaseUpgradeScope({ eventName, changedFiles: ["docs/plans/z.md"] }).run,
        eventName,
      ).toBe(true);
    }
  });

  it("every skip prefix is outside the shipped Pack and the build inputs", () => {
    const samples = RELEASE_UPGRADE_SKIP_PREFIXES.map((prefix) => `${prefix}sample.md`);
    const plan = buildCleanDistributionPlan({ paths: samples });
    expect(plan.excludedPaths).toEqual([...samples].sort());
    const inputs = selectPackBuildInputs(samples);
    expect(inputs.ok).toBe(false);
    const dynamicTemplate = "docs/templates/vmodel/x.md";
    const expectedBuildInputs = [...FIXTURE_PACK_BUILD_INPUT_C1_NAMES, dynamicTemplate].sort();
    const valid = selectPackBuildInputs([...samples, ...expectedBuildInputs]);
    expect(valid.ok).toBe(true);
    const selected = valid.ok ? valid.paths : [];
    expect(selected).toEqual(expectedBuildInputs);
    expect(selected.filter((path) => samples.includes(path))).toEqual([]);
    expect(RELEASE_UPGRADE_SKIP_PREFIXES).toEqual([
      "docs/design/harness/",
      "docs/test-design/",
      "docs/plans/",
      "docs/handover/",
      "docs/archive/",
    ]);
  });

  it("the workflow pre-job script fails close when the diff cannot be resolved", () => {
    const dir = mkdtempSync(join(tmpdir(), "ru-scope-"));
    try {
      const output = join(dir, "out.txt");
      const result = spawnSync(
        process.execPath,
        [join(ROOT, "dev/scripts/release-upgrade-scope.mjs")],
        {
          cwd: dir,
          encoding: "utf8",
          env: {
            ...process.env,
            GITHUB_OUTPUT: output,
            GITHUB_STEP_SUMMARY: "",
            SCOPE_EVENT_NAME: "pull_request",
            SCOPE_BASE_SHA: "0".repeat(40),
            SCOPE_HEAD_SHA: "1".repeat(40),
          },
        },
      );
      expect(result.status).toBe(0);
      expect(readFileSync(output, "utf8")).toBe("run=true\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

const DOLLAR = "$";
describe("CANDIDATE-U-CIUPG-009: workflow wiring (#2321, step-level gating)", () => {
  type WfStep = { id?: string; if?: string; run?: string; env?: Record<string, string> };
  type Wf = {
    jobs: Record<
      string,
      { needs?: string; if?: string; outputs?: Record<string, string>; steps: WfStep[] }
    >;
  };
  const wf = parseYaml(
    readFileSync(join(ROOT, ".github/workflows/release-upgrade.yml"), "utf8"),
  ) as Wf;
  const scopeJob = wf.jobs["release-upgrade-scope"];
  const upgradeJob = wf.jobs["release-upgrade"];

  it("the scope job exports the script output and fails safe to run=true when the script is absent", () => {
    expect(scopeJob?.outputs?.run).toBe(`${DOLLAR}{{ steps.scope.outputs.run }}`);
    const step = scopeJob?.steps.find((s) => s.id === "scope");
    expect(step?.env?.SCOPE_EVENT_NAME).toBe(`${DOLLAR}{{ github.event_name }}`);
    expect(step?.run).toContain("-f dev/scripts/release-upgrade-scope.mjs");
    expect(step?.run).toContain("node dev/scripts/release-upgrade-scope.mjs");
    expect(step?.run).toContain('echo "run=true" >> "$GITHUB_OUTPUT"');
  });

  it("release-upgrade always runs as a job (SUCCESS, never SKIPPED) and gates only its steps", () => {
    expect(upgradeJob?.needs).toBe("release-upgrade-scope");
    expect(upgradeJob?.if).toBeUndefined();
    const [first, ...rest] = upgradeJob?.steps ?? [];
    expect(first?.if).toBe(`${DOLLAR}{{ needs.release-upgrade-scope.outputs.run != 'true' }}`);
    expect(first?.run).toContain(
      "release-upgrade: 版上げを省く (scope=docs-only, 判定 job=release-upgrade-scope)",
    );
    expect(rest.length).toBeGreaterThan(0);
    for (const step of rest) {
      expect(step.if).toBe(`${DOLLAR}{{ needs.release-upgrade-scope.outputs.run == 'true' }}`);
    }
  });
});
