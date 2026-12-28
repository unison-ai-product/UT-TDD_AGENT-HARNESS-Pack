/**
 * issue #2074 Green: `ut-tdd autofix` の oracle (L7 `L7-autofix-before-fail-test-design.md` §3) のうち、
 * 書き込み手順 (009、021) と pre-push の実 hook (020 の a、022、024) を判定する。
 * dev/tests/autofix.test.ts から code-size の上限 (500 行) のために分けた。assert は変えていない。
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { writeWithBackup } from "../src/lint/autofix-write.ts";
import { git } from "./support/autofix-red-fixture.ts";
import { removeTestTree } from "./support/temp-tree.ts";

describe("U-AUTOFIX write procedure (non-overwriting)", () => {
  function scratch(): { dir: string; file: string; hash: string } {
    const dir = mkdtempSync(join(tmpdir(), "utautofix-write-"));
    const file = join(dir, "a.ts");
    writeFileSync(file, "old\n");
    const hash = createHash("sha256").update(Buffer.from("old\n")).digest("hex");
    return { dir, file, hash };
  }
  const listing = (dir: string): string[] => readdirSync(dir).sort();
  const backupsIn = (dir: string): string[] =>
    listing(dir).filter((n) => n.includes("autofix-orig"));

  it("CANDIDATE-U-AUTOFIX-009: no order of foreign edits is overwritten", () => {
    const a = scratch();
    expect(
      writeWithBackup({ abs: a.file, evalHash: "0".repeat(64), eol: "lf" }, "new\n").outcome,
    ).toBe("skippedChanged");
    expect(readFileSync(a.file, "utf8")).toBe("old\n");
    // (b) 再確認の後・退避の前の編集は、退避後の hash 確認で見つけ、原 path へ戻す。
    const b = scratch();
    const edited = writeWithBackup({ abs: b.file, evalHash: b.hash, eol: "lf" }, "new\n", {
      beforeWrite: () => writeFileSync(b.file, "foreign\n"),
    });
    expect(edited.outcome).toBe("conflict");
    expect(readFileSync(b.file, "utf8")).toBe("foreign\n");
    expect(backupsIn(b.dir)).toEqual([]);
    // (c) 退避の後・置く前に他者が新しい file を作った: 上書きせず、退避も残す。
    const c = scratch();
    const raced = writeWithBackup({ abs: c.file, evalHash: c.hash, eol: "lf" }, "new\n", {
      afterRename: () => writeFileSync(c.file, "created by someone else\n"),
    });
    expect(raced.outcome).toBe("conflict");
    expect(readFileSync(c.file, "utf8")).toBe("created by someone else\n");
    expect(readFileSync(raced.backup ?? "", "utf8")).toBe("old\n");
    // (d) 置いた後、古いハンドルが退避へ書いた編集は、退避に残り次の実行で見つかる。
    const d = scratch();
    const late = writeWithBackup({ abs: d.file, evalHash: d.hash, eol: "lf" }, "new\n", {
      afterLink: () => {
        const name = backupsIn(d.dir)[0] ?? "";
        appendFileSync(join(d.dir, name), "late\n");
      },
    });
    expect(late.outcome).toBe("fixed");
    expect(readFileSync(d.file, "utf8")).toBe("new\n");
    expect(readFileSync(late.backup ?? "", "utf8")).toBe("old\nlate\n");
    // (e) 前回の退避が残っていても、新しい一意名で退避する。
    const e = scratch();
    const first = writeWithBackup({ abs: e.file, evalHash: e.hash, eol: "lf" }, "new\n");
    writeFileSync(e.file, "old\n");
    const second = writeWithBackup({ abs: e.file, evalHash: e.hash, eol: "lf" }, "new2\n");
    expect(first.backup).not.toBe(second.backup);
    expect(backupsIn(e.dir)).toHaveLength(2);
    // (f) 復元の直前に他者が原 path に file を作った: 復元で上書きせず、退避を残す。
    const f = scratch();
    const restoreRace = writeWithBackup({ abs: f.file, evalHash: f.hash, eol: "lf" }, "new\n", {
      beforeWrite: () => writeFileSync(f.file, "foreign\n"),
      beforeRestore: () => writeFileSync(f.file, "foreign two\n"),
    });
    expect(restoreRace.outcome).toBe("conflict");
    expect(readFileSync(f.file, "utf8")).toBe("foreign two\n");
    expect(readFileSync(restoreRace.backup ?? "", "utf8")).toBe("foreign\n");
  });

  it("CANDIDATE-U-AUTOFIX-021: a failing write leaves the original bytes and no temp or backup file", () => {
    const s = scratch();
    const run = writeWithBackup({ abs: s.file, evalHash: s.hash, eol: "lf" }, "new\n", {
      beforeWrite: () => {
        throw new Error("disk full");
      },
    });
    expect(run.outcome).toBe("failed");
    expect(readFileSync(s.file, "utf8")).toBe("old\n");
    expect(listing(s.dir)).toEqual(["a.ts"]);
  });

  it("CANDIDATE-U-AUTOFIX-021 (foreign temp): a colliding temp name is retried and the foreign file is kept", () => {
    const s = scratch();
    const foreign = join(s.dir, "a.ts.autofix-tmp.foreign");
    writeFileSync(foreign, "FOREIGN TEMP");
    const names = [foreign, join(s.dir, "a.ts.autofix-tmp.fresh")];
    const run = writeWithBackup({ abs: s.file, evalHash: s.hash, eol: "lf" }, "new\n", {
      tmpName: () => names.shift() ?? foreign,
    });
    expect(run.outcome).toBe("fixed");
    expect(readFileSync(foreign, "utf8")).toBe("FOREIGN TEMP");
    expect(readFileSync(s.file, "utf8")).toBe("new\n");
  });

  it("CANDIDATE-U-AUTOFIX-021 (partial write): a temp file this run created is removed when writing it fails", () => {
    const s = scratch();
    const run = writeWithBackup({ abs: s.file, evalHash: s.hash, eol: "lf" }, "new\n", {
      afterTmpOpen: () => {
        throw new Error("ENOSPC");
      },
    });
    expect(run.outcome).toBe("failed");
    expect(readFileSync(s.file, "utf8")).toBe("old\n");
    expect(listing(s.dir)).toEqual(["a.ts"]);
  });

  it("CANDIDATE-U-AUTOFIX-021 (short write): a short write is continued until every byte is written", () => {
    const s = scratch();
    const run = writeWithBackup(
      { abs: s.file, evalHash: s.hash, eol: "lf" },
      "export const repaired = 2;\n",
      {
        writeChunk: (fd, bytes, offset) => writeSync(fd, bytes, offset, 3),
      },
    );
    expect(run.outcome).toBe("fixed");
    expect(readFileSync(s.file, "utf8")).toBe("export const repaired = 2;\n");
  });

  it("CANDIDATE-U-AUTOFIX-021 (close failure): a close that fails still removes the temp file this run created", () => {
    const s = scratch();
    const run = writeWithBackup({ abs: s.file, evalHash: s.hash, eol: "lf" }, "new\n", {
      closeTmp: (fd) => {
        closeSync(fd);
        throw new Error("EIO");
      },
    });
    expect(run.outcome).toBe("failed");
    expect(readFileSync(s.file, "utf8")).toBe("old\n");
    expect(listing(s.dir)).toEqual(["a.ts"]);
  });

  it("CANDIDATE-U-AUTOFIX-026 (crlf write): the fixed text uses the checkout line ending", () => {
    const s = scratch();
    expect(writeWithBackup({ abs: s.file, evalHash: s.hash, eol: "crlf" }, "a\nb\n").outcome).toBe(
      "fixed",
    );
    expect(readFileSync(s.file, "utf8")).toBe("a\r\nb\r\n");
  });
});

describe("U-AUTOFIX pre-push hook (real hook, stub CLI)", () => {
  // 実 hook は書き込める実行 snapshot から起動する。POSIX では HEAD snapshot が 0o444 で封印され、
  // 実行 bit の無い hook を git が黙って飛ばすため (dev/tests/secret-scan-diff.test.ts と同じ置き場)。
  const snapshot = process.cwd();
  const hooksDir = join(snapshot, "dev/scripts", "git-hooks");
  const stubCli = [
    'import { readFileSync, writeFileSync } from "node:fs";',
    "writeFileSync(process.env.AUTOFIX_LOG ?? '', JSON.stringify({ args: process.argv.slice(2), stdin: readFileSync(0, 'utf8') }));",
    "process.exit(Number(process.env.AUTOFIX_EXIT ?? 0));",
  ].join("\n");
  const identity = ["-c", "user.name=t", "-c", "user.email=t@e.invalid"];

  function setup(): { work: string; clone: string; log: string } {
    const work = mkdtempSync(join(tmpdir(), "utautofix-hook-"));
    const bare = join(work, "remote.git");
    const clone = join(work, "clone");
    mkdirSync(bare);
    mkdirSync(clone);
    git(bare, ["init", "-q", "--bare"]);
    git(clone, ["init", "-q", "-b", "main"]);
    git(clone, ["remote", "add", "origin", bare]);
    mkdirSync(join(clone, "src"));
    writeFileSync(join(clone, "src", "cli.ts"), stubCli);
    writeFileSync(join(clone, "a.txt"), "a\n");
    git(clone, ["add", "."]);
    git(clone, [...identity, "commit", "-qm", "init"]);
    return { work, clone, log: join(work, "autofix.json") };
  }

  function push(clone: string, refspecs: string[], env: NodeJS.ProcessEnv) {
    return spawnSync("git", ["-c", `core.hooksPath=${hooksDir}`, "push", "origin", ...refspecs], {
      cwd: clone,
      encoding: "utf8",
      env: { ...process.env, ...env },
    });
  }

  const seen = (log: string): { args: string[]; stdin: string } =>
    JSON.parse(readFileSync(log, "utf8")) as { args: string[]; stdin: string };

  it("CANDIDATE-U-AUTOFIX-024: stdin reaches autofix unchanged; its exit code and the secret scan's combine", () => {
    const h = setup();
    try {
      const env = { AUTOFIX_LOG: h.log, AUTOFIX_EXIT: "0" };
      expect(push(h.clone, ["HEAD:refs/heads/main"], env).status).toBe(0);
      expect(seen(h.log).args).toEqual(["autofix", "--pre-push"]);
      expect(seen(h.log).stdin).toMatch(/^HEAD [0-9a-f]{40} refs\/heads\/main 0{40}/);
      writeFileSync(join(h.clone, "b.txt"), "b\n");
      git(h.clone, ["add", "b.txt"]);
      git(h.clone, [...identity, "commit", "-qm", "b"]);
      // autofix が 10 (直した) なら、secret 検査が通っても push を止める。
      expect(
        push(h.clone, ["HEAD:refs/heads/main"], { ...env, AUTOFIX_EXIT: "10" }).status,
      ).not.toBe(0);
      // 複数 ref を 1 回の push で渡すと、両方の行が autofix に届く。
      const multi = push(h.clone, ["HEAD:refs/heads/one", "HEAD~1:refs/heads/two"], env);
      expect(multi.status).toBe(0);
      expect(seen(h.log).stdin).toContain("refs/heads/one");
      expect(seen(h.log).stdin).toContain("refs/heads/two");
      // 削除 push: local sha が全ゼロの行が届く。
      expect(push(h.clone, [":refs/heads/one"], env).status).toBe(0);
      expect(seen(h.log).stdin).toMatch(/ 0{40} /);
    } finally {
      removeTestTree(h.work);
    }
  }, 120000);

  it("CANDIDATE-U-AUTOFIX-024 (secret failure): autofix still runs when the secret scan fails", () => {
    const h = setup();
    try {
      // secret 検査の対象 prefix (docs/ 等) の中に置く。直下の file は検査されない。
      mkdirSync(join(h.clone, "docs"));
      writeFileSync(join(h.clone, "docs", "leak.md"), `ghp_${"a".repeat(20)}\n`);
      git(h.clone, ["add", "docs/leak.md"]);
      git(h.clone, [...identity, "commit", "-qm", "leak"]);
      const env = {
        AUTOFIX_LOG: h.log,
        AUTOFIX_EXIT: "0",
        UT_TDD_PRE_PUSH_SECRET_SCAN_MODE: "fail-close",
      };
      const run = push(h.clone, ["HEAD:refs/heads/main"], env);
      expect(run.status).not.toBe(0);
      expect(existsSync(h.log)).toBe(true);
      expect(seen(h.log).stdin).toContain("refs/heads/main");
    } finally {
      removeTestTree(h.work);
    }
  }, 120000);

  it("CANDIDATE-U-AUTOFIX-020/022: the hook calls ut-tdd autofix and never starts doctor", () => {
    const hook = readFileSync(join(hooksDir, "pre-push"), "utf8");
    expect(hook).toContain('src/cli.ts" autofix --pre-push');
    expect(hook).not.toMatch(/\bdoctor\b/);
    const cli = readFileSync(join(snapshot, "src", "cli", "autofix.ts"), "utf8");
    expect(cli).not.toMatch(/\bdoctor\b/);
    for (const name of ["autofix-io.ts", "autofix-write.ts"]) {
      const io = readFileSync(join(snapshot, "src", "lint", name), "utf8");
      expect(io, name).not.toMatch(/runDoctor|doctor\.ts/);
    }
  });
});
