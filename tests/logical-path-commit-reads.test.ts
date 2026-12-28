import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkPairRetirement } from "../src/gate/pair-retirement.ts";
import { CODE_SIZE_BASELINE_PATH } from "../src/lint/code-size.ts";
import { checkCodeSize, loadCodeSizeMergeBaseMeasures } from "../src/lint/code-size-inputs.ts";
import { dependencyEntryDigest } from "../src/lint/dependency-decision-provenance.ts";
import {
  checkDependencyRegistry,
  DEPENDENCY_REGISTRY_PATH,
} from "../src/lint/dependency-registry-inputs.ts";
import {
  DESIGN_DOC_OWNER_BASELINE_PATH,
  loadDesignDocOwnerBase,
} from "../src/lint/design-doc-owner-inputs.ts";
import {
  DOC_SPLIT_BASELINE_PATH,
  loadPreviousDocSplitBaseline,
} from "../src/lint/doc-split-inputs.ts";
import { PRIVACY_SCAN_BASELINE_PATH } from "../src/lint/privacy-scan.ts";
import { loadPreviousPrivacyBaseline } from "../src/lint/privacy-scan-inputs.ts";
import { createGitRepoGatePort } from "../src/redteam/git-port.ts";
import {
  evaluateRedTeamRepoGate,
  BASELINE_PATH as REDTEAM_PATH,
} from "../src/redteam/repo-gate.ts";
import { DECISION_LEDGER_PATH } from "../src/shared/decision-ledger.ts";
import { pathAtCommit } from "../src/shared/path-at-commit.ts";
import {
  createPairRetirementGitFixture,
  designDoc,
  testDesignDoc,
} from "./support/pair-retirement-fixture.ts";
import { removeTestTree } from "./support/temp-tree.ts";

// Issue #2868 logical-path-roots.md §5.6。一時の git repo だけを使う。
// path は区切りを分けて組み立てる。再編の変換が文字列を書き換えても、旧・新の両配置を表せるようにする。
const DEV = ["dev", ""].join("/");
const at = (...segments: string[]): string => segments.join("/");
/** 定数の path を、旧配置と新配置の 2 つにする。 */
const sides = (path: string): { old: string; moved: string } => {
  const old = path.startsWith(DEV) ? path.slice(DEV.length) : path;
  return { old, moved: `${DEV}${old}` };
};
const both = (path: string, oldText: string, movedText = oldText): Files => ({
  [sides(path).old]: oldText,
  [sides(path).moved]: movedText,
});

type Files = Record<string, string>;
const SOURCE_MARK = JSON.stringify({ utTdd: { artifactProfile: "source" } });
let scratch = "";

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "logpath-commit-"));
});
afterAll(() => removeTestTree(scratch));

function git(root: string, ...args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true,
  });
}

function writeFiles(root: string, files: Files): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text, "utf8");
  }
}

function commit(root: string, message: string): void {
  git(root, "add", "-A");
  git(root, "commit", "--allow-empty", "-m", message);
}

/** base を origin/main に、head をその次の commit にした repo。 */
function repo(base: Files, head: Files = base): string {
  const root = mkdtempSync(join(scratch, "repo-"));
  git(root, "init", "-b", "main");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "user.name", "Logpath Test");
  git(root, "config", "core.autocrlf", "false");
  writeFiles(root, { "keep.txt": "keep\n", ...base });
  commit(root, "base");
  git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
  if (Object.keys(base).length > 0) git(root, "rm", "-r", "-q", "--", ...Object.keys(base));
  writeFiles(root, head);
  commit(root, "head");
  return root;
}

const lines = (count: number): string => "export {};\n".repeat(count);
const kinds = (findings: readonly { kind: string }[]): string[] =>
  findings.map((finding) => finding.kind);

describe("pathAtCommit の両配置", () => {
  const doc = sides(at("docs", "governance", "a.json"));
  const read = (root: string, path: string) => () =>
    pathAtCommit((args) => git(root, ...args), "HEAD", path);

  it("CANDIDATE-U-LOGPATH-025 両方にあれば渡した path があっても例外にする", () => {
    for (const movedText of ["{}\n", "[]\n"]) {
      const root = repo({ [doc.old]: "{}\n", [doc.moved]: movedText });
      for (const path of [doc.old, doc.moved]) {
        expect(read(root, path)).toThrow("path_at_commit_ambiguous");
      }
    }
    for (const only of [doc.old, doc.moved]) {
      const root = repo({ [only]: "{}\n" });
      expect(read(root, doc.old)()).toBe(only);
      expect(read(root, doc.moved)()).toBe(only);
    }
    expect(read(repo({}), doc.old)()).toBeNull();
  });
});

