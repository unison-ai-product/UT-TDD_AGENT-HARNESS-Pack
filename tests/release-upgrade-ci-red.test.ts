/**
 * issue #2169 Red (#2066 slice B、#2172 の分割 PR-A): CANDIDATE-U-CIUPG-002 / 007。
 * #2066 slice B の Green (release-upgrade.yml の追加) で 002 / 007 を `it` に昇格した。007 には
 * CI 検証専用 (L6 §5.3) の upload / publish の step が無いことを加えた。
 * 契約: dev/docs/design/harness/L6-function-design/release-harness-development.md §5、
 * dev/docs/test-design/harness/L7-unit/L7-release-harness-development-test-design.md §5・§6。
 * 期待値は literal で持ち、実装の定数から組み立てない。003〜006・008 は workflow が無い間は
 * job の不在が Red であり、本ファイルでは扱わない (L7 §6)。001 は別 PR (PR-B) の
 * dev/tests/release-upgrade-pin-red.test.ts が扱う。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { describe, expect, it } from "./support/hook-bounds.ts";
import { headSnapshotRoot } from "./support/workspace-roots.ts";

const ROOT = headSnapshotRoot();
const WORKFLOW_REL = ".github/workflows/release-upgrade.yml";
type Step = {
  name?: string;
  if?: string;
  run?: string;
  uses?: string;
  env?: Record<string, unknown>;
};
type Job = {
  name?: string;
  "runs-on"?: unknown;
  if?: string;
  needs?: string | string[];
  strategy?: { matrix?: Record<string, unknown> };
  permissions?: Record<string, string> | string;
  steps?: Step[];
};
type Workflow = {
  on?: Record<string, unknown> | string[] | string;
  permissions?: Record<string, string> | string;
  jobs?: Record<string, Job>;
};

function readRepo(rel: string): string {
  return readFileSync(join(ROOT, rel), "utf8");
}

function parseWorkflow(text: string): Workflow {
  return parseYaml(text) as Workflow;
}

function triggers(workflow: Workflow): Record<string, unknown> {
  const on = workflow.on;
  if (Array.isArray(on)) return Object.fromEntries(on.map((name) => [name, null]));
  if (typeof on === "string") return { [on]: null };
  return on ?? {};
}

type Matrix = {
  os?: unknown;
  include?: Array<{ os?: unknown }>;
  exclude?: Array<{ os?: unknown }>;
};

function osNames(entries: Array<{ os?: unknown }> | undefined): string[] {
  return (entries ?? []).map((e) => e.os).filter((v): v is string => typeof v === "string");
}

function osValues(job: Job): string[] {
  const direct = job["runs-on"];
  const matrix = (job.strategy?.matrix ?? {}) as Matrix;
  const raw = typeof direct === "string" && direct.includes("matrix.") ? matrix.os : direct;
  const base = (Array.isArray(raw) ? raw : [raw]).filter((v): v is string => typeof v === "string");
  return [...base, ...osNames(matrix.include)];
}

function excludedOs(job: Job): string[] {
  return osNames(((job.strategy?.matrix ?? {}) as Matrix).exclude);
}

/** 実行を制限しない条件 (常に真) だけを許す。 */
const ALWAYS_RUNS = new Set(["true", "always()", "!cancelled()"]);
/**
 * L6 §5.3 (#2321): 前段 job の判定は job 単位ではなく step 単位で使う (job の skip は SKIPPED で終わり、
 * merge gate が fail-close で拒否するため)。job の `if` は常に真の条件だけを許す。
 */
const SCOPE_JOB = "release-upgrade-scope";
const SCOPE_CONDITION = `needs.${SCOPE_JOB}.outputs.run == 'true'`;
const SCOPE_SKIP_CONDITION = `needs.${SCOPE_JOB}.outputs.run != 'true'`;

function needsOf(job: Job): string[] {
  return job.needs === undefined ? [] : Array.isArray(job.needs) ? job.needs : [job.needs];
}

function normalizeCondition(condition: unknown): string {
  return String(condition)
    .replace(/^\s*\$\{\{|\}\}\s*$/g, "")
    .trim();
}

/** CI 検証専用 (L6 §5.3): asset を外へ出す step (upload / publish / release の作成・push) を検出する。 */
const PUBLISH_ACTION =
  /upload-artifact|upload-release-asset|action-gh-release|create-release|publish/i;
