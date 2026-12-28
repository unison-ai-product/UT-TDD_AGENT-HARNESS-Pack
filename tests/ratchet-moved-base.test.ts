import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fileAtCommit, showAtCommit } from "../src/lint/bounded-git.ts";
import { CODE_SIZE_BASELINE_PATH } from "../src/lint/code-size.ts";
import { checkCodeSize, loadPreviousCodeSizeBaseline } from "../src/lint/code-size-inputs.ts";
import {
  checkDesignDocOwnerRepo,
  DESIGN_DOC_OWNER_BASELINE_PATH,
} from "../src/lint/design-doc-owner-inputs.ts";
import { checkDocSplit, DOC_SPLIT_BASELINE_PATH } from "../src/lint/doc-split-inputs.ts";
import { PRIVACY_SCAN_BASELINE_PATH } from "../src/lint/privacy-scan.ts";
import { loadPreviousPrivacyBaseline } from "../src/lint/privacy-scan-inputs.ts";
import { createGitRepoGatePort } from "../src/redteam/git-port.ts";
import { BASELINE_PATH as REDTEAM_BASELINE_PATH } from "../src/redteam/repo-gate.ts";
import { placedDocId } from "../src/shared/dual-root-docs.ts";
import { singleLogicalRoot } from "../src/shared/logical-roots.ts";
import { pathAtCommit } from "../src/shared/path-at-commit.ts";
import { removeTestTree } from "./support/temp-tree.ts";

// #2876: 文書を移動する変更で、merge-base の基準値を「無い」と取り違えない。一時の git repo だけを使い、実 repo は読まない。
// 検査が使う基準の path (定数) は再編の変換で変わる。HEAD は定数の path、比較元は反対側の配置に置くので、
// 変換の前後のどちらでも「比較元だけが別の配置」になる。

const NEW = "dev/";
const isPlaced = (path: string): boolean => path.startsWith(NEW);
/** 同じ文書の、反対側の配置での path。 */
const otherSide = (path: string): string =>
  isPlaced(path) ? path.slice(NEW.length) : placedDocId(path);
const HEAD_PREFIX = isPlaced(DOC_SPLIT_BASELINE_PATH) ? NEW : "";
const headDoc = (name: string): string => `${HEAD_PREFIX}docs/design/harness/${name}`;

type Files = Record<string, string>;
let scratch = "";

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "ratchet-moved-base-"));
});
afterAll(() => removeTestTree(scratch));

function git(root: string, ...args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true,
  });
}

function writeTree(root: string, files: Files): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text, "utf8");
  }
}

/** base を origin/main に、head をその次の commit にした repo。 */
function repo(base: Files, head: Files): string {
  const root = mkdtempSync(join(scratch, "repo-"));
  git(root, "init", "-b", "main");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "user.name", "Ratchet Test");
  git(root, "config", "core.autocrlf", "false");
  // 本体の印と、本体に必ずある test の root。印が無い checkout は導入先として扱われ、dev/ を読まない。
  const marker = JSON.stringify({ utTdd: { artifactProfile: "source" } });
  writeTree(root, { "tests/keep.test.ts": "export {};\n", "package.json": marker, ...base });
  git(root, "add", "-A");
  git(root, "commit", "-m", "base");
  git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
  if (Object.keys(base).length > 0) git(root, "rm", "-r", "-q", "--", ...Object.keys(base));
  writeTree(root, head);
  git(root, "add", "-A");
  git(root, "commit", "--allow-empty", "-m", "head");
  return root;
}

const reader =
  (root: string) =>
  (args: readonly string[]): string =>
    git(root, ...args);

