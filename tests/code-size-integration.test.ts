import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildFullDoctorCheckDefinitions } from "../src/doctor/check-registry.ts";
import { nodeDoctorDeps } from "../src/doctor/runtime-state.ts";
import {
  type CodeSizeBaseline,
  measureCodeFile,
  parseCodeSizeBaseline,
} from "../src/lint/code-size.ts";
import { checkCodeSize } from "../src/lint/code-size-inputs.ts";
import { logicalRootDirs, toLogicalPath } from "../src/shared/logical-roots.ts";
import { heavyAfterAll, heavyBeforeAll } from "./support/hook-bounds.ts";
import { c1GovJson, placed } from "./support/placed-repo-path.ts";
import { removeTestTree } from "./support/temp-tree.ts";
import { headSnapshotRoot } from "./support/workspace-roots.ts";

// 印の無い fixture repo が読む移動前の名前。実 repo の baseline は placed() で実在する 1 か所を引く (#2868)。
const BASELINE_PATH = c1GovJson("code-size-baseline");
const SRC_LINES = 500;
const TESTS_LINES = 500;
const FUNCTION_LINES = 120;

let authorRoot = "";
let scratchRoot = "";
let liveBaseline: CodeSizeBaseline | null = null;
let liveCopyRoot = "";
let cliGreenRoot = "";
let cliViolationRoot = "";

function writeFixtureFile(root: string, relativePath: string, content: string): void {
  const absolutePath = join(root, relativePath);
  mkdirSync(dirname(absolutePath), { recursive: true });
  writeFileSync(absolutePath, content, "utf8");
}

function initializeGit(root: string): void {
  execFileSync("git", ["init", "-b", "main"], { cwd: root, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: root });
  execFileSync("git", ["config", "user.name", "Code Size Integration Test"], { cwd: root });
}

function commitAll(root: string, message: string): void {
  execFileSync("git", ["add", "-A"], { cwd: root });
  execFileSync("git", ["commit", "-m", message], { cwd: root, stdio: "ignore" });
}

function pointOriginMainAtHead(root: string): void {
  execFileSync("git", ["remote", "add", "origin", root], { cwd: root });
  execFileSync("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd: root });
}

function codeText(lineCount: number): string {
  return "const a = 1;\n".repeat(lineCount);
}

function countTargetFiles(directory: string, inTests = false): number {
  let count = 0;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (["node_modules", "dist"].includes(entry.name)) continue;
      if (inTests && entry.name === "fixtures") continue;
      count += countTargetFiles(path, inTests);
    } else if (/\.(?:ts|tsx|mts|cts)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
      count += 1;
    }
  }
  return count;
}

/** baseline の行の区分 (src / tests)。key が旧・新どちらの配置でも論理名で決める (#2868)。 */
const rowRoot = (path: string): string => toLogicalPath(path, true).split("/")[0] ?? "";

/**
 * Copies the live src/tests/baseline into a git repository whose origin/main is its HEAD.
 * 本体の印 (package.json) も写し、旧・新どちらの配置でも本体と同じ読み方をさせる。
 */
function copyLiveCode(label: string): string {
  const root = join(scratchRoot, label);
  mkdirSync(root, { recursive: true });
  cpSync(join(authorRoot, "src"), join(root, "src"), { recursive: true });
  for (const file of ["package.json", placed(BASELINE_PATH)]) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    cpSync(join(authorRoot, file), join(root, file));
  }
  for (const testsRoot of logicalRootDirs(authorRoot, "tests")) {
    cpSync(join(authorRoot, testsRoot), join(root, testsRoot), { recursive: true });
  }
  initializeGit(root);
  commitAll(root, "copy the live code and code-size baseline");
  pointOriginMainAtHead(root);
  return root;
}

/** Applies one mutation to the shared live copy, runs the check, then restores the copy (one copy+commit instead of three). */
function withMutation<T>(mutate: (root: string) => () => void, run: (root: string) => T): T {
  const restore = mutate(liveCopyRoot);
  try {
    return run(liveCopyRoot);
  } finally {
    restore();
  }
}

function appendLine(root: string, path: string): () => void {
  const absolutePath = join(root, path);
  const original = readFileSync(absolutePath, "utf8");
  writeFileSync(
    absolutePath,
    `${original}${original.endsWith("\n") ? "" : "\n"}const added = 1;\n`,
  );
  return () => writeFileSync(absolutePath, original);
}

function largestRow(kind: "src" | "tests"): string {
  const rows = Object.entries(liveBaseline ?? {}).filter(
    ([path, value]) => rowRoot(path) === kind && value.lines !== null,
  );
  rows.sort((left, right) => (right[1].lines ?? 0) - (left[1].lines ?? 0));
  return rows[0]?.[0] ?? "";
}