/** `git push` は subcommand として検出する (`scripts/git-hooks/pre-push` のような path は数えない)。 */
const PUBLISH_RUN =
  /\bgh\s+release\s+(?:create|upload|edit)\b|\bnpm\s+publish\b|\bgit(?:\s+-C\s+\S+)?\s+push\b|uploads\.github\.com/;

function publishesAssets(step: Step): boolean {
  if (step.uses && PUBLISH_ACTION.test(step.uses)) return true;
  return PUBLISH_RUN.test(step.run ?? "");
}

/** 007: workflow の構造の違反を列挙する。 */
function structureFindings(text: string): string[] {
  const findings: string[] = [];
  const workflow = parseWorkflow(text);
  const job = workflow.jobs?.["release-upgrade"];
  if (!job) return ["no release-upgrade job"];
  const systems = osValues(job);
  if (!systems.includes("ubuntu-latest")) findings.push("no ubuntu-latest");
  if (!systems.includes("windows-latest")) findings.push("no windows-latest");
  for (const os of excludedOs(job)) findings.push(`matrix excludes ${os}`);
  if (job.if !== undefined && !ALWAYS_RUNS.has(normalizeCondition(job.if))) {
    findings.push("release-upgrade job is conditional");
  }
  if (needsOf(job).includes(SCOPE_JOB)) {
    // step 単位の省略 (許される唯一の形): 先頭は省略の記録 step、残りは全て scope の出力 == 'true'。
    const steps = job.steps ?? [];
    steps.forEach((step, index) => {
      const condition = step.if === undefined ? "" : normalizeCondition(step.if);
      const expected = index === 0 ? SCOPE_SKIP_CONDITION : SCOPE_CONDITION;
      if (condition !== expected) {
        findings.push(`step is not gated by the scope output: ${step.name ?? step.uses ?? index}`);
      }
    });
    if (!steps[0]?.run?.includes("版上げを省く"))
      findings.push("first step does not record the skip");
    const scopeRun =
      workflow.jobs?.[SCOPE_JOB]?.steps?.find((step) =>
        step.run?.includes("release-upgrade-scope.mjs"),
      )?.run ?? "";
    if (
      !/-f dev\/scripts\/release-upgrade-scope\.mjs/.test(scopeRun) ||
      !/run=true"? >> "?\$GITHUB_OUTPUT/.test(scopeRun)
    ) {
      findings.push("scope job lacks the fail-safe for a missing script");
    }
  }
  const on = triggers(workflow);
  for (const name of ["pull_request", "push", "workflow_dispatch"]) {
    if (!(name in on)) findings.push(`no trigger ${name}`);
  }
  for (const name of ["pull_request", "push"]) {
    const value = on[name];
    if (value && typeof value === "object" && ("paths" in value || "paths-ignore" in value)) {
      findings.push(`path filter on ${name}`);
    }
  }
  const push = on.push;
  const branches =
    push && typeof push === "object" ? (push as { branches?: unknown }).branches : undefined;
  if (!Array.isArray(branches) || !branches.includes("main")) findings.push("push is not on main");
  for (const step of Object.values(workflow.jobs ?? {}).flatMap((j) => j.steps ?? [])) {
    if (publishesAssets(step)) {
      findings.push(`step publishes assets: ${step.name ?? step.uses ?? "run"}`);
    }
  }
  return findings;
}

