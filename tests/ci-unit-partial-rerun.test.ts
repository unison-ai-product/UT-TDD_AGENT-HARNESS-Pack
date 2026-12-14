/**
 * #2524: 失敗したジョブだけの再実行 (partial rerun) で、同じ run の前の attempt の報告を受け入れる。
 * 契約: docs/design/harness/L6-function-design/ci-unit-selection.md §13「失敗したジョブだけの再実行と attempt の解決」。
 * test-design: docs/test-design/harness/L7-ci-unit-selection-test-design.md の
 * `CANDIDATE-U-CISPLIT-032` (resolveUnitAttempts)、`CANDIDATE-U-CISPLIT-033` (完了印の workflow の構造と配線)、
 * `CANDIDATE-U-CISPLIT-020` の改訂 (source_attempts が証明した旧 attempt の結果を通す)。
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type AttemptResolution,
  resolveUnitAttempts,
  type UnitArtifact,
} from "../src/github/ci-unit-attempts.ts";
import { admitUnitRun, UNITS, type Unit } from "../src/github/ci-unit-selection.ts";
import { cloneWorkflow, type Workflow } from "./support/ci-job-split-fixture.ts";
import {
  current,
  doneArtifact,
  FRAMES,
  mutantsOf,
  OTHER_SHA,
  partialRerun,
  RUN_ID,
  replaced,
  reportArtifact,
  reportBytes,
  SHA,
  succeeded,
  without,
} from "./support/ci-unit-attempts-fixture.ts";
import { expectFor, makeRun } from "./support/ci-unit-selection-reference.ts";

type Resolve = (
  arts: readonly UnitArtifact[],
  cur: ReturnType<typeof current>,
) => AttemptResolution;
const deny = (out: AttemptResolution, reason: string, label: string) => {
  expect(out.ok, label).toBe(false);
  if (!out.ok) expect(out.reason, label).toBe(reason);
};

// ---- 032: resolveUnitAttempts ----
function check032(resolve: Resolve): void {
  // 通る: 枠ごとに attempt 1・1・3・1、読む報告は s のものだけ、source_attempts は Linux 1・Windows 3
  for (const arts of [partialRerun(), [...partialRerun()].reverse()]) {
    const out = resolve(arts, current());
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(Object.fromEntries(out.frames.map((f) => [f.frame, f.attempt]))).toEqual({
      ...Object.fromEntries(FRAMES.map((f) => [f.key, 1])),
      "harness-check-windows-1": 3,
    });
    expect(out.reports.map((r) => (r.report as { marker: string }).marker).sort()).toEqual([
      "harness-check-linux@1",
      "harness-check-windows-0@1",
      "harness-check-windows-1@3",
      "harness-check-windows-2@1",
    ]);
    expect(out.source_attempts).toEqual(
      UNITS.map((unit) => ({ unit, attempt: unit === "harness-check-windows" ? 3 : 1 })),
    );
  }
  const base = partialRerun();
  const linuxDone = "unit-done-harness-check-linux-attempt-1";
  // (a)(b) 別 run・別 HEAD の完了印
  deny(
    resolve(replaced(base, doneArtifact("harness-check-linux", 1, { run_id: 99 })), current()),
    "unit_head_mismatch",
    "(a)",
  );
  deny(
    resolve(
      replaced(base, doneArtifact("harness-check-linux", 1, { head_sha: OTHER_SHA })),
      current(),
    ),
    "unit_head_mismatch",
    "(b)",
  );
  // (c) 名前の attempt: 現 attempt より大きい・0・先頭 0・数でない
  for (const attempt of ["4", "0", "01", "x", ""])
    deny(
      resolve(
        [
          ...base,
          reportArtifact("harness-check-linux", attempt, reportBytes("harness-check-linux", 1)),
        ],
        current(),
      ),
      "attempt_source_unproven",
      `(c) ${attempt}`,
    );
  deny(
    resolve([...base, doneArtifact("harness-check-static", 4)], current()),
    "attempt_source_unproven",
    "(c) done 4",
  );
  // (d) 中身の run_attempt・unit・job_index・lane
  for (const patch of [
    { run_attempt: 2 },
    { unit: "harness-check-static" },
    { job_index: 0 },
    { lane: "doc" },
  ])
    deny(
      resolve(replaced(base, doneArtifact("harness-check-linux", 1, patch)), current()),
      "attempt_source_unproven",
      `(d) ${JSON.stringify(patch)}`,
    );
  // (e) 完了印の無い枠 (報告だけ)
  deny(resolve(without(base, linuxDone), current()), "attempt_source_unproven", "(e)");
  // (f) 新しい失敗を古い成功で隠さない: shard 1 は attempt 1 で成功、attempt 2 で走って完了印なし
  const hidden = [
    ...FRAMES.flatMap((f) => succeeded(f.key, 1)),
    reportArtifact("harness-check-windows-1", 2),
  ];
  deny(resolve(hidden, current()), "attempt_source_unproven", "(f)");
  // (g) 報告の digest の不一致・digest が null なのに報告がある・digest があるのに報告が無い
  deny(
    resolve(
      replaced(base, reportArtifact("harness-check-linux", 1, reportBytes("x", 1))),
      current(),
    ),
    "attempt_source_unproven",
    "(g) digest",
  );
  deny(
    resolve([...base, reportArtifact("node-generation-linux", 1)], current()),
    "attempt_source_unproven",
    "(g) null digest",
  );
  deny(
    resolve(without(base, "unit-report-harness-check-linux-attempt-1"), current()),
    "attempt_source_unproven",
    "(g) no report",
  );
  // (h) 固定の枠の集合に無い枠の名前
  for (const name of [
    "unit-done-harness-check-windows-3-attempt-1",
    "unit-report-harness-check-foo-attempt-1",
    "unit-done-harness-check-windows-attempt-1",
  ])
    deny(
      resolve([...base, { name, content: Buffer.from("{}") }], current()),
      "attempt_source_unproven",
      `(h) ${name}`,
    );
  // 順序: attempt-9 と attempt-10 (辞書順と数の順の逆転)。列挙順に依らず attempt-10 を選ぶ
  const tenth = [
    ...FRAMES.filter((f) => f.key !== "harness-check-windows-1").flatMap((f) =>
      succeeded(f.key, 1),
    ),
    ...succeeded("harness-check-windows-1", 9),
    ...succeeded("harness-check-windows-1", 10),
  ];
  for (const arts of [tenth, [...tenth].reverse()]) {
    const out = resolve(arts, current(10));
    expect(out.ok, "attempt-10").toBe(true);
    if (out.ok)
      expect(out.frames.find((f) => f.frame === "harness-check-windows-1")?.attempt).toBe(10);
  }
  // 2 枠に別々の拒否理由: 両方の枠が affected に出る (1 枠で止めない)
  const two = resolve(
    replaced(
      without(base, "unit-done-harness-check-windows-2-attempt-1"),
      doneArtifact("harness-check-linux", 1, { run_id: 99 }),
    ),
    current(),
  );
  expect(two.ok).toBe(false);
  if (!two.ok)
    expect(two.affected).toEqual(
      expect.arrayContaining(["harness-check-linux", "harness-check-windows-2"]),
    );
}

const sourceOf = (attempts: Partial<Record<Unit, number>>) =>
  UNITS.map((unit) => ({ unit, attempt: attempts[unit] ?? 1 }));
const runAt = (attempts: Partial<Record<Unit, number>>) => {
  const run = makeRun({ run_attempt: 3 });
  return {
    ...run,
    results: run.results.map((r) => ({ ...r, run_attempt: attempts[r.unit] ?? 1 })),
  };
};
const expectAt = (source: unknown) =>
  ({ ...expectFor(), run_attempt: 3, source_attempts: source }) as Parameters<
    typeof admitUnitRun
  >[1];

describe("#2524 Green: 失敗したジョブだけの再実行と attempt の解決", () => {
  it("CANDIDATE-U-CISPLIT-032 resolveUnitAttempts は証明できた最新の成功 attempt だけを受け入れ、他は deny する", () => {
    expect(() => check032(resolveUnitAttempts)).not.toThrow();
    // 解決の結果を admitUnitRun に渡すと通る
    const out = resolveUnitAttempts(partialRerun(), current());
    if (!out.ok) throw new Error("precondition: partial rerun resolves");
    expect(
      admitUnitRun(runAt({ "harness-check-windows": 3 }), expectAt(out.source_attempts)),
    ).toEqual({ ok: true });
  });

  it("CANDIDATE-U-CISPLIT-032 変異: L7 が挙げた実装はいずれも赤になる", () => {
    for (const [name, mutant] of Object.entries(mutantsOf(resolveUnitAttempts)))
      expect(() => check032(mutant), name).toThrow();
  });

  it("CANDIDATE-U-CISPLIT-032 (i) source_attempts が単位を欠く・重複する・範囲外の attempt を持つと attempt_source_unproven", () => {
    const run = runAt({ "harness-check-windows": 3 });
    const good = sourceOf({ "harness-check-windows": 3 });
    const bad: Record<string, unknown> = {
      missing: good.slice(1),
      duplicate: [...good, good[0]],
      duplicateReplacing: [...good.slice(1), good[1]],
      zero: sourceOf({ "harness-check-windows": 3, "harness-check-linux": 0 }),
      overCurrent: sourceOf({ "harness-check-windows": 4 }),
      fraction: sourceOf({ "harness-check-windows": 2.5 }),
      string: good.map((s) => ({ ...s, attempt: String(s.attempt) })),
      notArray: {},
    };
    for (const [name, source] of Object.entries(bad))
      expect(admitUnitRun(run, expectAt(source)), name).toMatchObject({
        ok: false,
        reason: "attempt_source_unproven",
      });
  });

  it("CANDIDATE-U-CISPLIT-020 (#2524 改訂) source_attempts が証明した旧 attempt の結果は通り、証明と違う attempt は unit_head_mismatch", () => {
    expect(
      admitUnitRun(
        runAt({ "harness-check-windows": 3 }),
        expectAt(sourceOf({ "harness-check-windows": 3 })),
      ),
    ).toEqual({ ok: true });
    // A を attempt 2 と証明しているのに、A の結果が attempt 1
    expect(admitUnitRun(runAt({}), expectAt(sourceOf({ "harness-check-linux": 2 })))).toMatchObject(
      {
        ok: false,
        reason: "unit_head_mismatch",
        affected: ["harness-check-linux"],
      },
    );
    // source_attempts が null なら、全単位がそろって旧 attempt の入力は従来どおり deny
    expect(admitUnitRun(runAt({}), expectAt(null))).toMatchObject({
      ok: false,
      reason: "unit_head_mismatch",
    });
    // 別 HEAD・別 run は source_attempts があっても deny
    const other = runAt({ "harness-check-windows": 3 });
    const source = expectAt(sourceOf({ "harness-check-windows": 3 }));
    for (const patch of [{ head_sha: OTHER_SHA }, { run_id: 99 }])
      expect(
        admitUnitRun(
          { ...other, results: other.results.map((r, i) => (i === 0 ? { ...r, ...patch } : r)) },
          source,
        ),
      ).toMatchObject({ ok: false, reason: "unit_head_mismatch" });
  });
});

// ---- 033: 完了印の workflow の構造と配線 ----
const ex = (body: string) => ["$", "{{ ", body, " }}"].join("");
type Step = {
  name?: string;
  if?: unknown;
  uses?: string;
  with?: Record<string, unknown>;
  run?: string;
  env?: Record<string, unknown>;
};
const stepsOf = (wf: Workflow, job: string) => (wf.jobs[job]?.steps ?? []) as Step[];

function doneMarkerViolations(wf: Workflow): string[] {
  const out: string[] = [];
  for (const unit of UNITS) {
    const last = stepsOf(wf, unit).at(-1);
    const suffix = unit === "harness-check-windows" ? `-${ex("strategy.job-index")}` : "";
    if (
      last?.uses !== "actions/upload-artifact@v4" ||
      last.with?.name !== `unit-done-${unit}${suffix}-attempt-${ex("github.run_attempt")}` ||
      last.if !== undefined ||
      last.with?.["if-no-files-found"] !== "error"
    )
      out.push(`done_marker:${unit}`);
  }
  const agg = stepsOf(wf, "harness-check");
  const admitAt = agg.findIndex((s) => s.name === "admit unit results (exact head, run, attempt)");
  const dir = agg[admitAt]?.env?.UNIT_REPORT_DIR;
  for (const pattern of ["unit-done-*-attempt-*", "unit-report-*-attempt-*"]) {
    const at = agg.findIndex(
      (s) => s.uses?.startsWith("actions/download-artifact@") && s.with?.pattern === pattern,
    );
    const step = agg[at];
    // 現 run だけを対象にする (run-id・github-token を渡さない)。admit の置き場と同じ path
    if (
      at < 0 ||
      at > admitAt ||
      step?.with?.path !== dir ||
      "run-id" in (step?.with ?? {}) ||
      "github-token" in (step?.with ?? {})
    )
      out.push(`aggregate_download:${pattern}`);
  }
  const perms = [
    (wf as { permissions?: unknown }).permissions,
    ...Object.values(wf.jobs).map((j) => (j as { permissions?: unknown }).permissions),
  ];
  if (
    JSON.stringify((wf as { permissions?: unknown }).permissions) !==
    JSON.stringify({ contents: "read" })
  )
    out.push("workflow_permissions");
  if (perms.some((p) => p && typeof p === "object" && "actions" in p))
    out.push("actions_permission");
  return out;
}

function mutate(edit: (wf: Workflow) => void): Workflow {
  const wf = cloneWorkflow();
  edit(wf);
  return wf;
}
const lastOf = (wf: Workflow, job: string) => stepsOf(wf, job).at(-1) as Step;

describe("#2524 Green: 完了印の workflow の構造と配線", () => {
  it("CANDIDATE-U-CISPLIT-033 6 単位の各ジョブの最後の step が完了印の upload で、集約が現 run から download する", () => {
    expect(doneMarkerViolations(cloneWorkflow())).toEqual([]);
    const mutants: Record<string, Workflow> = {
      alwaysIf: mutate((wf) => {
        lastOf(wf, "harness-check-linux").if = ex("always()");
      }),
      notLast: mutate((wf) => {
        const steps = stepsOf(wf, "harness-check-static");
        steps.unshift(steps.pop() as Step);
      }),
      removedUnit: mutate((wf) => {
        stepsOf(wf, "node-generation-linux").pop();
      }),
      shardIndexDropped: mutate((wf) => {
        const w = lastOf(wf, "harness-check-windows").with as Record<string, unknown>;
        w.name = String(w.name).replace(`-${ex("strategy.job-index")}`, "");
      }),
      noAttempt: mutate((wf) => {
        const w = lastOf(wf, "harness-check-pr-discipline").with as Record<string, unknown>;
        w.name = String(w.name).replace(`-attempt-${ex("github.run_attempt")}`, "");
      }),
      ignoreMissing: mutate((wf) => {
        (lastOf(wf, "node-generation-windows").with as Record<string, unknown>)[
          "if-no-files-found"
        ] = "ignore";
      }),
      noDoneDownload: mutate((wf) => {
        const agg = stepsOf(wf, "harness-check");
        agg.splice(
          agg.findIndex((s) => s.with?.pattern === "unit-done-*-attempt-*"),
          1,
        );
      }),
      otherRunDownload: mutate((wf) => {
        const agg = stepsOf(wf, "harness-check");
        const s = agg.find((x) => x.with?.pattern === "unit-done-*-attempt-*") as Step;
        s.with = { ...s.with, "run-id": "1" };
      }),
      actionsPermission: mutate((wf) => {
        (wf as { permissions?: unknown }).permissions = { contents: "read", actions: "read" };
      }),
    };
    for (const [name, wf] of Object.entries(mutants))
      expect(doneMarkerViolations(wf).length, name).toBeGreaterThan(0);
  });

  it("CANDIDATE-U-CISPLIT-033 --admit の実際の入口は、download 置き場の完了印から source_attempts を作って受け入れる", () => {
    const root = process.cwd();
    const head = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    const box = mkdtempSync(join(tmpdir(), "ut-ci-unit-partial-rerun-"));
    try {
      const run = (arts: UnitArtifact[]) => {
        const dir = join(box, `reports-${Math.random().toString(36).slice(2)}`);
        for (const a of arts) {
          mkdirSync(join(dir, a.name), { recursive: true });
          const body = Buffer.from(a.content ?? [])
            .toString("utf8")
            .replaceAll(SHA, head);
          // 報告の digest は中身のバイト列から作り直す (HEAD を実 HEAD に置き換えたため)
          writeFileSync(
            join(dir, a.name, a.name.startsWith("unit-done-") ? "unit-done.json" : "report.json"),
            body,
          );
        }
        const event = join(box, "event.json");
        writeFileSync(
          event,
          JSON.stringify({ pull_request: { head: { sha: head }, base: { sha: head } } }),
        );
        const expected = join(box, "expected.json");
        writeFileSync(
          expected,
          JSON.stringify(
            ["harness-check-linux", "harness-check-windows"].map((unit) => ({
              unit,
              env: unit === "harness-check-linux" ? "linux" : "windows",
              lane: "full",
              files: FRAMES.filter((f) => f.unit === unit).map((f) => ({
                path: `tests/${f.key}.test.ts`,
                cases: 1,
              })),
            })),
          ),
        );
        return spawnSync(
          process.execPath,
          ["scripts/ci-unit-selection.mjs", "--admit", "--expected", expected],
          {
            cwd: root,
            encoding: "utf8",
            env: {
              ...process.env,
              GITHUB_EVENT_NAME: "pull_request",
              GITHUB_EVENT_PATH: event,
              GITHUB_RUN_ID: String(RUN_ID),
              GITHUB_RUN_ATTEMPT: "3",
              GITHUB_STEP_SUMMARY: "",
              NEEDS_JSON: JSON.stringify(
                Object.fromEntries(UNITS.map((u) => [u, { result: "success" }])),
              ),
              UNIT_REPORT_DIR: dir,
              CI_LANE: "full",
            },
          },
        );
      };
      // 完了印は HEAD を中身に持つので、置き換えた後の中身で digest が合うよう、報告は HEAD を含まない
      const ok = run(partialRerun());
      expect(ok.status, `${ok.stdout}${ok.stderr}`).toBe(0);
      expect(ok.stdout).toContain("単位の結果の受け入れ: ok");
      const denied = run(without(partialRerun(), "unit-done-harness-check-linux-attempt-1"));
      expect(denied.status).toBe(1);
      expect(denied.stdout).toContain("attempt_source_unproven");
    } finally {
      rmSync(box, { recursive: true, force: true });
    }
  }, 120_000);
});