function createCliFixture(label: string, violated: boolean): string {
  const root = join(scratchRoot, label);
  mkdirSync(root, { recursive: true });
  writeFixtureFile(root, "src/cli-fixture.ts", codeText(SRC_LINES));
  writeFixtureFile(root, BASELINE_PATH, "{}\n");
  writeFixtureFile(root, ".ut-tdd/harness.db", "temporary read-only CLI fixture\n");
  initializeGit(root);
  commitAll(root, "green code-size CLI fixture");
  pointOriginMainAtHead(root);
  if (violated) writeFixtureFile(root, "src/cli-fixture.ts", codeText(SRC_LINES + 1));
  return root;
}

function runCli(root: string, args = ["check"]) {
  return spawnSync(process.execPath, [join(authorRoot, "src/cli.ts"), "code-size", ...args], {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
  });
}

function createSyncFixture(
  label: string,
  baseline: CodeSizeBaseline,
  files: Record<string, string>,
): string {
  const root = join(scratchRoot, label);
  mkdirSync(root, { recursive: true });
  for (const [path, text] of Object.entries(files)) writeFixtureFile(root, path, text);
  writeFixtureFile(root, BASELINE_PATH, `${JSON.stringify(baseline, null, 2)}\n`);
  initializeGit(root);
  commitAll(root, "seed code-size sync fixture");
  pointOriginMainAtHead(root);
  return root;
}

function editFixture(root: string, path: string, text: string): void {
  writeFixtureFile(root, path, text);
}

function stateMtimes(root: string): Map<string, number> {
  const stateRoot = join(root, ".ut-tdd");
  const state = new Map<string, number>();
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const absolutePath = join(directory, entry.name);
      state.set(absolutePath.slice(stateRoot.length), statSync(absolutePath).mtimeMs);
      if (entry.isDirectory()) visit(absolutePath);
    }
  };
  visit(stateRoot);
  return state;
}

heavyBeforeAll(["git", 240000], () => {
  authorRoot = process.cwd();
  scratchRoot = mkdtempSync(join(tmpdir(), "code-size-integration-"));
  const liveBaselinePath = join(authorRoot, placed(BASELINE_PATH));
  if (existsSync(liveBaselinePath)) {
    liveBaseline = parseCodeSizeBaseline(readFileSync(liveBaselinePath, "utf8"));
  }
  liveCopyRoot = copyLiveCode("live-copy");
  cliGreenRoot = createCliFixture("cli-green", false);
  cliViolationRoot = createCliFixture("cli-violation", true);
}); // 104s measured with three copies, bounded per #1063; one shared copy since #2321

heavyAfterAll("teardown", () => {
  if (scratchRoot) removeTestTree(scratchRoot);
});