describe("pathAtCommit", () => {
  it("同じ path、移動だけした文書、層番号が変わった文書を引く", () => {
    const root = repo(
      {
        "docs/governance/a.json": "{}\n",
        "docs/test-design/harness/L8-x-test-design.md": "x\n",
      },
      {},
    );
    const at = (path: string) => pathAtCommit(reader(root), "origin/main", path);
    expect(at("docs/governance/a.json")).toBe("docs/governance/a.json");
    expect(at("dev/docs/governance/a.json")).toBe("docs/governance/a.json");
    expect(at("dev/docs/test-design/harness/L9-integration/L9-x-test-design.md")).toBe(
      "docs/test-design/harness/L8-x-test-design.md",
    );
    expect(showAtCommit(root, "origin/main", "dev/docs/governance/a.json")).toBe("{}\n");
  });

  it("本当に無い文書、文書でない file、移動しない文書は無いと返す", () => {
    const root = repo({ "docs/governance/a.json": "{}\n", "tests/a.test.ts": "x\n" }, {});
    const at = (path: string) => pathAtCommit(reader(root), "origin/main", path);
    expect(at("dev/docs/governance/b.json")).toBeNull();
    expect(at("dev/tests/a.test.ts")).toBeNull();
    expect(at("docs/adr/a.json")).toBeNull();
    expect(showAtCommit(root, "origin/main", "dev/docs/governance/b.json")).toBe("absent");
  });

  it("候補が 2 つあるときと git が失敗したときは、無いと扱わない", () => {
    const root = repo(
      {
        "docs/test-design/harness/L11-x-test-design.md": "x\n",
        "dev/docs/test-design/harness/L12-acceptance/L12-x-test-design.md": "y\n",
      },
      {},
    );
    const path = "docs/test-design/harness/L12-x-test-design.md";
    expect(() => pathAtCommit(reader(root), "origin/main", path)).toThrow(
      "path_at_commit_ambiguous",
    );
    expect(fileAtCommit(root, "origin/main", path)).toBeNull();
    expect(showAtCommit(root, "no-such-commit", "dev/docs/governance/a.json")).toBeNull();
  });
});

const body = (lines: number): string => "x\n".repeat(lines);
const kinds = (findings: readonly { kind: string }[]): string[] =>
  [...new Set(findings.map((finding) => finding.kind))].sort();

describe("doc-split", () => {
  const doc = headDoc("L5-detailed-design/big.md");
  const files = (path: string, baselinePath: string, lines: number): Files => ({
    [path]: body(lines),
    [baselinePath]: JSON.stringify({ [path]: { lines, responsibilities: null } }),
  });
  const base = files(otherSide(doc), otherSide(DOC_SPLIT_BASELINE_PATH), 1300);

  it("移動だけなら通る", () => {
    const result = checkDocSplit(repo(base, files(doc, DOC_SPLIT_BASELINE_PATH, 1300)));
    expect(result.findings).toEqual([]);
  });

  it("移動と同時に基準を引き上げると落ちる", () => {
    const result = checkDocSplit(repo(base, files(doc, DOC_SPLIT_BASELINE_PATH, 1310)));
    expect(kinds(result.findings)).toEqual(["doc-split-baseline-grown"]);
  });

  it("比較元に基準が本当に無ければ、初回の記録として merge-base の実測と照合する", () => {
    const old = otherSide(doc);
    const recorded = files(doc, DOC_SPLIT_BASELINE_PATH, 1310);
    const result = checkDocSplit(repo({ [old]: body(1300) }, recorded));
    expect(kinds(result.findings)).toEqual(["doc-split-initial-baseline-grown"]);
  });
});