/** 式の中の secrets の参照 (ドット形式・添字形式・全体の参照) と `secrets:` の継承を検出する。 */
function usesExtraSecret(text: string): boolean {
  if (/^\s*secrets\s*:/m.test(text)) return true;
  for (const match of text.matchAll(/\$\{\{([\s\S]*?)\}\}/g)) {
    const expression = (match[1] ?? "").replace(
      /\bsecrets\s*(?:\.\s*GITHUB_TOKEN\b|\[\s*['"]GITHUB_TOKEN['"]\s*\])/g,
      "",
    );
    if (/\bsecrets\b/.test(expression)) return true;
  }
  return false;
}

/** 範囲指定 (^ ~ < > * と 4.x 形式) を `--version` 系の値と `name@range` の形で検出する。 */
const RANGE_SPECIFIER =
  /--(?:version|tag|ref)(?:=|\s+)["']?(?:[\^~<>*]|v?\d+(?:\.\d+)*\.[xX*](?![\w-]))|@["']?[\^~<>*]|@v?\d+\.[xX*](?![\w-])/;

/**
 * 002: 取得のゼロトラストのうち、構造として決まる 6 項目の違反を列挙する (L7 §5、#2205)。
 * pin との照合・新しい空 directory への取得・tag だけの取得の拒否は、シェルの意味の判定のため
 * ここでは見ず、CIUPG-001 の (d)(e) と CIUPG-008 の実行ベースの判定が担う。
 * zero-trust-download-lint 本体の実行は #1741 の Green 待ち。
 */
function zeroTrustFindings(text: string): string[] {
  const findings: string[] = [];
  const workflow = parseWorkflow(text);
  const steps = Object.values(workflow.jobs ?? {}).flatMap((job) => job.steps ?? []);
  for (const step of steps) {
    if (step.uses && !/@[0-9a-f]{40}(\s|$)/.test(step.uses)) {
      findings.push(`action not pinned to a commit SHA: ${step.uses}`);
    }
    const run = step.run ?? "";
    if (/\|\s*(sudo\s+)?(ba|z)?sh\b|\|\s*(iex|Invoke-Expression)\b/i.test(run)) {
      findings.push("fetched content piped to a shell");
    }
    if (/\blatest\b/i.test(run) || /releases\/latest/.test(run)) findings.push("uses latest");
    if (RANGE_SPECIFIER.test(run)) findings.push("uses a version range");
  }
  if (!steps.some((step) => JSON.stringify(step).includes("canary14-pin.json"))) {
    findings.push("no step references the pin fixture");
  }
  const levels = [
    workflow.permissions,
    ...Object.values(workflow.jobs ?? {}).map((j) => j.permissions),
  ];
  for (const level of levels) {
    if (level === undefined) continue;
    const entries = typeof level === "string" ? [["all", level]] : Object.entries(level);
    for (const [scope, value] of entries) {
      if (!(scope === "contents" && value === "read"))
        findings.push(`permission ${scope}: ${value}`);
    }
  }
  if (!levels.some((level) => typeof level === "object" && level?.contents === "read")) {
    findings.push("contents: read is not declared");
  }
  if (usesExtraSecret(text)) findings.push("uses an extra secret");
  return findings;
}

const NO_PIN_STEP = "no step references the pin fixture";
const DOLLAR = "$";
const GOOD_WORKFLOW = [
  "name: release-upgrade",
  "on:",
  "  pull_request:",
  "  push:",
  "    branches: [main]",
  "  workflow_dispatch:",
  "permissions:",
  "  contents: read",
  "jobs:",
  "  release-upgrade:",
  "    strategy:",
  "      matrix:",
  "        os: [ubuntu-latest, windows-latest]",
  `    runs-on: ${DOLLAR}{{ matrix.os }}`,
  "    steps:",
  `      - uses: actions/checkout@${"a".repeat(40)}`,
  "      - run: node dev/scripts/fetch-pinned-assets.mjs --pin dev/tests/fixtures/release-upgrade/canary14-pin.json",
].join("\n");

describe("issue #2169 precondition: the checks themselves are sound (independent of the implementation)", () => {
  it("a well-formed workflow has no structure or zero-trust finding", () => {
    expect(structureFindings(GOOD_WORKFLOW)).toEqual([]);
    expect(zeroTrustFindings(GOOD_WORKFLOW)).toEqual([]);
  });

  it("each counterexample of 007 is reported", () => {
    const linuxOnly = GOOD_WORKFLOW.replace("[ubuntu-latest, windows-latest]", "[ubuntu-latest]");
    expect(structureFindings(linuxOnly)).toContain("no windows-latest");
    const filtered = GOOD_WORKFLOW.replace(
      "  pull_request:",
      "  pull_request:\n    paths: ['src/**']",
    );
    expect(structureFindings(filtered)).toContain("path filter on pull_request");
    const excluded = GOOD_WORKFLOW.replace(
      "        os: [ubuntu-latest, windows-latest]",
      "        os: [ubuntu-latest, windows-latest]\n        exclude:\n          - os: windows-latest",
    );
    expect(structureFindings(excluded)).toContain("matrix excludes windows-latest");
    const conditional = GOOD_WORKFLOW.replace(
      "    strategy:",
      "    if: github.event_name == 'push'\n    strategy:",
    );
    expect(structureFindings(conditional)).toContain("release-upgrade job is conditional");
    // #2321: job 単位の skip (SKIPPED で終わる) は、前段 job の判定でも conditional として落とす。
    for (const [needs, condition] of [
      [SCOPE_JOB, SCOPE_CONDITION],
      [SCOPE_JOB, `${SCOPE_CONDITION} && github.event_name == 'push'`],
      [SCOPE_JOB, "needs.release-upgrade-scope.outputs.run != 'false'"],
      [null, SCOPE_CONDITION],
    ] as const) {
      const needsLine = needs ? `    needs: ${needs}\n` : "";
      const withScope = GOOD_WORKFLOW.replace(
        "    strategy:",
        `${needsLine}    if: ${DOLLAR}{{ ${condition} }}\n    strategy:`,
      );
      expect(structureFindings(withScope)).toContain("release-upgrade job is conditional");
    }
    // #2321: scope の出力で step を省く形 (先頭に記録 step、残りは run == 'true') だけが許される。
    const gated = [
      "  release-upgrade-scope:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - run: |",
      "          if [ -f dev/scripts/release-upgrade-scope.mjs ]; then node dev/scripts/release-upgrade-scope.mjs; else echo run=true >> $GITHUB_OUTPUT; fi",
      "  release-upgrade:",
      "    needs: release-upgrade-scope",
      "    strategy:",
      "      matrix:",
      "        os: [ubuntu-latest, windows-latest]",
      `    runs-on: ${DOLLAR}{{ matrix.os }}`,
      "    steps:",
      `      - if: ${DOLLAR}{{ ${SCOPE_SKIP_CONDITION} }}`,
      "        run: echo 版上げを省く",
      `      - if: ${DOLLAR}{{ ${SCOPE_CONDITION} }}`,
      `        uses: actions/checkout@${"a".repeat(40)}`,
      `      - if: ${DOLLAR}{{ ${SCOPE_CONDITION} }}`,
      "        run: node dev/scripts/fetch-pinned-assets.mjs --pin dev/tests/fixtures/release-upgrade/canary14-pin.json",
    ].join("\n");
    const gatedWorkflow = GOOD_WORKFLOW.replace(/ {2}release-upgrade:[\s\S]*$/, gated);
    expect(structureFindings(gatedWorkflow)).toEqual([]);
    expect(
      structureFindings(
        gatedWorkflow.replace(
          `      - if: ${DOLLAR}{{ ${SCOPE_CONDITION} }}\n        uses:`,
          "      - uses:",
        ),
      ),
    ).toContainEqual(expect.stringContaining("step is not gated by the scope output"));
    expect(
      structureFindings(gatedWorkflow.replace("-f dev/scripts/release-upgrade-scope.mjs", "-d x")),
    ).toContain("scope job lacks the fail-safe for a missing script");
    expect(structureFindings(gatedWorkflow.replace("echo 版上げを省く", "echo x"))).toContain(
      "first step does not record the skip",
    );
    const noDispatch = GOOD_WORKFLOW.replace("  workflow_dispatch:\n", "");
    expect(structureFindings(noDispatch)).toContain("no trigger workflow_dispatch");
    for (const publish of [
      `      - uses: actions/upload-artifact@${"b".repeat(40)}`,
      "      - run: gh release upload v0.2.0-canary.99 out/x.tar.gz",
      "      - run: gh release create v0.2.0-canary.99 out/x.tar.gz",
      "      - run: npm publish",
      "      - run: git -C pack push origin v0.2.0-canary.99",
      "      - run: git push origin HEAD",
    ]) {
      const findings = structureFindings(`${GOOD_WORKFLOW}\n${publish}`);
      expect(findings.some((f) => f.startsWith("step publishes assets"))).toBe(true);
    }
    const chmod = `${GOOD_WORKFLOW}\n      - run: git -C pack update-index --chmod=+x -- scripts/git-hooks/pre-push`;
    expect(structureFindings(chmod)).toEqual([]);
  });

  it("each counterexample of 002 is reported", () => {
    const tagAction = GOOD_WORKFLOW.replace(`@${"a".repeat(40)}`, "@v4");
    expect(zeroTrustFindings(tagAction)).toContain(
      "action not pinned to a commit SHA: actions/checkout@v4",
    );
    const piped = GOOD_WORKFLOW.replace(
      "node dev/scripts/fetch-pinned-assets.mjs",
      "curl -sSL https://example.invalid/x | sh",
    );
    expect(zeroTrustFindings(piped)).toContain("fetched content piped to a shell");
    const latest = GOOD_WORKFLOW.replace("--pin", "releases/latest --pin");
    expect(zeroTrustFindings(latest)).toContain("uses latest");
    for (const range of [
      '--version "^4.0.0"',
      "--version ~4.0.0",
      '--version ">=4.0.0"',
      "--version=4.x",
      "--tag 4.*",
      "pkg@^4.0.0",
      "pkg@>=4",
      "pkg@4.x",
    ]) {
      const ranged = `${GOOD_WORKFLOW}
      - run: echo ${range}`;
      expect(zeroTrustFindings(ranged)).toContain("uses a version range");
    }
    const exact = `${GOOD_WORKFLOW}
      - run: node x.mjs --version 4.0.0-canary.10 --tag v4.0.0-canary.10`;
    expect(zeroTrustFindings(exact)).not.toContain("uses a version range");
    const wide = GOOD_WORKFLOW.replace("contents: read", "contents: write");
    expect(zeroTrustFindings(wide)).toContain("permission contents: write");
    for (const reference of ["secrets.PACK_TOKEN", 'secrets["PACK_TOKEN"]', "toJSON(secrets)"]) {
      const secret = `${GOOD_WORKFLOW}\n      - run: echo ${DOLLAR}{{ ${reference} }}`;
      expect(zeroTrustFindings(secret)).toContain("uses an extra secret");
    }
    const tokenOnly = `${GOOD_WORKFLOW}\n      - run: echo ${DOLLAR}{{ secrets.GITHUB_TOKEN }}`;
    expect(zeroTrustFindings(tokenOnly)).not.toContain("uses an extra secret");
    const noPin = GOOD_WORKFLOW.replace("canary14-pin.json", "other.json");
    expect(zeroTrustFindings(noPin)).toContain(NO_PIN_STEP);
    const bracketToken = `${GOOD_WORKFLOW}\n      - run: echo ${DOLLAR}{{ secrets["GITHUB_TOKEN"] }}`;
    expect(zeroTrustFindings(bracketToken)).not.toContain("uses an extra secret");
  });

  it("an always-true job condition is not reported as conditional", () => {
    const conditions = [
      "always()",
      `${DOLLAR}{{ always() }}`,
      "true",
      `${DOLLAR}{{ !cancelled() }}`,
    ];
    for (const condition of conditions) {
      const withIf = GOOD_WORKFLOW.replace("    strategy:", `    if: ${condition}\n    strategy:`);
      expect(structureFindings(withIf)).toEqual([]);
    }
    const scoped = GOOD_WORKFLOW.replace(
      "    strategy:",
      `    needs: [${SCOPE_JOB}]\n    if: ${DOLLAR}{{ ${SCOPE_CONDITION} }}\n    strategy:`,
    );
    // #2321: scope 判定を job 単位の if に載せる旧形は反例 (job が SKIPPED で終わる) として落とす。
    expect(structureFindings(scoped)).toContain("release-upgrade job is conditional");
  });

  it("harness-check.yml is a separate workflow and has no release-upgrade job", () => {
    const jobs = Object.keys(
      parseWorkflow(readRepo(".github/workflows/harness-check.yml")).jobs ?? {},
    );
    expect(jobs).not.toContain("release-upgrade");
  });
});

describe("issue #2066 slice B Green: workflow (CIUPG-002, 007)", () => {
  it("CANDIDATE-U-CIUPG-007: release-upgrade.yml is a separate workflow with the required structure", () => {
    expect(existsSync(join(ROOT, WORKFLOW_REL))).toBe(true);
    expect(structureFindings(readRepo(WORKFLOW_REL))).toEqual([]);
  });

  it("CANDIDATE-U-CIUPG-002: the download is zero-trust (pinned actions, no pipe to a shell, contents: read only)", () => {
    expect(existsSync(join(ROOT, WORKFLOW_REL))).toBe(true);
    expect(zeroTrustFindings(readRepo(WORKFLOW_REL))).toEqual([]);
  });
});