describe("code-size live repository and CLI integration candidates", () => {
  it("U-CODESIZE-016: has a parseable live code-size baseline", () => {
    expect(existsSync(join(authorRoot, placed(BASELINE_PATH)))).toBe(true);
    expect(liveBaseline).not.toBeNull();
  });

  it("U-CODESIZE-016: records the measured form for every live baseline file", () => {
    expect(liveBaseline).not.toBeNull();
    for (const [path, expected] of Object.entries(liveBaseline ?? {})) {
      const measured = measureCodeFile({
        path: toLogicalPath(path, true),
        text: readFileSync(join(authorRoot, path), "utf8"),
      });
      const limit = rowRoot(path) === "tests" ? TESTS_LINES : SRC_LINES;
      expect.soft(expected, path).toEqual({
        lines: measured.lines > limit ? measured.lines : null,
        functionExcess: measured.functionExcess ? measured.functionExcess : null,
      });
    }
  });

  it("U-CODESIZE-016: accepts the live repository and reports the live summary", () => {
    const result = checkCodeSize(authorRoot);
    const checked =
      countTargetFiles(join(authorRoot, "src")) +
      logicalRootDirs(authorRoot, "tests").reduce(
        (sum, testsRoot) => sum + countTargetFiles(join(authorRoot, testsRoot), true),
        0,
      );
    expect(result.ok).toBe(true);
    expect
      .soft(result.messages)
      .toContain(
        `checked=${checked} over=0 stale=0 baseline=${Object.keys(liveBaseline ?? {}).length}`,
      );
  });

  it("U-CODESIZE-016: rejects one appended line in the largest baseline src file", () => {
    const largestSrc = largestRow("src");
    expect(largestSrc).not.toBe("");
    const result = withMutation(
      (root) => appendLine(root, largestSrc),
      (root) => checkCodeSize(root),
    );
    expect.soft(result.ok).toBe(false);
    expect.soft(result.messages.join("\n")).toContain("code-size-required:exceeds-baseline");
    expect.soft(result.messages.join("\n")).toContain("ファイル:");
  });

  it("U-CODESIZE-016: rejects one appended line in the largest baseline tests file", () => {
    const largestTests = largestRow("tests");
    expect(largestTests).not.toBe("");
    const result = withMutation(
      (root) => appendLine(root, largestTests),
      (root) => checkCodeSize(root),
    );
    expect.soft(result.ok).toBe(false);
    expect.soft(result.messages.join("\n")).toContain("code-size-required:exceeds-baseline");
  });

  it("U-CODESIZE-016: rejects a new src file with a function over the limit", () => {
    const result = withMutation(
      (root) => {
        const body = "  void 0;\n".repeat(FUNCTION_LINES + 1);
        writeFixtureFile(
          root,
          "src/code-size-new-fixture.ts",
          `export function big() {\n${body}}\n`,
        );
        return () => rmSync(join(root, "src/code-size-new-fixture.ts"));
      },
      (root) => checkCodeSize(root),
    );
    expect(result.ok).toBe(false);
    expect(result.messages.join("\n")).toContain("code-size-required:new-file-over-limit");
  });

  it("U-CODESIZE-017: registers code-size in the full doctor hard-gate definitions and fails it on a violation", () => {
    const definitions = buildFullDoctorCheckDefinitions(nodeDoctorDeps(headSnapshotRoot()));
    const definition = definitions.find((item) => item.id === "code-size");
    expect(definition).toBeDefined();
    expect(definition?.profiles).toContain("full");
    const doctorCheck = (root: string) =>
      buildFullDoctorCheckDefinitions(nodeDoctorDeps(root))
        .find((item) => item.id === "code-size")
        ?.run();
    expect.soft(doctorCheck(cliGreenRoot)?.ok).toBe(true);
    expect.soft(doctorCheck(cliViolationRoot)?.ok).toBe(false);
  });

  it("U-CODESIZE-017: the green CLI worktree exits successfully with the summary", () => {
    const result = runCli(cliGreenRoot);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("checked=");
  });

  it("U-CODESIZE-017: the violating CLI worktree exits 1, prints the finding and writes no state", () => {
    const before = stateMtimes(cliViolationRoot);
    const result = runCli(cliViolationRoot);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("code-size-required:new-file-over-limit");
    expect(stateMtimes(cliViolationRoot)).toEqual(before);
  });

  it("CANDIDATE-U-CODESIZE-023: sync writes only shrinkage, dry-run writes nothing, and untouched growth stays failing", () => {
    const shrink = createSyncFixture(
      "sync-shrink",
      { "src/a.ts": { lines: 510, functionExcess: null } },
      {
        "src/a.ts": codeText(510),
      },
    );
    editFixture(shrink, "src/a.ts", codeText(505));
    const shrinkRun = runCli(shrink, ["sync"]);
    expect(shrinkRun.status).toBe(0);
    expect(parseCodeSizeBaseline(readFileSync(join(shrink, BASELINE_PATH), "utf8"))).toEqual({
      "src/a.ts": { lines: 505, functionExcess: null },
    });
    expect(
      execFileSync("git", ["status", "--porcelain"], { cwd: shrink, encoding: "utf8" })
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => line.slice(3))
        .sort(),
    ).toEqual([BASELINE_PATH, "src/a.ts"]);

    const dry = createSyncFixture(
      "sync-dry",
      { "src/a.ts": { lines: 510, functionExcess: null } },
      {
        "src/a.ts": codeText(510),
      },
    );
    editFixture(dry, "src/a.ts", codeText(505));
    const dryBefore = readFileSync(join(dry, BASELINE_PATH), "utf8");
    const dryRun = runCli(dry, ["sync", "--dry-run"]);
    expect(dryRun.status).toBe(0);
    expect(readFileSync(join(dry, BASELINE_PATH), "utf8")).toBe(dryBefore);

    const mixed = createSyncFixture(
      "sync-mixed",
      {
        "src/grown.ts": { lines: 510, functionExcess: null },
        "src/shrink.ts": { lines: 510, functionExcess: null },
      },
      { "src/grown.ts": codeText(510), "src/shrink.ts": codeText(510) },
    );
    editFixture(mixed, "src/grown.ts", codeText(511));
    editFixture(mixed, "src/shrink.ts", codeText(505));
    const mixedRun = runCli(mixed, ["sync"]);
    expect(mixedRun.status).toBe(1);
    expect(parseCodeSizeBaseline(readFileSync(join(mixed, BASELINE_PATH), "utf8"))).toEqual({
      "src/grown.ts": { lines: 510, functionExcess: null },
      "src/shrink.ts": { lines: 505, functionExcess: null },
    });

    const unchanged = createSyncFixture(
      "sync-unchanged",
      { "src/a.ts": { lines: 510, functionExcess: null } },
      {
        "src/a.ts": codeText(510),
      },
    );
    expect(runCli(unchanged, ["sync"]).status).toBe(0);

    const added = createSyncFixture("sync-new", {}, { "src/base.ts": codeText(1) });
    editFixture(added, "src/new.ts", codeText(501));
    const addedRun = runCli(added, ["sync"]);
    expect(addedRun.status).toBe(1);
    expect(readFileSync(join(added, BASELINE_PATH), "utf8")).toBe("{}\n");
    expect(addedRun.stdout).toContain("src/new.ts");
  });
});
