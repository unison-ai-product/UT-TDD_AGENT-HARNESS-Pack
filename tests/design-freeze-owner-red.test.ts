import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { gitTextRaw as git } from "./support/git.ts";
import { importRepoModule } from "./support/repo-layout.ts";
import { removeTestTree } from "./support/temp-tree.ts";

/*
 * L3 / L4 設計文書の freeze を owner 以外に許さない gate の Red テスト (issue #2479、AC-040 (b))。
 * 契約: dev/docs/design/harness/L6-function-design/design-freeze-owner-gate.md
 * oracle: dev/docs/test-design/harness/L7-unit/L7-design-freeze-owner-gate-test-design.md (U-DFRZ-001〜010、CANDIDATE-U-DFRZ-011〜012)
 *
 * Red の段階では全件 `it.fails` (期待 Red)。モジュールは import せず各 test の中で動的に読むので、
 * 実装が無い間も本ファイルは読み込めて、各 test は契約と違う結果で落ちる。
 * Green の PR で `it.fails` を `it` に戻した (test は弱めていない)。
 *
 * U-DFRZ-010 (b) と CANDIDATE-U-DFRZ-013〜017 (confirmed 文書の本文保護、issue #2784) は
 * dev/tests/design-freeze-owner-confirmed-body-red.test.ts が引用する。
 */

const CLI_PATH = join(process.cwd(), "src", "cli.ts");
const L3_PATH = "dev/docs/design/harness/L3-functional/a.md";
const L4_PATH = "dev/docs/design/harness/L4-basic-design/d.md";
const L5_PATH = "dev/docs/design/harness/L5-detailed-design/c.md";
const CLAUDE_TRAILER = "Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>";
const CODEX_TRAILER = "Co-Authored-By: Codex <noreply@openai.com>";

// 実装前は module が無い。import 先を変数に置いて型解決を遅らせ、tsc を通したまま各 test を Red にする。
const FREEZE_MODULE = "src/github/design-freeze-owner.ts";

interface FreezeTransition {
  path: string;
  ownerText: string;
  freezeCommitMessage: string | null;
}

interface FreezeModule {
  familyOfCommit(message: string): string;
  ownerFamily(ownerText: string): string;
  checkDesignFreezeOwner(input: { freezes: FreezeTransition[] }): {
    ok: boolean;
    findings: { path: string; code: string }[];
  };
}

const freezeModule = () => importRepoModule<FreezeModule>(FREEZE_MODULE);

const DFRZ_OK = {
  path: L3_PATH,
  ownerText: "PM (claude)",
  freezeCommitMessage: `docs(design): freeze a\n\n${CLAUDE_TRAILER}\n`,
};

function doc(owner: string | null, status: "draft" | "confirmed", layer = "L3"): string {
  const ownerLine = owner === null ? "" : `owner: ${owner}\n`;
  return `---\nlayer: ${layer}\nstatus: ${status}\n${ownerLine}---\n\n# 本文\n`;
}

function initRepo(files: Record<string, string>): { root: string; base: string } {
  const root = mkdtempSync(join(tmpdir(), "ut-tdd-design-freeze-owner-"));
  git(root, "init", "--quiet");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "user.name", "UT-TDD test");
  for (const [path, content] of Object.entries(files)) writeRepoFile(root, path, content);
  commit(root, "seed");
  return { root, base: git(root, "rev-parse", "HEAD").trim() };
}

function writeRepoFile(root: string, path: string, content: string): void {
  const absolute = join(root, path);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content);
}

function commit(root: string, message: string): string {
  git(root, "add", "-A");
  git(root, "commit", "--quiet", "--allow-empty", "-m", message);
  return git(root, "rev-parse", "HEAD").trim();
}

function runCli(root: string, args: string[]) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
}

function designProtectionJson(root: string, base: string, head: string) {
  const run = runCli(root, [
    "github",
    "design-protection",
    "--base",
    base,
    "--head",
    head,
    "--json",
  ]);
  expect(run.error?.message ?? "", "production CLI must start").toBe("");
  return {
    status: run.status,
    json: JSON.parse(run.stdout) as { ok: boolean; violations: unknown[] } & Record<
      string,
      unknown
    >,
  };
}

function withRepo(files: Record<string, string>, body: (root: string, base: string) => void) {
  const { root, base } = initRepo(files);
  try {
    body(root, base);
  } finally {
    removeTestTree(root);
  }
}

