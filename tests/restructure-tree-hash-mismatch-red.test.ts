import { spawnSync } from "node:child_process";
import { describe, expect } from "vitest";
import { redWithPreparationPair } from "./support/red-pair.ts";
import {
  api,
  baseFiles,
  type Files,
  type MismatchEntry,
  type Scenario,
  scenario,
  str,
  type TreeHashOutcome,
  verifyInput,
} from "./support/restructure-tree-hash-fixture.ts";

// Issue #2238 L7 §5 不一致の見せ方 (CANDIDATE-U-RTREEHASH-030〜039、046〜049)。実装は未実装の Red。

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

function text(files: Files, path: string): string {
  return String((files[path] as { content: string }).content);
}

function run(t: Parameters<typeof api>[0], s: Scenario, mutate: (f: Files) => void, extra = {}) {
  return api(t).runVerification(verifyInput(s, s.head(mutate), extra));
}

function entries(r: TreeHashOutcome): MismatchEntry[] {
  return r.result?.mismatch?.entries ?? [];
}

function pick(r: TreeHashOutcome, path: string): MismatchEntry | undefined {
  return entries(r).find((e) => e.path === path);
}

describe("restructure tree hash: mismatch reporting (Red)", () => {
  redWithPreparationPair(
    "CANDIDATE-U-RTREEHASH-030: a hand-written added file is one outside_codemod_scope entry",
    (t) => {
      withScenario((s) => {
        const r = run(t, s, (f) => {
          f["hand/added.txt"] = { content: "added by hand\n" };
        });
        t.expect(r.exit).toBe(1);
        t.expect(r.classification).toBe("tree_mismatch");
        t.expect(entries(r)).toHaveLength(1);
        t.expect(pick(r, "hand/added.txt")?.classification).toBe("outside_codemod_scope");
        t.expect(pick(r, "hand/added.txt")?.expected ?? null).toBeNull();
      });
    },
  );

  redWithPreparationPair(
    "CANDIDATE-U-RTREEHASH-031: hand-written deletion and change are both outside_codemod_scope",
    (t) => {
      withScenario((s) => {
        const r = run(t, s, (f) => {
          delete f["docs/y.md"];
          f["README.md"] = { content: "# changed\n" };
        });
        t.expect(pick(r, "docs/y.md")?.classification).toBe("outside_codemod_scope");
        t.expect(pick(r, "README.md")?.classification).toBe("outside_codemod_scope");
        t.expect(entries(r)).toHaveLength(2);
      });
    },
  );

  redWithPreparationPair(
    "CANDIDATE-U-RTREEHASH-032: a rewritten file edited by one line is rewrite_content_mismatch with a diff",
    (t) => {
      withScenario((s) => {
        const r = run(t, s, (f) => {
          f["lib/a.ts"] = { content: `${text(f, "lib/a.ts")}// edited\n` };
        });
        const e = pick(r, "lib/a.ts");
        t.expect(e?.classification).toBe("rewrite_content_mismatch");
        t.expect(str(e?.diff)).toMatch(/^@@/m);
        t.expect(e?.eol_only).toBeFalsy();
      });
    },
  );

  redWithPreparationPair(
    "CANDIDATE-U-RTREEHASH-033: a CRLF-only difference carries eol_only",
    (t) => {
      withScenario((s) => {
        const r = run(t, s, (f) => {
          f["lib/a.ts"] = { content: text(f, "lib/a.ts").replace(/\n/g, "\r\n") };
        });
        const e = pick(r, "lib/a.ts");
        t.expect(e?.classification).toBe("rewrite_content_mismatch");
        t.expect(e?.eol_only).toBe(true);
      });
    },
  );

  redWithPreparationPair(
    "CANDIDATE-U-RTREEHASH-034: a destination placed at another path is a move_mismatch pair",
    (t) => {
      withScenario((s) => {
        const r = run(t, s, (f) => {
          f["elsewhere/b.ts"] = f["lib/b.ts"] as Files[string];
          delete f["lib/b.ts"];
        });
        t.expect(pick(r, "lib/b.ts")).toMatchObject({
          classification: "move_mismatch",
          role: "missing_destination",
        });
        t.expect(pick(r, "elsewhere/b.ts")).toMatchObject({
          classification: "move_mismatch",
          role: "unexpected_destination",
        });
        t.expect(r.result?.mismatch?.counts?.move_mismatch).toBe(2);
        t.expect(r.result?.mismatch?.counts?.outside_codemod_scope ?? 0).toBe(0);
      });
    },
  );

  redWithPreparationPair(
    "CANDIDATE-U-RTREEHASH-035: losing the executable bit is mode_only with the same blob",
    (t) => {
      withScenario((s) => {
        const r = run(t, s, (f) => {
          f["bin/tool.sh"] = { mode: "100644", content: text(f, "bin/tool.sh") };
        });
        const e = pick(r, "bin/tool.sh");
        t.expect(e?.classification).toBe("mode_only");
        t.expect(e?.expected?.blob).toBe(e?.actual?.blob);
        t.expect(entries(r)).toHaveLength(1);
      });
    },
  );

  redWithPreparationPair(
    "CANDIDATE-U-RTREEHASH-036: a file turned into a symlink is type_change",
    (t) => {
      withScenario((s) => {
        const r = run(t, s, (f) => {
          f["README.md"] = { mode: "120000", content: "docs/y.md" };
        });
        t.expect(pick(r, "README.md")?.classification).toBe("type_change");
        t.expect(entries(r)).toHaveLength(1);
      });
    },
  );

  redWithPreparationPair(
    "CANDIDATE-U-RTREEHASH-037: 70 differences are all recorded in byte order; stderr shows the first 50 and the count",
    (t) => {
      withScenario((s) => {
        const names = Array.from(
          { length: 70 },
          (_, i) => `hand/f${String(i).padStart(2, "0")}.txt`,
        );
        const r = run(t, s, (f) => {
          for (const n of [...names].reverse()) f[n] = { content: `${n}\n` };
        });
        const list: MismatchEntry[] = entries(r);
        t.expect(list).toHaveLength(70);
        t.expect(list.map((e) => e.path)).toEqual(names);
        const counts: Record<string, number> = r.result?.mismatch?.counts ?? {};
        t.expect(Object.values(counts).reduce((a, b) => a + b, 0)).toBe(70);
        t.expect(str(r.stderr)).toContain("hand/f49.txt");
        t.expect(str(r.stderr)).not.toContain("hand/f50.txt");
        t.expect(str(r.stderr)).toContain("70");
      });
    },
  );

  redWithPreparationPair(
    "CANDIDATE-U-RTREEHASH-038: cause candidates are reported per class, not collapsed to one",
    (t) => {
      withScenario((s) => {
        const hand = run(t, s, (f) => {
          f["hand/added.txt"] = { content: "x\n" };
        });
        const rewrite = run(t, s, (f) => {
          f["lib/a.ts"] = { content: "other\n" };
        });
        const moved = run(t, s, (f) => {
          f["elsewhere/b.ts"] = f["lib/b.ts"] as Files[string];
          delete f["lib/b.ts"];
        });
        t.expect(hand.report?.causeCandidates).toEqual(["handwritten_change"]);
        t.expect(rewrite.report?.causeCandidates).toEqual(["codemod_or_resolution_table"]);
        t.expect(moved.report?.causeCandidates).toEqual(["move_table"]);
        for (const r of [hand, rewrite, moved])
          t.expect(r.report?.counts).toEqual(r.result?.mismatch?.counts);
      });
    },
  );

  redWithPreparationPair(
    "CANDIDATE-U-RTREEHASH-039: no allow-list route (option, config, resolution table, env) can turn a mismatch into a match",
    (t) => {
      withScenario((s) => {
        const path = "hand/added.txt";
        const head = s.head((f) => {
          f[path] = { content: "x\n" };
        });
        const routes: Array<Record<string, unknown>> = [
          { allowlist: [path] },
          { config: { allow: [path] } },
          { codemod: { rewrites: s.rewrites, allowDiff: [path] } },
          { env: { UT_TDD_TREE_HASH_ALLOW: path } },
        ];
        for (const route of routes) {
          const r = api(t).runVerification(verifyInput(s, head, route));
          t.expect(r.exit).toBe(1);
          t.expect(r.classification).toBe("tree_mismatch");
        }
      });
    },
  );

  redWithPreparationPair(
    "CANDIDATE-U-RTREEHASH-046: content change of a moved-only file is moved_content_mismatch",
    (t) => {
      withScenario((s) => {
        const r = run(t, s, (f) => {
          f["lib/b.ts"] = { content: `${text(f, "lib/b.ts")}// edit\n` };
        });
        t.expect(entries(r)).toHaveLength(1);
        const e = pick(r, "lib/b.ts");
        t.expect(e?.classification).toBe("moved_content_mismatch");
        t.expect(str(e?.diff)).toMatch(/^@@/m);
        t.expect(e?.eol_only).toBeFalsy();
        t.expect(r.result?.mismatch?.counts?.outside_codemod_scope ?? 0).toBe(0);
        t.expect(r.result?.mismatch?.counts?.move_mismatch ?? 0).toBe(0);
      });
    },
  );

  redWithPreparationPair(
    "CANDIDATE-U-RTREEHASH-047: classification is total, exactly one class per diff-tree entry",
    (t) => {
      withScenario(
        (s) => {
          const head = s.head((f) => {
            f["README.md"] = { mode: "120000", content: "docs/y.md" }; // 1 type_change
            f["bin/tool.sh"] = { mode: "100644", content: text(f, "bin/tool.sh") }; // 2 mode_only
            f["lib/a.ts"] = { content: "rewritten differently\n" }; // 3a
            f["lib/c.ts"] = { content: "moved but edited\n" }; // 3b
            f["docs/y.md"] = { content: "edited elsewhere\n" }; // 3c
            f["dev/scripts/run.ps1"] = { mode: "100755", content: "changed\r\n" }; // 3c + mode_also_differs
            delete f["docs/guide/x.md"]; // 4a (unpaired)
            f["elsewhere/b.ts"] = f["lib/b.ts"] as Files[string]; // 4c
            delete f["lib/b.ts"]; // 4a (paired)
            f["src/a.ts"] = { content: 'import "./b.ts";\n' }; // 4b (source remains)
            f["hand/added.txt"] = { content: "added\n" }; // 4d
            delete f["docs/archive/old.md"]; // 4e
          });
          const r = api(t).runVerification(verifyInput(s, head));
          const list: MismatchEntry[] = entries(r);
          const headTree = s.repo.git(["rev-parse", `${head}^{tree}`]);
          const raw = spawnSync(
            "git",
            ["diff-tree", "-r", "--no-renames", "--name-only", s.expectedTree, headTree],
            {
              cwd: s.repo.dir,
            },
          );
          const total = String(raw.stdout).split("\n").filter(Boolean).length;
          expect(total).toBeGreaterThan(8);
          t.expect(list).toHaveLength(total);
          t.expect(new Set(list.map((e) => e.path)).size).toBe(total);
          t.expect(
            list.every(
              (e) => typeof e.classification === "string" && e.classification !== "unclassified",
            ),
          ).toBe(true);
          const counts: Record<string, number> = r.result?.mismatch?.counts ?? {};
          t.expect(Object.values(counts).reduce((a, b) => a + b, 0)).toBe(total);
          t.expect(pick(r, "dev/scripts/run.ps1")?.mode_also_differs).toBe(true);
          t.expect(pick(r, "src/a.ts")).toMatchObject({
            classification: "move_mismatch",
            role: "source_remains",
          });
          t.expect(pick(r, "docs/guide/x.md")).toMatchObject({
            classification: "move_mismatch",
            role: "missing_destination",
          });
          const again = api(t).runVerification(verifyInput(s, head));
          t.expect(entries(again)).toEqual(list);
        },
        { files: { ...baseFiles(), "src/c.ts": { content: "export const c = 1;" } } },
      );
    },
  );

  redWithPreparationPair(
    "CANDIDATE-U-RTREEHASH-048: a destination moved elsewhere AND edited is missing_destination + outside_codemod_scope",
    (t) => {
      withScenario((s) => {
        const r = run(t, s, (f) => {
          delete f["lib/b.ts"];
          f["elsewhere/b.ts"] = { content: "edited and relocated\n" };
        });
        t.expect(pick(r, "lib/b.ts")).toMatchObject({
          classification: "move_mismatch",
          role: "missing_destination",
        });
        t.expect(pick(r, "elsewhere/b.ts")?.classification).toBe("outside_codemod_scope");
        t.expect(entries(r)).toHaveLength(2);
      });
    },
  );

  redWithPreparationPair(
    "CANDIDATE-U-RTREEHASH-049: a remaining move source is move_mismatch source_remains",
    (t) => {
      withScenario((s) => {
        const r = run(t, s, (f) => {
          f["src/b.ts"] = { content: "export const b = 1;\n" };
        });
        t.expect(entries(r)).toHaveLength(1);
        t.expect(pick(r, "src/b.ts")).toMatchObject({
          classification: "move_mismatch",
          role: "source_remains",
        });
      });
    },
  );
});
