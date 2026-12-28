/**
 * issue #2470: CANDIDATE-U-SCNRUN-001〜013 (共通の実証シナリオ ランナー)。
 * 契約: dev/docs/design/harness/L6-function-design/scenario-run.md、
 * dev/docs/test-design/harness/L7-unit/L7-scenario-run-test-design.md。
 * 期待値は literal で持つ。実 repo・実 network・実 provider CLI は使わない。
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitChecked, gitTextTrimmed } from "./support/git.ts";
import { afterAll, describe, expect, it } from "./support/hook-bounds.ts";
import { removeTestTree } from "./support/temp-tree.ts";

const moduleName = "../scripts/scenario-run.mjs";
const mod = await import(moduleName);

const HEAD = "0123456789abcdef0123456789abcdef01234567";
const NOW = "2026-12-22T03:04:05.678Z";
const RUN_ID = "sample-20261222T030405-012345678";

interface Step {
  id: string;
  cmd: string[];
  expectExit: number;
}
interface AcCondition {
  ac: string;
  condition: string;
  observes: string[];
  inapplicable?: { reason: string };
}

const temps: string[] = [];
afterAll(() => {
  for (const dir of temps) removeTestTree(dir);
});

function tempDir(label: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), `scnrun-${label}-`)));
  temps.push(dir);
  return dir;
}

function step(id: string, code = "", expectExit = 0): Step {
  return { id, cmd: [process.execPath, "-e", code], expectExit };
}

function cond(ac: string, condition: string, observes: string[]): AcCondition {
  return { ac, condition, observes };
}

function manifest(steps: Step[], acs: AcCondition[]) {
  return { scenario: "sample", steps, acs };
}

function reasonOf(raw: unknown): string {
  const outcome = mod.loadScenarioManifest(raw);
  expect(outcome.ok).toBe(false);
  return outcome.reason;
}

function ports(overrides: Record<string, unknown> = {}) {
  return {
    repoRoot: tempDir("repo"),
    evidenceRoot: tempDir("evidence"),
    resolveHead: () => HEAD,
    now: () => new Date(NOW),
    ...overrides,
  };
}

function runLoaded(raw: unknown, given = ports()) {
  const loaded = mod.loadScenarioManifest(raw);
  expect(loaded.ok).toBe(true);
  return { result: mod.runScenario(loaded.manifest, given), given };
}

function observationsOf(runDir: string): Array<Record<string, unknown>> {
  return readFileSync(join(runDir, "observations.jsonl"), "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
}

function sheetOf(runDir: string, ac: string) {
  return JSON.parse(readFileSync(join(runDir, "ac", `${ac}.json`), "utf8"));
}

describe("scenario-run manifest (issue #2470)", () => {
  it("CANDIDATE-U-SCNRUN-001: 1 つの step を複数の条件が参照する manifest を受け入れる", () => {
    const raw = manifest(
      [step("s1"), step("s2")],
      [cond("AC-022", "a", ["s1"]), cond("AC-032", "b", ["s1"]), cond("AC-062", "a", ["s2"])],
    );
    const before = structuredClone(raw);
    const outcome = mod.loadScenarioManifest(raw);
    expect(outcome.ok).toBe(true);
    expect(outcome.manifest).toEqual(before);
    expect(raw).toEqual(before);
  });

  it("CANDIDATE-U-SCNRUN-002: step id と (ac, condition) の重複を位置によらず拒否する", () => {
    const acs = [cond("AC-010", "a", ["s1"])];
    expect(reasonOf(manifest([step("s1"), step("s2"), step("s1")], acs))).toBe(
      "scenario_step_duplicate",
    );
    expect(
      reasonOf(
        manifest(
          [step("s1"), step("s2")],
          [cond("AC-010", "a", ["s1"]), cond("AC-022", "a", ["s1"]), cond("AC-010", "a", ["s2"])],
        ),
      ),
    ).toBe("scenario_condition_duplicate");
  });

  it("CANDIDATE-U-SCNRUN-003: 存在しない step の参照を、2 件目以降の observes でも拒否する", () => {
    expect(
      reasonOf(
        manifest([step("s1")], [cond("AC-010", "a", ["s1"]), cond("AC-022", "a", ["s1", "s9"])]),
      ),
    ).toBe("scenario_observes_unknown_step");
  });

  it("CANDIDATE-U-SCNRUN-004: 観測先の無い条件は、理由つきの inapplicable だけを許す", () => {
    const withInapplicable = (inapplicable?: unknown) => ({
      ...manifest([step("s1")], []),
      acs: [
        { ...cond("AC-032", "a", []), ...(inapplicable === undefined ? {} : { inapplicable }) },
      ],
    });
    expect(reasonOf(withInapplicable())).toBe("scenario_condition_unobserved");
    expect(reasonOf(withInapplicable({}))).toBe("scenario_condition_unobserved");
    expect(reasonOf(withInapplicable({ reason: " " }))).toBe("scenario_condition_unobserved");
    expect(mod.loadScenarioManifest(withInapplicable({ reason: "1.0.0 適用外" })).ok).toBe(true);
  });

  it("CANDIDATE-U-SCNRUN-005: 人手の step・空の cmd・未知の鍵を、入力値を含まない理由で拒否する", () => {
    const base = manifest([step("s1")], [cond("AC-010", "a", ["s1"])]);
    const withCmd = (cmd: unknown) => ({ ...base, steps: [{ ...step("s1"), cmd }] });
    expect(reasonOf(withCmd(["node", "手動で確認する"]))).toBe("scenario_human_step");
    expect(reasonOf(withCmd([]))).toBe("scenario_step_empty");
    expect(reasonOf({ ...base, secretKey: 1 })).toBe("scenario_unknown_key");
    expect(reasonOf({ ...base, steps: [{ ...step("s1"), retry: 1 }] })).toBe(
      "scenario_unknown_key",
    );
    expect(reasonOf({ ...base, acs: [{ ...cond("AC-010", "a", ["s1"]), verdict: "PASS" }] })).toBe(
      "scenario_unknown_key",
    );
  });

  it("CANDIDATE-U-SCNRUN-005: 型の合わない値を、L6 §4.1 の語彙の理由で拒否する", () => {
    const base = manifest([step("s1")], [cond("AC-010", "a", ["s1"])]);
    for (const raw of [null, [], "x", { ...base, scenario: 1 }]) {
      expect(reasonOf(raw)).toBe("scenario_unknown_key");
    }
    const badStep = { ...step("s1"), expectExit: "0" };
    for (const steps of [undefined, {}, [null], [badStep], [{ ...step("s1"), cmd: "node" }]]) {
      expect(reasonOf({ ...base, steps })).toBe("scenario_step_empty");
    }
    for (const acs of [undefined, {}, [null], [{ ac: "AC-010", condition: "a" }]]) {
      expect(reasonOf({ ...base, acs })).toBe("scenario_condition_unobserved");
    }
  });
});

describe("scenario-run execution (issue #2470)", () => {
  const single = () => manifest([step("s1")], [cond("AC-010", "a", ["s1"])]);

  it("CANDIDATE-U-SCNRUN-006: run-id は scenario・UTC・短縮 SHA から作り、SHA 不明では何も書かない", () => {
    const { result, given } = runLoaded(single());
    expect(result.exit).toBe(0);
    expect(result.runId).toBe(RUN_ID);
    expect(readdirSync(given.evidenceRoot)).toEqual([RUN_ID]);

    const failing = [
      () => {
        throw new Error("no HEAD");
      },
      () => "",
      () => "main",
    ];
    for (const resolveHead of failing) {
      const denied = runLoaded(single(), ports({ resolveHead }));
      expect(denied.result.exit).toBe(2);
      expect(readdirSync(denied.given.evidenceRoot)).toEqual([]);
    }
  });

  it("CANDIDATE-U-SCNRUN-007: 相対・.ut-tdd・repo 内の証跡 root と既存 run-id を、書かずに拒否する", () => {
    const repoRoot = tempDir("repo");
    const inside = join(repoRoot, "out");
    const state = join(tempDir("state"), ".ut-tdd");
    mkdirSync(inside);
    mkdirSync(state);
    for (const evidenceRoot of ["relative-root", state, repoRoot, inside]) {
      expect(runLoaded(single(), ports({ repoRoot, evidenceRoot })).result.exit).toBe(2);
    }
    expect(existsSync("relative-root")).toBe(false);
    expect(readdirSync(state)).toEqual([]);
    expect(readdirSync(repoRoot)).toEqual(["out"]);
    expect(readdirSync(inside)).toEqual([]);

    const evidenceRoot = tempDir("evidence");
    mkdirSync(join(evidenceRoot, RUN_ID));
    writeFileSync(join(evidenceRoot, RUN_ID, "run.json"), "kept");
    expect(runLoaded(single(), ports({ evidenceRoot })).result.exit).toBe(2);
    expect(readdirSync(join(evidenceRoot, RUN_ID))).toEqual(["run.json"]);
    expect(readFileSync(join(evidenceRoot, RUN_ID, "run.json"), "utf8")).toBe("kept");
  });

  it("CANDIDATE-U-SCNRUN-008: step ごとの生ログと run.json・observations.jsonl を書く", () => {
    const { result } = runLoaded(
      manifest(
        [
          step("ok", "process.stdout.write('out-1')"),
          step("ng", "process.stderr.write('err-2'); process.exitCode = 1"),
        ],
        [cond("AC-010", "a", ["ok", "ng"])],
      ),
    );
    const read = (name: string) => readFileSync(join(result.runDir, "steps", name), "utf8");
    expect(readdirSync(join(result.runDir, "steps")).sort()).toEqual([
      "01-ok.exit",
      "01-ok.stderr",
      "01-ok.stdout",
      "02-ng.exit",
      "02-ng.stderr",
      "02-ng.stdout",
    ]);
    expect([read("01-ok.stdout"), read("01-ok.exit").trim()]).toEqual(["out-1", "0"]);
    expect([read("02-ng.stderr"), read("02-ng.exit").trim()]).toEqual(["err-2", "1"]);
    expect(observationsOf(result.runDir)).toEqual([
      { obs_id: "01-ok", step: "ok", exit: 0, expect_exit: 0, matched: true },
      { obs_id: "02-ng", step: "ng", exit: 1, expect_exit: 0, matched: false },
    ]);
    const run = JSON.parse(readFileSync(join(result.runDir, "run.json"), "utf8"));
    expect(run).toMatchObject({
      run_id: RUN_ID,
      sha: HEAD,
      node: process.version,
      scenario: "sample",
      steps: [
        { id: "ok", started_at: NOW, ended_at: NOW },
        { id: "ng", started_at: NOW, ended_at: NOW },
      ],
    });
    expect(run.os).toContain(process.platform);
  });

  it("CANDIDATE-U-SCNRUN-008: 大小だけが違う AC も、大小を区別しない file system で衝突しない", () => {
    const acs = ["AC-010", "AC-X", "ac-x", "Ac-X", "CON", "\ud800", "\ud801", "長".repeat(300)];
    const { result } = runLoaded(
      manifest(
        [step("S1"), step("s1"), step("x".repeat(300))],
        acs.map((ac) => cond(ac, "a", ["S1"])),
      ),
    );
    expect(result.exit).toBe(0);
    const names = readdirSync(join(result.runDir, "ac"));
    expect(names).toContain("AC-010.json");
    expect(names).not.toContain("CON.json");
    expect(new Set(names.map((name) => name.toLowerCase())).size).toBe(acs.length);
    const sheets = names.map((name) =>
      JSON.parse(readFileSync(join(result.runDir, "ac", name), "utf8")),
    );
    expect(sheets.map((sheet) => sheet.ac).sort()).toEqual([...acs].sort());
    expect(existsSync(join(result.runDir, "run.json"))).toBe(true);
    const steps = readdirSync(join(result.runDir, "steps"));
    expect(steps).toContain("01-S1.exit");
    expect(steps).toContain("02-s1.exit");
    expect(steps.length).toBe(9);
  });

  it("CANDIDATE-U-SCNRUN-009: 失敗や起動不能でも後続を 1 回ずつ実行し、EXIT.CHECK を返す", () => {
    const trace = join(tempDir("trace"), "trace.txt");
    const append = (mark: string) =>
      `require("node:fs").appendFileSync(${JSON.stringify(trace)}, "${mark}");`;
    const { result } = runLoaded(
      manifest(
        [
          step("s1", `${append("1")} process.exitCode = 3`),
          step("s2", append("2")),
          step("s3", append("3")),
        ],
        [cond("AC-010", "a", ["s1", "s2", "s3"])],
      ),
    );
    expect(readFileSync(trace, "utf8")).toBe("123");
    expect(result.exit).toBe(1);
    expect(observationsOf(result.runDir).map((o) => [o.exit, o.matched])).toEqual([
      [3, false],
      [0, true],
      [0, true],
    ]);

    const missing = { id: "gone", cmd: ["scnrun-no-such-command"], expectExit: 0 };
    const unstarted = runLoaded(
      manifest([missing, step("s2")], [cond("AC-010", "a", ["gone", "s2"])]),
    );
    expect(unstarted.result.exit).toBe(1);
    expect(observationsOf(unstarted.result.runDir).map((o) => [o.exit, o.matched])).toEqual([
      [null, false],
      [0, true],
    ]);
  });

  it("CANDIDATE-U-SCNRUN-009: 起動が例外になる step も失敗の観測として残し、後続を続ける", () => {
    const nul = { id: "nul", cmd: [process.execPath, "-e", "a\0b"], expectExit: 0 };
    const blank = { id: "blank", cmd: [""], expectExit: 0 };
    const { result } = runLoaded(
      manifest([nul, blank, step("last")], [cond("AC-010", "a", ["nul", "blank", "last"])]),
    );
    expect(result.exit).toBe(1);
    expect(observationsOf(result.runDir).map((o) => [o.step, o.exit, o.matched])).toEqual([
      ["nul", null, false],
      ["blank", null, false],
      ["last", 0, true],
    ]);
    const run = JSON.parse(readFileSync(join(result.runDir, "run.json"), "utf8"));
    expect(run.steps.map((entry: { id: string }) => entry.id)).toEqual(["nul", "blank", "last"]);
    expect(typeof run.steps[0].failure).toBe("string");
  });

  it("CANDIDATE-U-SCNRUN-008: path の区切りを含む識別子でも、証跡 root の外へ書かない", () => {
    const given = ports();
    const raw = {
      ...manifest([step("../../s1")], [cond("../../AC-010", "__proto__", ["../../s1"])]),
      scenario: "../../sample",
    };
    const { result } = runLoaded(raw, given);
    expect(result.exit).toBe(0);
    const [runDir = "", ...others] = readdirSync(given.evidenceRoot);
    expect(others).toEqual([]);
    expect(result.runDir).toBe(join(given.evidenceRoot, runDir));
    expect(readdirSync(join(result.runDir, "steps")).length).toBe(3);
    const [sheet = ""] = readdirSync(join(result.runDir, "ac"));
    expect(readFileSync(join(result.runDir, "ac", sheet), "utf8")).toContain('"__proto__"');
    expect(observationsOf(result.runDir)[0]?.step).toBe("../../s1");
  });

  it("CANDIDATE-U-SCNRUN-010: matched は終了コードだけで決まり、stdout の FAIL を解釈しない", () => {
    const { result } = runLoaded(
      manifest([step("s1", "console.log('FAIL')")], [cond("AC-010", "a", ["s1"])]),
    );
    expect(observationsOf(result.runDir)[0]?.matched).toBe(true);
    expect(result.exit).toBe(0);
    expect(mod.collectObservations([{ id: "x", exit: 2, expectExit: 2 }])).toEqual([
      { obs_id: "01-x", step: "x", exit: 2, expect_exit: 2, matched: true },
    ]);
  });
});

describe("scenario-run AC sheets (issue #2470)", () => {
  it("CANDIDATE-U-SCNRUN-011: 全 step が一致しても verdict は NOT-RUN、judge は null のままにする", () => {
    const { result } = runLoaded(
      manifest(
        [step("s1"), step("s2")],
        [cond("AC-010", "a", ["s1"]), cond("AC-010", "b", ["s2"]), cond("AC-062", "a", ["s1"])],
      ),
    );
    expect(result.exit).toBe(0);
    expect(readdirSync(join(result.runDir, "ac")).sort()).toEqual(["AC-010.json", "AC-062.json"]);
    expect(sheetOf(result.runDir, "AC-010")).toEqual({
      ac: "AC-010",
      conditions: {
        a: { observes: ["01-s1"], verdict: "NOT-RUN" },
        b: { observes: ["02-s2"], verdict: "NOT-RUN" },
      },
      judge: null,
    });
    expect(sheetOf(result.runDir, "AC-062").judge).toBeNull();
  });

  it("CANDIDATE-U-SCNRUN-012: inapplicable は理由を転記した N/A にし、観測を紐づけない", () => {
    const { result } = runLoaded(
      manifest(
        [step("s1")],
        [
          { ...cond("AC-032", "a", ["s1"]), inapplicable: { reason: "1.0.0 適用外" } },
          cond("AC-032", "b", ["s1"]),
        ],
      ),
    );
    expect(sheetOf(result.runDir, "AC-032").conditions).toEqual({
      a: { observes: [], verdict: "N/A", reason: "1.0.0 適用外" },
      b: { observes: ["01-s1"], verdict: "NOT-RUN" },
    });
  });

  it("CANDIDATE-U-SCNRUN-013: 同じ step を参照する AC のシートは互いに独立している", () => {
    const loaded = mod.loadScenarioManifest(
      manifest([step("s1")], [cond("AC-022", "a", ["s1"]), cond("AC-062", "a", ["s1"])]),
    );
    const observations = mod.collectObservations([{ id: "s1", exit: 0, expectExit: 0 }]);
    const [first, second] = mod.projectAcSheets(loaded.manifest, observations);
    first.conditions.a.verdict = "PASS";
    first.conditions.a.observes.push("changed");
    expect(second).toEqual({
      ac: "AC-062",
      conditions: { a: { observes: ["01-s1"], verdict: "NOT-RUN" } },
      judge: null,
    });
  });
});

describe("scenario-run command (issue #2470)", () => {
  it("CANDIDATE-U-SCNRUN-006: 入口は repo の exact HEAD を記録し、HEAD と違う tree では実行しない", () => {
    const repo = tempDir("git");
    const evidence = tempDir("evidence");
    const input = join(tempDir("input"), "sample.json");
    writeFileSync(input, JSON.stringify(manifest([step("s1")], [cond("AC-010", "a", ["s1"])])));
    gitChecked(repo, ["init", "-q"]);
    writeFileSync(join(repo, "a.txt"), "a\n");
    gitChecked(repo, ["add", "a.txt"]);
    gitChecked(repo, [
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.invalid",
      "commit",
      "-q",
      "-m",
      "init",
    ]);
    const argv = ["--manifest", input, "--evidence", evidence];
    expect(mod.main(argv, repo)).toBe(0);
    const [runId = ""] = readdirSync(evidence);
    const run = JSON.parse(readFileSync(join(evidence, runId, "run.json"), "utf8"));
    expect(run.sha).toBe(gitTextTrimmed(repo, ["rev-parse", "HEAD"]));

    writeFileSync(join(repo, "a.txt"), "changed\n");
    expect(mod.main(argv, repo)).toBe(2);
    expect(mod.main(["--manifest", input], repo)).toBe(2);
    expect(mod.main([...argv, "--verdict", "PASS"], repo)).toBe(2);
    expect(readdirSync(evidence)).toEqual([runId]);
  });
});