describe("design freeze owner gate: familyOfCommit", () => {
  it("U-DFRZ-001: Claude の trailer は claude (model 名を問わない)", async () => {
    const { familyOfCommit } = await freezeModule();
    expect(
      familyOfCommit("docs: x\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>\n"),
    ).toBe("claude");
    expect(
      familyOfCommit("docs: x\n\nCo-Authored-By: Claude Haiku 5.5 <noreply@anthropic.com>\n"),
    ).toBe("claude");
  });

  it("U-DFRZ-002: Codex / OpenAI / GPT の表記はすべて codex", async () => {
    const { familyOfCommit } = await freezeModule();
    for (const name of ["Codex", "OpenAI Codex", "GPT-6"]) {
      expect(
        familyOfCommit(`docs: x\n\nCo-Authored-By: ${name} <noreply@openai.com>\n`),
        name,
      ).toBe("codex");
    }
  });

  it("U-DFRZ-003: trailer が無い・両方ある・本文中の行は unknown", async () => {
    const { familyOfCommit } = await freezeModule();
    expect(familyOfCommit("docs: x\n\nbody only\n")).toBe("unknown");
    expect(
      familyOfCommit(
        "docs: x\n\nCo-Authored-By: Claude Opus 5.5 <a@example.invalid>\nCo-Authored-By: Codex <b@example.invalid>\n",
      ),
    ).toBe("unknown");
    expect(
      familyOfCommit(
        "docs: x\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>\n\n本文に書いた行です。\n",
      ),
    ).toBe("unknown");
  });
});

describe("design freeze owner gate: ownerFamily", () => {
  it("U-DFRZ-004: 丸括弧の中の語だけを family とする", async () => {
    const { ownerFamily } = await freezeModule();
    expect(ownerFamily("PM (claude)")).toBe("claude");
    expect(ownerFamily("PM (codex)")).toBe("codex");
    expect(ownerFamily("PM")).toBe("unknown");
    expect(ownerFamily("PM (Opus)")).toBe("unknown");
  });
});

describe("design freeze owner gate: checkDesignFreezeOwner", () => {
  it("U-DFRZ-005: owner と freeze の family が一致すれば finding なし", async () => {
    const { checkDesignFreezeOwner } = await freezeModule();
    expect(checkDesignFreezeOwner({ freezes: [DFRZ_OK] })).toEqual({ ok: true, findings: [] });
  });

  it("U-DFRZ-006: owner と違う family の freeze は freezer_not_owner", async () => {
    const { checkDesignFreezeOwner } = await freezeModule();
    const result = checkDesignFreezeOwner({
      freezes: [{ ...DFRZ_OK, ownerText: "PM (codex)" }],
    });
    expect(result.ok).toBe(false);
    expect(result.findings).toEqual([{ path: L3_PATH, code: "dfrz.freezer_not_owner" }]);
  });

  it("U-DFRZ-007: family が unknown なら family_unknown (通さない)", async () => {
    const { checkDesignFreezeOwner } = await freezeModule();
    const result = checkDesignFreezeOwner({
      freezes: [
        { ...DFRZ_OK, freezeCommitMessage: "docs: freeze a\n\nno trailer\n" },
        { ...DFRZ_OK, path: L4_PATH, ownerText: "PM" },
      ],
    });
    expect(result.ok).toBe(false);
    expect(result.findings).toEqual([
      { path: L3_PATH, code: "dfrz.family_unknown" },
      { path: L4_PATH, code: "dfrz.family_unknown" },
    ]);
  });

  it("U-DFRZ-008: owner が 0 名または 2 名なら owner_count_invalid", async () => {
    const { checkDesignFreezeOwner } = await freezeModule();
    const none = checkDesignFreezeOwner({ freezes: [{ ...DFRZ_OK, ownerText: "" }] });
    expect(none.findings).toEqual([{ path: L3_PATH, code: "dfrz.owner_count_invalid" }]);
    const two = checkDesignFreezeOwner({
      freezes: [{ ...DFRZ_OK, ownerText: "PM (claude) / TL (codex)" }],
    });
    expect(two.findings).toEqual([{ path: L3_PATH, code: "dfrz.owner_count_invalid" }]);
  });

  it("U-DFRZ-009: 入力順に依らず全違反を path と code の辞書順で返す", async () => {
    const { checkDesignFreezeOwner } = await freezeModule();
    const violationA = { ...DFRZ_OK, ownerText: "PM (codex)" };
    const violationB = {
      ...DFRZ_OK,
      path: L4_PATH,
      ownerText: "PM",
    };
    const ok = { ...DFRZ_OK, path: "dev/docs/design/harness/L4-basic-design/c.md" };
    const forward = checkDesignFreezeOwner({ freezes: [violationA, violationB, ok] });
    const reverse = checkDesignFreezeOwner({ freezes: [ok, violationB, violationA] });
    expect(forward).toEqual(reverse);
    expect(forward.findings.map((f) => `${f.path}:${f.code}`)).toEqual([
      `${L3_PATH}:dfrz.freezer_not_owner`,
      `${L4_PATH}:dfrz.family_unknown`,
    ]);
  });
});