describe("比較元を読む検査", () => {
  const baselinePath = sides(CODE_SIZE_BASELINE_PATH);
  const baseline = (count: number): string =>
    JSON.stringify({ "src/a.ts": { lines: count, functionExcess: null } });
  const run = (base: Files) =>
    kinds(
      checkCodeSize(
        repo(
          { "src/a.ts": lines(700), ...base },
          { "src/a.ts": lines(700), [CODE_SIZE_BASELINE_PATH]: baseline(700) },
        ),
      ).findings,
    );

  it("CANDIDATE-U-LOGPATH-026 両方に違う値がある比較元は読めないとする", () => {
    for (const [oldValue, movedValue] of [
      [600, 800],
      [800, 600],
    ]) {
      const base = both(CODE_SIZE_BASELINE_PATH, baseline(oldValue), baseline(movedValue));
      expect(run(base)).toContain("code-size-baseline-base-unreadable");
    }
    expect(run({ [baselinePath.old]: baseline(700) })).toEqual([]);
    expect(run({ [baselinePath.old]: baseline(600) })).toEqual(["code-size-baseline-grown"]);
  });

  it("CANDIDATE-U-LOGPATH-027 doc-split、privacy-scan、design-doc-owner は比較元を読めないとする", () => {
    const root = repo({
      ...both(DOC_SPLIT_BASELINE_PATH, "{}\n"),
      ...both(PRIVACY_SCAN_BASELINE_PATH, "[]\n"),
      ...both(DESIGN_DOC_OWNER_BASELINE_PATH, '{"grandfathered":[]}\n'),
    });
    expect(loadPreviousDocSplitBaseline(root)).toEqual({ kind: "unreadable" });
    expect(loadPreviousPrivacyBaseline(root)).toEqual({ kind: "unreadable" });
    expect(() => loadDesignDocOwnerBase(root)).toThrow();
  });

  it("CANDIDATE-U-LOGPATH-027 merge-base の tests の file は旧・新の両方を調べる", () => {
    const test = sides(at("tests", "a.test.ts"));
    const measure = (files: Files) => loadCodeSizeMergeBaseMeasures(repo(files), [test.old]);
    const found = {
      kind: "found",
      measures: { [test.old]: { lines: 2000, functionExcess: null } },
    };
    const source = { "package.json": SOURCE_MARK };
    expect(measure({ ...source, ...both(test.old, lines(2000)) })).toEqual({ kind: "unreadable" });
    expect(measure({ ...source, [test.moved]: lines(2000) })).toEqual(found);
    expect(measure({ ...source, [test.old]: lines(2000) })).toEqual(found);
    // 導入先は、偶然ある新配置の tests を読まない。
    expect(measure({ [test.moved]: lines(2000) })).toEqual({ kind: "found", measures: {} });
  });

  it("CANDIDATE-U-LOGPATH-027 決定台帳が両方にあれば採用の根拠にしない", () => {
    const entry = {
      name: "zod",
      version: "3.0.0",
      license: "MIT",
      purpose: "スキーマ検証",
      decision: "adopted" as const,
      decision_record: "V4D-900",
    };
    const ledger = JSON.stringify([
      {
        decision_id: "V4D-900",
        status: "active",
        verified: true,
        dependency_decisions: [
          { name: "zod", version: "3.0.0", target_digest: dependencyEntryDigest(entry) },
        ],
      },
    ]);
    const registry = JSON.stringify({ schema_version: "dependency-registry.v2", entries: [entry] });
    const check = (ledgers: Files) => {
      const common = { [DEPENDENCY_REGISTRY_PATH]: registry, ...ledgers };
      return checkDependencyRegistry(
        repo(
          { ...common, "package.json": JSON.stringify({ dependencies: {} }) },
          {
            ...common,
            "package.json": JSON.stringify({ dependencies: { zod: "3.0.0" } }),
            "package-lock.json": JSON.stringify({
              packages: { "node_modules/zod": { license: "MIT" } },
            }),
          },
        ),
      );
    };
    expect(check({ [sides(DECISION_LEDGER_PATH).old]: ledger }).ok).toBe(true);
    const ambiguous = check(both(DECISION_LEDGER_PATH, ledger));
    expect(ambiguous.ok).toBe(false);
    expect(ambiguous.messages.join("\n")).toContain(
      "dependency-decision-provenance-unverified zod",
    );
  });

  const script = resolve("dev/scripts/oracle-baseline-ratchet.mjs");
  const oraclePath = sides(at("docs", "governance", "oracle-test-trace-baseline.json"));
  const oracle = `${JSON.stringify({ schemaVersion: 2, legacy: ["U-A-001"], widened: [], citations: [] })}\n`;
  const ratchet = (root: string) => {
    const result = spawnSync(process.execPath, [script], {
      encoding: "utf8",
      windowsHide: true,
      env: {
        ...process.env,
        GITHUB_WORKSPACE: root,
        ORACLE_RATCHET_EVENT_NAME: "pull_request",
        ORACLE_RATCHET_MERGE_SHA: git(root, "rev-parse", "HEAD").trim(),
      },
    });
    return { status: result.status, stderr: result.stderr.trim() };
  };

  it("CANDIDATE-U-LOGPATH-028 oracle の baseline が両方にある commit は読めないとする", () => {
    const one = { [oraclePath.old]: oracle };
    const two = { [oraclePath.old]: oracle, [oraclePath.moved]: oracle };
    const failed = { status: 1, stderr: "checkOracleBaselineRatchet: git_object_read_failed" };
    expect(ratchet(repo(one))).toEqual({ status: 0, stderr: "" });
    expect(ratchet(repo(two, one))).toEqual(failed);
    expect(ratchet(repo(one, two))).toEqual(failed);
  });

  it("CANDIDATE-U-LOGPATH-028 redteam は作業木の baseline で代用しない", () => {
    const text = '{"threatIds":[]}\n';
    const root = repo(both(REDTEAM_PATH, text), { [REDTEAM_PATH]: text });
    const result = evaluateRedTeamRepoGate({
      git: createGitRepoGatePort(root),
      baseRef: "origin/main",
    });
    expect(result.ok).toBe(false);
    expect(result.findings.map((finding) => finding.rule)).toEqual(["repo_gate_unavailable"]);
    expect(result.findings[0]?.detail).toContain("path_at_commit_ambiguous");
  });
});

