/**
 * issue #2114 (親 #2087、UTV4-FR-080 / UTV4-AC-096) Red tests。
 * 契約: docs/design/harness/L6-function-design/derived-regeneration.md
 * test-design: docs/test-design/harness/L7-derived-regeneration-test-design.md
 * (CANDIDATE-U-DERIVE-001〜029)。
 *
 * 実装 (`src/derive/regenerate.ts`、`src/cli/regenerate.ts`) は未実装なので、各 oracle は `it.fails`
 * (期待 Red)。Green の PR で `it.fails` を `it` に戻す。各 oracle の最初の assertion は
 * 「実装の関数が存在すること」で、実装の module が無い間はそこで赤になる。module のソースが在るのに
 * 読み込めないときは例外が伝わり、通常テスト (`module load state`) が赤になる。
 * 期待値は fixture の literal (例 F の X) と、fixture 側で書き直した L6 §3 の式で持ち、被検関数から作らない。
 *
 * 除外した oracle と理由:
 * - 023 (c): FR-084 の L6 が D と和集合の対象外判定を取り込む PR の merge 後に有効化する (L7 §6、L6 §8)。
 *   (a)(b) は現在の FR-084 だけで有効なので登録する。
 * - 025: 実 repo の登録簿・`ut-tdd regenerate --check`・workflow の step が Green PR で入るため、
 *   Green 後に有効化する (L7 §4 の 025 と §6)。
 * - 028 (b) (regenerate.ts の import と識別子の構文解析): 字句 scanner では束縛の解決ができず、
 *   保証にならない (review r1〜r5 の指摘が束縛の迂回に集中した)。方式を型検査器に変えて、別 PR で登録する。
 *   028 (a) (環境・cwd・時刻を変えても出力が同じ) は登録する。
 *
 * 024 は FR-084 のクラス A (`fixClassA`、src/lint/autofix.ts) を呼ぶ (L7 §4)。FR-084 の実装 (#2110) が
 * 入るまでは module が無く、実装の不在で赤になる。021 は `node:child_process` の呼び出しを記録して、
 * git を含む子 process の起動が 0 回であることを観測する。
 */
import { describe, expect, it } from "vitest";
import {
  acCoverage,
  acCoverageBody,
  BODY,
  baseFiles,
  bashRunScript,
  DIGEST,
  DIGEST_GEN2,
  DIGEST_PATH2,
  E0,
  E1,
  type Entry,
  expectedDigest,
  expectedOutput,
  fakeRepo,
  GENERATORS,
  type Input,
  MARKER,
  makeInput,
  moduleLoadState,
  OUT,
  SRC,
  SRC_SHA256,
  SRC_TEXT,
  X,
} from "./support/derived-regeneration-fixture.ts";
import {
  api,
  CLI_PATH,
  CORE_PATH,
  check,
  expectResultShape,
  loadCli,
  loadCore,
  rules,
  withE0,
  withOut,
  write,
} from "./support/derived-regeneration-harness.ts";

// 変異の fixture。実装に依存しない通常テスト (下の precondition) で、変異が X と違うことを先に確かめる。
const VARIANTS_003 = [
  X.replace("| AC-1 | FR-1 |", "| AC-1 | FR-1 | "),
  X.replace(BODY, BODY.replace(/\n/g, "\r\n")),
  `${X}\n`,
  X.replace(/\n$/, ""),
  X.replace("| AC-1 | FR-1 |\n| AC-2 | FR-2 |", "| AC-2 | FR-2 |\n| AC-1 | FR-1 |"),
];
const EDITED_005 = X.replace(BODY, `${BODY}| AC-9 | FR-9 |\n`);

