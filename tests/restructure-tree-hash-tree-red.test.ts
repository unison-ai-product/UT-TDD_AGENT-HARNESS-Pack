import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect } from "vitest";
import { greenOracle, redWithPreparationPair } from "./support/red-pair.ts";
import {
  api,
  baseFiles,
  type Files,
  lsOf,
  MOVE_TABLE_PATH,
  RESOLUTION_PATH,
  type Scenario,
  scenario,
  str,
  verifyInput,
  writeUntracked,
} from "./support/restructure-tree-hash-fixture.ts";

// Issue #2238 L7 §3 tree hash の算出 (CANDIDATE-U-RTREEHASH-010〜019)。実装は未実装の Red。

function withScenario(
  body: (s: Scenario) => void,
  opts: Parameters<typeof scenario>[0] = {},
): void {
  const s = scenario(opts);
  try {
    body(s);
  } finally {
    s.repo.cleanup();
  }
}

function pathsOf(run: {
  result?: { mismatch?: { entries?: Array<{ path: string; classification: string }> } };
}) {
  return run.result?.mismatch?.entries ?? [];
}

describe("restructure tree hash: tree computation (Red)", () => {
  redWithPreparationPair("CANDIDATE-U-RTREEHASH-010: a head built as expected matches", (t) => {
    withScenario((s) => {
      const run = api(t).runVerification(verifyInput(s, s.head()));
      t.expect(run.exit).toBe(0);
      t.expect(run.result.expected_tree).toBe(s.expectedTree);
      t.expect(run.result.actual_tree).toBe(s.expectedTree);
      t.expect(run.result.match).toBe(true);
    });
  });

  // 010 と record-red の 045 など、no-trust 経路の Red は既定 fixture の CRLF blob (`dev/scripts/run.ps1`) が
  // trusted でない checkout を汚すことで成り立つ。改行設定の override は trusted baseline だけにかかる
  // (#2765)。この oracle はその理由を固定する。no-trust 経路で CRLF を扱う実装が入ったらこの oracle が
  // 失敗するので、そのときに 010・045 の Red を Green へ移す。
  greenOracle(
    "CANDIDATE-U-RTREEHASH-010 (Red の理由): the no-trust checkout is dirty only because of the CRLF blob",
    (t) => {
      withScenario((s) => {
        const run = api(t).runVerification(verifyInput(s, s.head()));
        t.expect(run.exit).toBe(2);
        t.expect(run.classification).toBe("checkout_dirty");
        t.expect(run.result).toBeUndefined();
      });
      const files = baseFiles();
      delete files["dev/scripts/run.ps1"];
      withScenario(
        (s) => {
          const run = api(t).runVerification(verifyInput(s, s.head()));
          t.expect(run.exit).toBe(0);
          t.expect(run.result.expected_tree).toBe(s.expectedTree);
          t.expect(run.result.actual_tree).toBe(s.expectedTree);
          t.expect(run.result.match).toBe(true);
        },
        { files },
      );
    },
  );

  redWithPreparationPair(
    "CANDIDATE-U-RTREEHASH-011: untracked and ignored files never affect the result",
    (t) => {
      withScenario((s) => {
        for (const rel of [
          "untracked.txt",
          ".ut-tdd/state/run.json",
          "node_modules/pkg/index.js",
          ".claude/worktrees/x/file.txt",
          "ignored.log",
        ]) {
          writeUntracked(s.repo.dir, rel);
        }
        writeFileSync(join(s.repo.dir, ".gitignore"), "*.log\n");
        const run = api(t).runVerification(verifyInput(s, s.head()));
        t.expect(run.exit).toBe(0);
        t.expect(run.result.actual_tree).toBe(s.expectedTree);
      });
    },
  );

  redWithPreparationPair(
    "CANDIDATE-U-RTREEHASH-012: a tracked excluded area changed only in head is outside_codemod_scope",
    (t) => {
      withScenario((s) => {
        for (const path of ["docs/archive/old.md", ".ut-tdd/audit/log.jsonl"]) {
          const run = api(t).runVerification(
            verifyInput(
              s,
              s.head((f) => {
                f[path] = { content: `${String((f[path] as { content: string }).content)}x` };
              }),
            ),
          );
          t.expect(run.exit, path).toBe(1);
          t.expect(run.classification).toBe("tree_mismatch");
          t.expect(pathsOf(run).map((e) => `${e.path}:${e.classification}`)).toEqual([
            `${path}:outside_codemod_scope`,
          ]);
        }
      });
    },
  );

  redWithPreparationPair(
    "CANDIDATE-U-RTREEHASH-013: a tracked derived file regenerated only in head is a mismatch",
    (t) => {
      const files: Files = { ...baseFiles(), "docs/derived/index.md": { content: "derived v1\n" } };
      withScenario(
        (s) => {
          const run = api(t).runVerification(
            verifyInput(
              s,
              s.head((f) => {
                f["docs/derived/index.md"] = { content: "derived v2 (regenerated)\n" };
              }),
            ),
          );
          t.expect(run.exit).toBe(1);
          t.expect(run.classification).toBe("tree_mismatch");
          t.expect(pathsOf(run).map((e) => e.path)).toEqual(["docs/derived/index.md"]);
        },
        { files },
      );
    },
  );

  redWithPreparationPair(
    "CANDIDATE-U-RTREEHASH-014: move table and resolution table are not part of either tree",
    (t) => {
      withScenario((s) => {
        const withTable = api(t).runVerification(
          verifyInput(
            s,
            s.head((f) => {
              f[MOVE_TABLE_PATH] = { content: "{}\n" };
            }),
          ),
        );
        t.expect(withTable.exit).toBe(1);
        t.expect(pathsOf(withTable)).toEqual([
          expect.objectContaining({
            path: MOVE_TABLE_PATH,
            classification: "outside_codemod_scope",
          }),
        ]);
        const withResolution = api(t).runVerification(
          verifyInput(
            s,
            s.head((f) => {
              f[RESOLUTION_PATH] = { content: "{}\n" };
            }),
          ),
        );
        t.expect(withResolution.exit).toBe(1);
        t.expect(pathsOf(withResolution)).toEqual([
          expect.objectContaining({
            path: RESOLUTION_PATH,
            classification: "outside_codemod_scope",
          }),
        ]);
        t.expect(api(t).runVerification(verifyInput(s, s.head())).exit).toBe(0);
      });
    },
  );

  redWithPreparationPair(
    "CANDIDATE-U-RTREEHASH-015: repo index and working tree are neither read nor written",
    (t) => {
      withScenario((s) => {
        // repo の index を `git add` 済みの不整合な状態にしておく。
        s.repo.git(["read-tree", s.base]);
        s.repo.git([
          "update-index",
          "--add",
          "--cacheinfo",
          `100644,${s.repo.blob("junk\n")},junk/staged.txt`,
        ]);
        writeUntracked(s.repo.dir, "work.txt", "dirty\n");
        const indexPath = join(s.repo.dir, ".git", "index");
        const before = readFileSync(indexPath);
        const workBefore = readdirSync(s.repo.dir).sort();
        const run = api(t).runVerification(verifyInput(s, s.head()));
        t.expect(run.exit).toBe(0);
        t.expect(readFileSync(indexPath).equals(before)).toBe(true);
        t.expect(readdirSync(s.repo.dir).sort()).toEqual(workBefore);
        t.expect(str(run.tempIndexPath ?? "").startsWith(join(s.repo.dir, ".git"))).toBe(false);
        t.expect(readdirSync(join(s.repo.dir, ".git")).filter((n) => /^index\./.test(n))).toEqual(
          [],
        );
      });
    },
  );

  redWithPreparationPair(
    "CANDIDATE-U-RTREEHASH-016: core.autocrlf never changes the expected tree or CRLF blobs",
    (t) => {
      withScenario((s) => {
        const baseBlob = s.repo.ls(s.base)["dev/scripts/run.ps1"]?.sha;
        const shas = new Set<string>();
        for (const autocrlf of ["true", "false", "input"]) {
          s.repo.git(["config", "core.autocrlf", autocrlf]);
          const run = api(t).runVerification(verifyInput(s, s.head()));
          t.expect(run.exit, autocrlf).toBe(0);
          shas.add(run.result?.expected_tree);
          t.expect(lsOf(s.repo, run.result?.expected_tree)["dev/scripts/run.ps1"]?.sha).toBe(
            baseBlob,
          );
        }
        t.expect([...shas]).toEqual([s.expectedTree]);
      });
    },
  );

  redWithPreparationPair(
    "CANDIDATE-U-RTREEHASH-017: a git-add based expected tree is distinguishable (mutation detection)",
    (t) => {
      withScenario((s) => {
        // fixture の判別力: working tree から `git add` で作る経路は CRLF の *.ps1 の bytes を変える。
        const work = mkdtempSync(join(tmpdir(), "rtreehash-naive-"));
        const idx = join(work, "..", `${work.split(/[\\/]/).pop()}.index`);
        try {
          for (const [path, spec] of Object.entries(s.expectedFiles)) {
            if (spec.mode && spec.mode !== "100644") continue;
            mkdirSync(dirname(join(work, path)), { recursive: true });
            writeFileSync(join(work, path), spec.content);
          }
          const env = { ...process.env, GIT_INDEX_FILE: idx, GIT_CONFIG_NOSYSTEM: "1" };
          const gitArgs = [`--git-dir=${join(s.repo.dir, ".git")}`, `--work-tree=${work}`];
          spawnSync("git", [...gitArgs, "add", "-A"], { env });
          const naive = String(spawnSync("git", [...gitArgs, "write-tree"], { env }).stdout).trim();
          expect(naive, "fixture must discriminate the git add path").not.toBe(s.expectedTree);
          const run = api(t).runVerification(verifyInput(s, s.head()));
          t.expect(run.result.expected_tree).toBe(s.expectedTree);
          t.expect(run.result.expected_tree).not.toBe(naive);
        } finally {
          rmSync(work, { recursive: true, force: true });
          rmSync(idx, { force: true });
        }
      });
    },
  );

  redWithPreparationPair(
    "CANDIDATE-U-RTREEHASH-018: modes (100755 / symlink / gitlink) carry over and ignore core.fileMode",
    (t) => {
      const files: Files = {
        ...baseFiles(),
        "src/run.sh": { mode: "100755", content: "#!/bin/sh\n" },
        link: { mode: "120000", content: "README.md" },
        "vendor/sub": { mode: "160000", content: "" },
      };
      withScenario(
        (s) => {
          const shas = new Set<string>();
          for (const fileMode of ["true", "false"]) {
            s.repo.git(["config", "core.fileMode", fileMode]);
            const run = api(t).runVerification(verifyInput(s, s.head()));
            t.expect(run.exit).toBe(0);
            shas.add(run.result?.expected_tree);
            const listed = lsOf(s.repo, run.result?.expected_tree);
            t.expect(listed["lib/run.sh"]?.mode).toBe("100755");
            t.expect(listed.link?.mode).toBe("120000");
            t.expect(listed["vendor/sub"]?.mode).toBe("160000");
          }
          t.expect([...shas]).toEqual([s.expectedTree]);
        },
        { files },
      );
    },
  );

  greenOracle(
    "CANDIDATE-U-RTREEHASH-019: case-colliding paths stop the whole-tree check before comparison",
    (t) => {
      const files: Files = { ...baseFiles(), "lib/Foo.ts": { content: "export {};\n" } };
      withScenario(
        (s) => {
          // 規則 4 を迂回した注入: 移動先が case 違いで既存 path と衝突する (base は `lib/Foo.ts`、移動先は `lib/foo.ts`)。
          const moves = [{ from: "src/b.ts", to: "lib/foo.ts", kind: "file" as const }];
          const input = verifyInput(s, s.head(), {
            moveTable: { ...s.moveTable, doc: { ...s.moveTable.doc, moves } },
            codemod: { rewrites: {} },
          });
          const run = api(t).runVerification(input);
          t.expect(run.exit).not.toBe(0);
          t.expect(run.exit).not.toBe(1);
          t.expect(run.result?.expected_tree).toBeUndefined();
          t.expect(run.result?.match).toBeUndefined();
        },
        { files, moves: [{ from: "src/b.ts", to: "lib/foo.ts", kind: "file" }], rewrites: {} },
      );
    },
  );
});