describe("対の退役記録の両配置", () => {
  const design = at("docs", "design", "harness", "L1-requirements", "a.md");
  const shared = at("docs", "test-design", "harness", "L7-pair", "shared.md");
  const other = at("docs", "design", "harness", "L2-screen", "b.md");
  const record = (issue: number) =>
    at("docs", "governance", "design-pair-retirements", `issue-${issue}.json`);
  const declaration = (path: string) =>
    JSON.stringify({ pairs: [{ design: path, testDesign: shared }] });
  const docs: Files = {
    [design]: designDoc("L1", shared),
    [other]: designDoc("L2", shared),
    [shared]: testDesignDoc(at("docs", "design", "harness", "")),
  };
  const retired: Files = { [other]: docs[other] as string, [shared]: docs[shared] as string };
  const run = (base: Files, head: Files) => {
    const fixture = createPairRetirementGitFixture(base, head);
    try {
      return checkPairRetirement(fixture.root, fixture.baseCommit, fixture.headCommit);
    } finally {
      fixture.cleanup();
    }
  };

  it("CANDIDATE-U-LOGPATH-021 旧・新のどちらに足した記録も宣言として読む", () => {
    for (const path of [record(1), `${DEV}${record(1)}`]) {
      expect(run(docs, { ...retired, [path]: declaration(design) })).toMatchObject({ ok: true });
    }
  });

  it("CANDIDATE-U-LOGPATH-029 設計とテスト設計の移動は対の喪失にしない", () => {
    const moved: Files = {
      [`${DEV}${design}`]: designDoc("L1", `${DEV}${shared}`),
      [`${DEV}${other}`]: designDoc("L2", `${DEV}${shared}`),
      [`${DEV}${shared}`]: testDesignDoc(`${DEV}${at("docs", "design", "harness", "")}`),
    };
    expect(run(docs, moved)).toMatchObject({ ok: true });
  });

  it("CANDIDATE-U-LOGPATH-029 移動だけの記録は新しい宣言に数えない", () => {
    const base = { ...retired, [record(1)]: declaration(design) };
    const moved = { ...retired, [`${DEV}${record(1)}`]: declaration(design) };
    expect(run(base, moved)).toMatchObject({ ok: true });
    // 移動と同時に足した記録だけが宣言になる。
    const added = run(
      { ...docs, [record(1)]: declaration(design) },
      {
        [design]: docs[design] as string,
        [shared]: docs[shared] as string,
        [`${DEV}${record(1)}`]: declaration(design),
        [`${DEV}${record(2)}`]: declaration(other),
      },
    );
    expect(added).toMatchObject({ ok: true });
  });

  it("CANDIDATE-U-LOGPATH-029 同じ記録が旧・新の両方にある tree は例外にする", () => {
    const two = {
      ...retired,
      [record(1)]: declaration(design),
      [`${DEV}${record(1)}`]: declaration(design),
    };
    const one = { ...retired, [record(1)]: declaration(design) };
    for (const [base, head] of [
      [two, one],
      [one, two],
    ]) {
      const result = run(base as Files, head as Files);
      expect(result.ok).toBe(false);
      expect(result.messages.join("\n")).toContain("retirement_record_ambiguous");
    }
  });
});