describe("issue #2114 Red preconditions: fixture soundness (no implementation needed)", () => {
  it("every 003 / 005 mutation differs from X, and 005 keeps the correct marker line", () => {
    expect(new Set(VARIANTS_003).size).toBe(VARIANTS_003.length);
    for (const text of VARIANTS_003) expect(text).not.toBe(X);
    expect(EDITED_005).not.toBe(X);
    expect(EDITED_005.split("\n")[0]).toBe(MARKER);
  });

  it("example F literals agree with the independent L6 section 3 computation", () => {
    expect(expectedDigest("ac-coverage@1", { [SRC]: SRC_TEXT })).toBe(DIGEST);
    expect(expectedDigest("ac-coverage@2", { [SRC]: SRC_TEXT })).toBe(DIGEST_GEN2);
    expect(expectedDigest("ac-coverage@1", { "docs/acceptance2.md": SRC_TEXT })).toBe(DIGEST_PATH2);
    expect(expectedOutput(E1, { [SRC]: SRC_TEXT })).toBe(X);
    expect(acCoverageBody([SRC_TEXT])).toBe(BODY);
    expect(MARKER.split("\n")).toHaveLength(1);
    expect(X.split("\n")).toHaveLength(7);
    expect(SRC_SHA256).toHaveLength(64);
  });

  it("module load state: an existing implementation source must load", async () => {
    expect(["absent", "loaded"]).toContain(await moduleLoadState(CORE_PATH, loadCore));
    expect(["absent", "loaded"]).toContain(await moduleLoadState(CLI_PATH, loadCli));
  });

  it("the 027 fixture aggregate script fails on a failed regeneration check (real bash)", () => {
    const script = 'test "$CLASSIFY_RESULT" = "success" && test "$REGEN_RESULT" = "success"';
    expect(bashRunScript(script, { CLASSIFY_RESULT: "success", REGEN_RESULT: "success" })).toBe(0);
    expect(bashRunScript(script, { CLASSIFY_RESULT: "success", REGEN_RESULT: "failure" })).not.toBe(
      0,
    );
  });

  it("the fake generators are deterministic and the fake io refuses non-writeFile operations", () => {
    expect(acCoverage([{ path: SRC, text: SRC_TEXT }])).toBe(
      acCoverage([{ path: SRC, text: SRC_TEXT }]),
    );
    expect(Object.keys(GENERATORS)).toEqual(["ac-coverage@1", "ac-coverage@2"]);
    const repo = fakeRepo({});
    expect(() => (repo.io as unknown as { git: unknown }).git).toThrow();
  });
});

