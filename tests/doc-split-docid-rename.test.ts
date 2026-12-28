/**
 * issue #2868: 文書 ID が一致する削除と追加を改名として引き継ぐ (L6 doc-split-gate.md §2 / §7)。
 * oracle: `CANDIDATE-U-DOCSPLIT-031`。temp の実 git repository だけを使う。
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkDocSplit, loadRenamedDocs } from "../src/lint/doc-split-inputs.ts";
import { c1GovJson, c1HarnessDesign } from "./support/placed-repo-path.ts";
import { removeTestTree } from "./support/temp-tree.ts";

// 移動前の名前。本体の配置が動いても、fixture の移動の起点はこの path のまま (#2868)。
const OLD = c1HarnessDesign("L6-function-design/big.md");
const NEW = `dev/${OLD}`;
const OTHER = "dev/docs/design/harness/L6-function-design/other.md";
const BASELINE = c1GovJson("doc-split-baseline");
const L11 = "docs/test-design/harness/L11-big.md";
const L12 = "docs/test-design/harness/L12-big.md";
const L12_NEW = "dev/docs/test-design/harness/L12-acceptance/L12-big.md";

let root = "";
afterEach(() => removeTestTree(root));

const git = (...args: string[]): string =>
  execFileSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

function write(path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

/** `lines` 行、見出し 20 個。見出し以外の行は `prefix` で全行が変わる。 */
function doc(lines: number, prefix: string): string {
  const body = Array.from({ length: lines - 20 }, (_, i) => `${prefix}/reference-${i}.md`);
  return [...body, ...Array.from({ length: 20 }, (_, i) => `## H${i + 1}`)].join("\n");
}

const baseline = (path: string, lines: number): string =>
  `${JSON.stringify({ [path]: { lines, responsibilities: 20 } })}\n`;

function seedTopic(): void {
  write(OLD, doc(500, "docs"));
  write(BASELINE, baseline(OLD, 500));
}

/** merge-base に `seed` (既定は旧 path の 500 行の文書) を置き、`change` を加えて commit する。 */
function repo(change: () => void, seed: () => void = seedTopic): void {
  root = mkdtempSync(join(tmpdir(), "ut-tdd-doc-split-docid-"));
  git("init", "--quiet");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "UT-TDD test");
  seed();
  git("add", "-A");
  git("commit", "--quiet", "-m", "seed");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  change();
  git("add", "-A");
  git("commit", "--quiet", "-m", "change");
}

/** 旧 path を消し、本文を書き換えた文書を `to` に置いて baseline を付け替える。 */
function move(to: string, lines = 500): void {
  git("rm", "--quiet", OLD);
  write(to, doc(lines, "dev/docs"));
  write(BASELINE, baseline(to, lines));
}

/** fixture の前提: git は改名 (R 行) と判定していない。 */
function expectNoGitRename(): void {
  const status = git("diff", "-M", "--name-status", "origin/main");
  expect(status).not.toMatch(/^R/m);
}

const messages = () => {
  const result = checkDocSplit(root);
  return { ok: result.ok, text: result.messages.join("\n") };
};

/** 層文書 (上限 1200 行) の baseline の行。 */
const layerRows = (rows: Record<string, number>): string =>
  `${JSON.stringify(
    Object.fromEntries(
      Object.entries(rows).map(([path, lines]) => [path, { lines, responsibilities: null }]),
    ),
  )}\n`;

/** merge-base に同じ ID へ写る層文書を置き、削除して `added` に同じ内容を足す。 */
function relayer(previous: Record<string, number>, added: readonly string[]): void {
  repo(
    () => {
      git("rm", "--quiet", ...Object.keys(previous));
      for (const path of added) write(path, doc(1300, "dev/docs"));
      write(BASELINE, layerRows({ [L12_NEW]: 1300 }));
    },
    () => {
      for (const [path, lines] of Object.entries(previous)) write(path, doc(lines, path));
      write(BASELINE, layerRows(previous));
    },
  );
  expectNoGitRename();
  expect(loadRenamedDocs(root)).toEqual({ kind: "found", renames: [] });
  expect(messages().ok).toBe(false);
  expect(messages().text).toContain("doc-split-baseline-grown");
}