describe("design freeze owner gate: CLI wiring (実 git repo)", () => {
  it("U-DFRZ-010: draft→confirmed の freeze は owner と family が一致する時だけ通る。L5・改名・fail-close の扱い", () => {
    // (a) L3 draft→confirmed、family 不一致 → 終了 code 1
    withRepo(
      {
        [L3_PATH]: doc("PM (codex)", "draft"),
        [L5_PATH]: doc("PM (codex)", "draft", "L5"),
        "dev/docs/design/harness/L3-functional/b.md": doc("PM (claude)", "confirmed"),
      },
      (root, base) => {
        writeRepoFile(root, L3_PATH, doc("PM (codex)", "confirmed"));
        const head = commit(root, `docs(design): freeze a\n\n${CLAUDE_TRAILER}`);
        const run = designProtectionJson(root, base, head);
        expect(run.status).toBe(1);
        expect(run.json).toMatchObject({ ok: false });
      },
    );
    // (c) L5 の draft→confirmed は対象外 → 0
    withRepo({ [L5_PATH]: doc("PM (codex)", "draft", "L5") }, (root, base) => {
      writeRepoFile(root, L5_PATH, doc("PM (codex)", "confirmed", "L5"));
      const head = commit(root, `docs(design): freeze c\n\n${CLAUDE_TRAILER}`);
      const run = designProtectionJson(root, base, head);
      expect(run.status).toBe(0);
    });
    // (d) L4 draft のまま L5 へ改名して confirmed → 旧 path (L4) で判定して 1
    withRepo({ [L4_PATH]: doc("PM (claude)", "draft", "L4") }, (root, base) => {
      mkdirSync(dirname(join(root, L5_PATH)), { recursive: true });
      git(root, "mv", L4_PATH, L5_PATH);
      writeRepoFile(root, L5_PATH, doc("PM (claude)", "confirmed", "L5"));
      const head = commit(root, `docs(design): move and freeze\n\n${CODEX_TRAILER}`);
      const run = designProtectionJson(root, base, head);
      expect(run.status).toBe(1);
    });
    // (e) git が読めない (存在しない base ref) → fail-close で 1、freezeOwner.ok は false
    withRepo({ [L3_PATH]: doc("PM (claude)", "draft") }, (root) => {
      writeRepoFile(root, L3_PATH, doc("PM (claude)", "confirmed"));
      const head = commit(root, `docs(design): freeze e\n\n${CLAUDE_TRAILER}`);
      const run = designProtectionJson(root, "no-such-ref-dfrz-e", head);
      expect(run.status).toBe(1);
      expect(run.json).toMatchObject({ ok: false, freezeOwner: { ok: false } });
    });
  });

  it("CANDIDATE-U-DFRZ-011: merge-base と head の両端が confirmed でも区間内の freeze 遷移を検査する", () => {
    // 区間内の commit 2 で owner 以外が confirmed に戻す → 1
    withRepo({ [L3_PATH]: doc("PM (claude)", "confirmed") }, (root, base) => {
      writeRepoFile(root, L3_PATH, doc("PM (claude)", "draft"));
      commit(root, "docs(design): reopen a");
      writeRepoFile(root, L3_PATH, doc("PM (claude)", "confirmed"));
      const head = commit(root, `docs(design): refreeze a\n\n${CODEX_TRAILER}`);
      const run = designProtectionJson(root, base, head);
      expect(run.status).toBe(1);
      expect(run.json).toMatchObject({ ok: false });
    });
    // owner を欠く文書の再 freeze → 1 (owner_count_invalid)
    withRepo({ [L3_PATH]: doc("PM (claude)", "confirmed") }, (root, base) => {
      writeRepoFile(root, L3_PATH, doc(null, "draft"));
      commit(root, "docs(design): reopen a");
      writeRepoFile(root, L3_PATH, doc(null, "confirmed"));
      const head = commit(root, `docs(design): refreeze a\n\n${CLAUDE_TRAILER}`);
      expect(designProtectionJson(root, base, head).status).toBe(1);
    });
    // owner と family が一致する再 freeze → 0
    withRepo({ [L3_PATH]: doc("PM (claude)", "confirmed") }, (root, base) => {
      writeRepoFile(root, L3_PATH, doc("PM (claude)", "draft"));
      commit(root, "docs(design): reopen a");
      writeRepoFile(root, L3_PATH, doc("PM (claude)", "confirmed"));
      const head = commit(root, `docs(design): refreeze a\n\n${CLAUDE_TRAILER}`);
      expect(designProtectionJson(root, base, head).status).toBe(0);
    });
    // 変種: 非 owner の freeze (commit 1) を後の owner の再 freeze (commit 3) で打ち消さない → 1
    withRepo({ [L3_PATH]: doc("PM (claude)", "draft") }, (root, base) => {
      writeRepoFile(root, L3_PATH, doc("PM (claude)", "confirmed"));
      commit(root, `docs(design): freeze a\n\n${CODEX_TRAILER}`);
      writeRepoFile(root, L3_PATH, doc("PM (claude)", "draft"));
      commit(root, "docs(design): reopen a");
      writeRepoFile(root, L3_PATH, doc("PM (claude)", "confirmed"));
      const head = commit(root, `docs(design): refreeze a\n\n${CLAUDE_TRAILER}`);
      expect(designProtectionJson(root, base, head).status).toBe(1);
    });
    // merge commit: 両 parent で draft の文書を merge 結果で confirmed にした非 owner の遷移を検査する → 1
    withRepo({ [L3_PATH]: doc("PM (claude)", "draft") }, (root, base) => {
      git(root, "checkout", "--quiet", "-b", "side");
      writeRepoFile(root, "side.txt", "side\n");
      commit(root, "chore: side");
      git(root, "checkout", "--quiet", "-");
      writeRepoFile(root, "main.txt", "main\n");
      commit(root, "chore: main");
      git(root, "merge", "--no-ff", "--no-commit", "side");
      writeRepoFile(root, L3_PATH, doc("PM (claude)", "confirmed"));
      const head = commit(root, `Merge side\n\n${CODEX_TRAILER}`);
      expect(designProtectionJson(root, base, head).status).toBe(1);
    });
    // owner が YAML 配列 ["(claude)", "PM"] は 2 名 (countOwners と同じ数え方) → 1
    withRepo({ [L3_PATH]: doc('["(claude)", "PM"]', "draft") }, (root, base) => {
      writeRepoFile(root, L3_PATH, doc('["(claude)", "PM"]', "confirmed"));
      const head = commit(root, `docs(design): freeze a\n\n${CLAUDE_TRAILER}`);
      expect(designProtectionJson(root, base, head).status).toBe(1);
    });
  });

  it("CANDIDATE-U-DFRZ-012: owner と family が一致する freeze は入口でも通る (検出した freeze を無条件に拒否しない)", () => {
    // owner PM (claude) の L3 を Claude の trailer 付き commit が confirmed にする → 0
    withRepo({ [L3_PATH]: doc("PM (claude)", "draft") }, (root, base) => {
      writeRepoFile(root, L3_PATH, doc("PM (claude)", "confirmed"));
      const head = commit(root, `docs(design): freeze a\n\n${CLAUDE_TRAILER}`);
      const run = designProtectionJson(root, base, head);
      expect(run.status).toBe(0);
      expect(run.json).toMatchObject({ ok: true, violations: [] });
    });
    // owner PM (codex) の L3 を Codex の trailer 付き commit が confirmed にする → 0
    withRepo({ [L3_PATH]: doc("PM (codex)", "draft") }, (root, base) => {
      writeRepoFile(root, L3_PATH, doc("PM (codex)", "confirmed"));
      const head = commit(root, `docs(design): freeze a\n\n${CODEX_TRAILER}`);
      expect(designProtectionJson(root, base, head).status).toBe(0);
    });
    // L4 の owner PM (claude) を Claude が confirmed にする → 0
    withRepo({ [L4_PATH]: doc("PM (claude)", "draft", "L4") }, (root, base) => {
      writeRepoFile(root, L4_PATH, doc("PM (claude)", "confirmed", "L4"));
      const head = commit(root, `docs(design): freeze d\n\n${CLAUDE_TRAILER}`);
      expect(designProtectionJson(root, base, head).status).toBe(0);
    });
  });
});