describe("issue #2114 Red: derived regeneration (FR-080 / AC-096) 1/3", () => {
  it.fails("CANDIDATE-U-DERIVE-001 (AC-096 a baseline): matching output has no findings", async () => {
    const { plan, result, exit } = await check(withOut(X), [E1]);
    expect(result.findings).toEqual([]);
    expect(result.changed).toEqual([]);
    expect(result.unchanged).toEqual([OUT]);
    expect(result.ok).toBe(true);
    expect(exit).toBe(0);
    expect(plan.entries[0]?.expected).toBe(X);
  });

  it.fails("CANDIDATE-U-DERIVE-002 (AC-096 a): a hand edit is stale on check and overwritten on write", async () => {
    const edited = X.replace("| AC-1 | FR-1 |", "| AC-1 | FR-9 |");
    const c = await check(withOut(edited), [E1]);
    expect(c.result.findings).toEqual([{ rule: "derived-stale", subject: OUT }]);
    expect(c.result.ok).toBe(false);
    expect(c.exit).toBe(1);
    const w = await write(withOut(edited), [E1]);
    expect(w.result.changed).toEqual([
      { id: "ac-coverage", output: OUT, overwrittenManualEdit: true },
    ]);
    expect(w.repo.writes).toEqual([{ path: OUT, text: X }]);
    expect(w.result.findings).toEqual([]);
    expect(w.result.ok).toBe(true);
    expect(w.exit).toBe(0);
  });

  it.fails("CANDIDATE-U-DERIVE-003 (AC-096 a): byte-exact comparison, no normalization", async () => {
    await api();
    for (const text of VARIANTS_003) {
      const c = await check(withOut(text), [E1]);
      expect(rules(c.result.findings)).toEqual(["derived-stale"]);
      expect(c.result.ok).toBe(false);
      expect(c.exit).toBe(1);
    }
  });

  it.fails("CANDIDATE-U-DERIVE-004 (AC-096 a): a changed source with an unregenerated output is a mismatch only", async () => {
    const files = { ...withOut(X), [SRC]: `${SRC_TEXT}AC-3 FR-3\n` };
    const c = await check(files, [E1]);
    expect(c.result.findings).toEqual([{ rule: "derived-source-identity-mismatch", subject: OUT }]);
    expect(c.exit).toBe(1);
    const expected = expectedOutput(E1, { [SRC]: `${SRC_TEXT}AC-3 FR-3\n` });
    expect(expected).not.toBe(X);
    const w = await write(files, [E1]);
    expect(w.repo.writes).toEqual([{ path: OUT, text: expected }]);
    expect(w.result.changed.map((entry) => entry.output)).toEqual([OUT]);
    expect(w.result.findings).toEqual([]);
  });

  it.fails("CANDIDATE-U-DERIVE-005 (AC-096 a): a correct marker does not make an edited body trusted", async () => {
    await api();
    const c = await check(withOut(EDITED_005), [E1]);
    expect(c.result.findings).toEqual([{ rule: "derived-stale", subject: OUT }]);
    expect(c.result.ok).toBe(false);
  });

  it.fails("CANDIDATE-U-DERIVE-006: regeneration is idempotent", async () => {
    const edited = X.replace("FR-1 |", "FR-7 |");
    const w = await write(withOut(edited), [E1]);
    expect(w.result.changed).toEqual([
      { id: "ac-coverage", output: OUT, overwrittenManualEdit: true },
    ]);
    const again = w.a.planRegenerate(makeInput(w.repo, [E1]));
    expect(again.entries[0]?.status).toBe("unchanged");
    expect(again.findings).toEqual([]);
    const before = w.repo.writes.length;
    const second = w.a.applyRegeneratePlan(again, w.repo.io);
    expectResultShape(second, "write");
    expect(w.repo.writes.length).toBe(before);
    expect(second.changed).toEqual([]);
  });

  it.fails("CANDIDATE-U-DERIVE-007: an absent output is stale on check and created on write", async () => {
    const c = await check(baseFiles(), [E1]);
    expect(c.result.findings).toEqual([
      { rule: "derived-stale", subject: OUT, reason: "output-absent" },
    ]);
    expect(c.result.ok).toBe(false);
    expect(c.repo.writes).toEqual([]);
    expect(OUT in c.repo.files).toBe(false);
    const w = await write(baseFiles(), [E1]);
    expect(w.repo.files[OUT]).toBe(X);
    expect(w.result.changed).toEqual([
      { id: "ac-coverage", output: OUT, overwrittenManualEdit: false },
    ]);
    expect(w.result.ok).toBe(true);
  });

  it.fails("CANDIDATE-U-DERIVE-008: a marker-less hand-written output is protected; a broken registry writes nothing", async () => {
    const hand = "| hand | edited |\n";
    const c = await check(withOut(hand), [E1]);
    expect(c.result.findings).toEqual([{ rule: "derived-marker-missing", subject: OUT }]);
    expect(c.plan.entries[0]?.status).toBe("protected");
    const w = await write(withOut(hand), [E1]);
    expect(w.repo.writes).toEqual([]);
    expect(w.repo.files[OUT]).toBe(hand);
    expect(rules(w.result.findings)).toEqual(["derived-marker-missing"]);
    expect(w.result.ok).toBe(false);
    const e2: Entry = { ...E1, id: "e2", output: "docs/trace/E2.md", generator: "missing-gen@1" };
    const b = await write(withE0(hand), [E0, E1, e2]);
    expect(b.plan.writable).toBe(false);
    expect(b.repo.writes).toEqual([]);
    expect(rules(b.result.findings)).toEqual(
      expect.arrayContaining(["derived-generator-unknown", "derived-marker-missing"]),
    );
  });

  it.fails("CANDIDATE-U-DERIVE-009 (AC-096 b): an entry with an execution field is rejected", async () => {
    for (const field of [{ command: "node scripts/x.mjs" }, { script: "x" }, { run: "x" }]) {
      const entry: Entry = { ...E1, ...field };
      const w = await write(withE0(X), [E0, entry]);
      expect(w.result.findings).toContainEqual({
        rule: "derived-multiple-commands",
        subject: "ac-coverage",
      });
      expect(w.result.ok).toBe(false);
      expect(w.plan.writable).toBe(false);
      expect(w.repo.writes).toEqual([]);
    }
    const ok = await check(withOut(X), [E1]);
    expect(rules(ok.result.findings)).not.toContain("derived-multiple-commands");
    expect(ok.result.ok).toBe(true);
  });

  it.fails("CANDIDATE-U-DERIVE-010 (AC-096 b): only extra derived-writing commands are rejected", async () => {
    const regenerate = { name: "regenerate", derivedWriter: true };
    const status = { name: "status", derivedWriter: false };
    const surface = (cli: { name: string; derivedWriter: boolean }[]) => ({
      commandSurface: { cli, scripts: [], packageScripts: {}, workflows: [] },
    });
    const run = async (cli: { name: string; derivedWriter: boolean }[], only?: string) =>
      check(withOut(X), [E1], { ...surface(cli), ...(only ? { only } : {}) });
    for (const ok of [
      await run([regenerate, status]),
      await run([regenerate, status], "ac-coverage"),
    ]) {
      expect(rules(ok.result.findings)).not.toContain("derived-multiple-commands");
      expect(ok.result.ok).toBe(true);
    }
    for (const name of ["regen", "derive-all"]) {
      const bad = await run([regenerate, status, { name, derivedWriter: true }]);
      expect(bad.result.findings).toContainEqual({
        rule: "derived-multiple-commands",
        subject: name,
      });
      expect(bad.result.ok).toBe(false);
    }
  });

  it.fails("CANDIDATE-U-DERIVE-011 (AC-096 b): direct generator calls are rejected with a per-entrance subject", async () => {
    const withSurface = (commandSurface: Partial<Input["commandSurface"]>) =>
      check(withOut(X), [E1], {
        commandSurface: {
          cli: [{ name: "regenerate", derivedWriter: true }],
          scripts: [],
          packageScripts: {},
          workflows: [],
          ...commandSurface,
        },
      });
    const subjects = async (surface: Partial<Input["commandSurface"]>) =>
      (await withSurface(surface)).result.findings
        .filter((f) => f.rule === "derived-multiple-commands")
        .map((f) => f.subject);
    expect(
      await subjects({
        scripts: [
          { path: "scripts/x.mjs", text: "import { gen } from '../src/derive/generators.ts'" },
        ],
      }),
    ).toEqual(["scripts/x.mjs"]);
    expect(
      await subjects({
        workflows: [{ name: "harness-check.yml", text: "run: node src/derive/generators.ts" }],
      }),
    ).toEqual(["harness-check.yml"]);
    expect(
      await subjects({ packageScripts: { "regen:trace": "node src/derive/generators.ts" } }),
    ).toEqual(["regen:trace"]);
    expect(
      await subjects({
        scripts: [{ path: "scripts/ok.mjs", text: "ut-tdd regenerate --check" }],
        workflows: [
          { name: "ok.yml", text: "run: ut-tdd regenerate --only ac-coverage --json" },
          { name: "ok2.yml", text: "run: ut-tdd regenerate" },
        ],
        packageScripts: { regen: "ut-tdd regenerate --check" },
      }),
    ).toEqual([]);
  });

  it.fails("CANDIDATE-U-DERIVE-012: entry violations write nothing and have distinct subjects", async () => {
    const mk = (n: number, patch: Partial<Entry>): Entry => ({
      ...E1,
      id: `v${n}`,
      output: `docs/trace/V${n}.md`,
      ...patch,
    });
    const cases: [string, Entry[], Record<string, string>][] = [
      ["derived-path-invalid", [mk(1, { output: "../x.md" })], {}],
      ["derived-path-invalid", [mk(2, { output: "/etc/x.md" })], {}],
      [
        "derived-path-invalid",
        [mk(3, { sources: [".ut-tdd/state.json"] })],
        { ".ut-tdd/state.json": "{}\n" },
      ],
      [
        "derived-duplicate-output",
        [mk(4, { output: "docs/trace/DUP.md" }), mk(44, { output: "docs/trace/DUP.md" })],
        {},
      ],
      ["derived-generator-unknown", [mk(5, { generator: "ac-coverage@9" })], {}],
      ["derived-source-missing", [mk(6, { sources: ["docs/missing.md"] })], {}],
    ];
    const subjects: string[] = [];
    for (const [rule, entries, files] of cases) {
      const w = await write({ ...withE0(X), ...files }, [E0, ...entries]);
      const found = w.result.findings.filter((f) => f.rule === rule);
      expect(found.length).toBeGreaterThan(0);
      subjects.push(found[0]?.subject ?? "");
      expect(w.plan.writable).toBe(false);
      expect(w.repo.writes).toEqual([]);
    }
    expect(new Set(subjects).size).toBe(cases.length);
  });

  it.fails("CANDIDATE-U-DERIVE-013: a derived output as another entry's source is rejected", async () => {
    const e2: Entry = { ...E1, id: "e2", output: "docs/trace/E2.md", sources: [OUT] };
    const w = await write(withE0(X), [E0, E1, e2]);
    expect(w.result.findings).toContainEqual({ rule: "derived-source-is-derived", subject: "e2" });
    expect(w.plan.writable).toBe(false);
    expect(w.repo.writes).toEqual([]);
  });
});