describe("文書 ID による引き継ぎ (CANDIDATE-U-DOCSPLIT-031)", () => {
  it("CANDIDATE-U-DOCSPLIT-031: (a) 書き換えの多い移動は改名として baseline を引き継ぐ", () => {
    repo(() => move(NEW));
    expectNoGitRename();
    expect(loadRenamedDocs(root)).toEqual({ kind: "found", renames: [{ from: OLD, to: NEW }] });
    expect(messages()).toEqual({ ok: true, text: "checked=1 over=0 stale=0 baseline=1" });
  });

  it("CANDIDATE-U-DOCSPLIT-031: (b) 行数が増えた移動は baseline の引き上げ", () => {
    repo(() => move(NEW, 501));
    expectNoGitRename();
    expect(messages().ok).toBe(false);
    expect(messages().text).toContain("doc-split-baseline-grown");
  });

  it("CANDIDATE-U-DOCSPLIT-031: (c) 移動元が残る複製は組にしない", () => {
    repo(() => {
      write(NEW, doc(500, "dev/docs"));
      write(BASELINE, baseline(NEW, 500));
    });
    expect(loadRenamedDocs(root)).toEqual({ kind: "found", renames: [] });
    expect(messages().ok).toBe(false);
    expect(messages().text).toContain("doc-split-baseline-grown");
  });

  it("CANDIDATE-U-DOCSPLIT-031: (d) 文書 ID が一致しない削除と追加は組にしない", () => {
    repo(() => move(OTHER));
    expectNoGitRename();
    expect(loadRenamedDocs(root)).toEqual({ kind: "found", renames: [] });
    expect(messages().text).toContain("doc-split-baseline-grown");
  });

  it("CANDIDATE-U-DOCSPLIT-031: (e) 引き継ぎがあっても新規の上限超過は拒否する", () => {
    const added = "dev/docs/design/harness/L6-function-design/added.md";
    repo(() => {
      move(NEW);
      write(added, doc(401, "added"));
    });
    const result = messages();
    expect(result.ok).toBe(false);
    expect(result.text).toContain("new-doc-over-limit");
    expect(result.text).not.toContain("doc-split-baseline-grown");
  });

  it("CANDIDATE-U-DOCSPLIT-031: (f) 同じ ID の削除が 2 件なら引き継がない", () => {
    relayer({ [L11]: 1300, [L12]: 1250 }, [L12_NEW]);
  });

  it("CANDIDATE-U-DOCSPLIT-031: (g) 同じ ID の追加が 2 件なら引き継がない", () => {
    relayer({ [L11]: 1300 }, [L12, L12_NEW]);
  });

  it("CANDIDATE-U-DOCSPLIT-031: (h) R の組を維持したまま D と A の組も返す", () => {
    const other = "dev/docs/test-design/harness/L12-acceptance/L12-other.md";
    repo(
      () => {
        mkdirSync(dirname(join(root, other)), { recursive: true });
        git("mv", L11, other);
        git("rm", "--quiet", L12);
        write(L12_NEW, doc(1250, "dev/docs"));
        write(BASELINE, layerRows({ [other]: 1300, [L12_NEW]: 1250 }));
      },
      () => {
        write(L11, doc(1300, "eleven"));
        write(L12, doc(1250, "twelve"));
        write(BASELINE, layerRows({ [L11]: 1300, [L12]: 1250 }));
      },
    );
    expect(loadRenamedDocs(root)).toEqual({
      kind: "found",
      renames: [
        { from: L11, to: other },
        { from: L12, to: L12_NEW },
      ],
    });
    expect(messages()).toEqual({ ok: true, text: "checked=2 over=0 stale=0 baseline=2" });
  });

  it("CANDIDATE-U-DOCSPLIT-031: (f)+(h) R の組があっても 1 対 1 でない ID は組にしない", () => {
    const rows = (topic: string, layers: Record<string, number>): string =>
      `${JSON.stringify({
        ...JSON.parse(baseline(topic, 500)),
        ...JSON.parse(layerRows(layers)),
      })}\n`;
    repo(
      () => {
        mkdirSync(dirname(join(root, NEW)), { recursive: true });
        git("mv", OLD, NEW);
        git("rm", "--quiet", L11, L12);
        write(L12_NEW, doc(1300, "dev/docs"));
        write(BASELINE, rows(NEW, { [L12_NEW]: 1300 }));
      },
      () => {
        write(OLD, doc(500, "docs"));
        write(L11, doc(1300, "eleven"));
        write(L12, doc(1250, "twelve"));
        write(BASELINE, rows(OLD, { [L11]: 1300, [L12]: 1250 }));
      },
    );
    expect(loadRenamedDocs(root)).toEqual({ kind: "found", renames: [{ from: OLD, to: NEW }] });
    expect(messages().ok).toBe(false);
    expect(messages().text).toContain(`${L12_NEW}:doc-split-baseline-grown`);
  });
});