describe("design-doc-owner", () => {
  const [listed, unlisted] = [headDoc("L4-basic-design/a.md"), headDoc("L4-basic-design/b.md")];
  const noOwner = "---\nlayer: L4\n---\n\n# 本文\n";
  const withOwner = "---\nlayer: L4\nowner: PM\n---\n\n# 本文\n";
  const list = (paths: string[]) => JSON.stringify({ grandfathered: paths });
  const base: Files = {
    [otherSide(listed)]: noOwner,
    [otherSide(unlisted)]: withOwner,
    [otherSide(DESIGN_DOC_OWNER_BASELINE_PATH)]: list([otherSide(listed)]),
  };

  it("移動だけなら通る", () => {
    const head = {
      [listed]: noOwner,
      [unlisted]: withOwner,
      [DESIGN_DOC_OWNER_BASELINE_PATH]: list([listed]),
    };
    expect(checkDesignDocOwnerRepo(repo(base, head)).ok).toBe(true);
  });

  it("移動と同時に猶予の一覧へ既存の文書を足すと落ちる", () => {
    const head = {
      [listed]: noOwner,
      [unlisted]: noOwner,
      [DESIGN_DOC_OWNER_BASELINE_PATH]: list([listed, unlisted]),
    };
    expect(checkDesignDocOwnerRepo(repo(base, head)).messages).toEqual([
      `design-doc-owner - violation: down.baseline_grew ${unlisted}`,
    ]);
  });
});

describe("code-size", () => {
  const source = (lines: number): string => "export {};\n".repeat(lines);
  const files = (baselinePath: string, lines: number): Files => ({
    "src/a.ts": source(lines),
    [baselinePath]: JSON.stringify({ "src/a.ts": { lines, functionExcess: null } }),
  });
  const base = files(otherSide(CODE_SIZE_BASELINE_PATH), 600);

  it("移動だけなら、比較元の基準を読んで通る", () => {
    const root = repo(base, files(CODE_SIZE_BASELINE_PATH, 600));
    expect(loadPreviousCodeSizeBaseline(root).kind).toBe("found");
    expect(checkCodeSize(root).findings).toEqual([]);
  });

  it("移動と同時に基準を引き上げると、比較元の基準との差で落ちる", () => {
    const root = repo(base, files(CODE_SIZE_BASELINE_PATH, 610));
    expect(kinds(checkCodeSize(root).findings)).toEqual(["code-size-baseline-grown"]);
  });
});

describe("privacy-scan と redteam の基準", () => {
  it("移動しても比較元の基準を読む", () => {
    const root = repo(
      {
        [otherSide(PRIVACY_SCAN_BASELINE_PATH)]: "[]\n",
        [otherSide(REDTEAM_BASELINE_PATH)]: '{"threatIds":[]}\n',
      },
      {},
    );
    expect(loadPreviousPrivacyBaseline(root)).toEqual({ kind: "found", baseline: [] });
    const port = createGitRepoGatePort(root);
    expect(port.showAtRef("origin/main", REDTEAM_BASELINE_PATH)).toBe('{"threatIds":[]}\n');
  });

  it("本当に無ければ無いと返す", () => {
    const root = repo({}, {});
    expect(loadPreviousPrivacyBaseline(root)).toEqual({ kind: "absent" });
    const port = createGitRepoGatePort(root);
    expect(port.showAtRef("origin/main", REDTEAM_BASELINE_PATH)).toBeUndefined();
    expect(() => port.showAtRef("no-such-ref", REDTEAM_BASELINE_PATH)).toThrow();
  });
});

describe("oracle-baseline-ratchet", () => {
  // script は依存 (typescript) を解決できる実行用 snapshot から起動し、比較する commit は一時の repo に置く。
  const script = resolve(
    singleLogicalRoot(process.cwd(), "scripts"),
    "oracle-baseline-ratchet.mjs",
  );
  const path = `${HEAD_PREFIX}docs/governance/oracle-test-trace-baseline.json`;
  const baseline = (legacy: string[]) =>
    `${JSON.stringify({ schemaVersion: 2, legacy, widened: [], citations: [] })}\n`;
  const run = (head: string[]) => {
    const root = repo({ [otherSide(path)]: baseline(["U-A-001"]) }, { [path]: baseline(head) });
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

  it("移動だけなら通り、同時に基準を増やすと落ちる", () => {
    expect(run(["U-A-001"])).toEqual({ status: 0, stderr: "" });
    expect(run(["U-A-001", "U-A-002"])).toEqual({
      status: 1,
      stderr: "checkOracleBaselineRatchet: baseline_growth",
    });
  });
});
