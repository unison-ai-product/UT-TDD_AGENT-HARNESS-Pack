/**
 * issue #2114 Red tests 3/3 (CANDIDATE-U-DERIVE-027〜029)。
 * 続き: 001〜013 は derived-regeneration-red.test.ts、014〜026 は derived-regeneration-marker-red.test.ts、
 * 027〜029 は derived-regeneration-ci-red.test.ts。除外した oracle と理由は derived-regeneration-red.test.ts の先頭。
 */
import { spawnSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import {
  baseFiles,
  bashRunScript,
  DIGEST,
  DIGEST_GEN2,
  DIGEST_PATH2,
  E1,
  type Entry,
  expectedDigest,
  fakeRepo,
  makeInput,
  OUT,
  type Plan,
  SRC,
  SRC_TEXT,
  workflowYaml,
  X,
} from "./support/derived-regeneration-fixture.ts";
import { api, check, withOut } from "./support/derived-regeneration-harness.ts";

describe("issue #2114 Red: derived regeneration (FR-080 / AC-096) 3/3", () => {
  describe("CANDIDATE-U-DERIVE-027 (AC-096 a): CI failure propagation", () => {
    const wf = (options: Parameters<typeof workflowYaml>[0] = {}) => [
      { name: "harness-check.yml", text: workflowYaml(options) },
    ];
    const run = async (options: Parameters<typeof workflowYaml>[0] = {}) => {
      const a = await api();
      const calls: { script: string; env: Record<string, string> }[] = [];
      const found = a.analyzeRegenerateCiWiring(wf(options), (script, env) => {
        calls.push({ script, env });
        return bashRunScript(script, env);
      });
      return { rules: found.map((f) => f.rule).sort(), calls };
    };
    const failingEnv = { CLASSIFY_RESULT: "success", REGEN_RESULT: "failure" };
    // 成功側の対照 (L6 §6.1): 全 job が success のとき集約の script は 0 で終わる。
    const passingEnv = { CLASSIFY_RESULT: "success", REGEN_RESULT: "success" };

    it("(i)(viii)(xv) correct wirings have no violation and the aggregate fails on a failed check", async () => {
      for (const options of [
        {},
        { jobExtra: `if: \${{ always() }}` },
        { envPlacement: "job" as const },
      ]) {
        const r = await run(options);
        expect(r.rules).toEqual([]);
        expect(r.calls.map((c) => c.env)).toEqual([failingEnv, passingEnv]);
      }
    });

    it("(ii)(iii) missing and write-mode steps", async () => {
      expect((await run({ step: "echo noop" })).rules).toEqual(["derived-ci-missing"]);
      expect((await run({ step: "ut-tdd regenerate" })).rules).toEqual([
        "derived-ci-missing",
        "derived-ci-write-mode",
      ]);
    });

    it("(iv)(v)(vi)(vii) continue-on-error, skippable and not-required", async () => {
      expect((await run({ stepExtra: "continue-on-error: true" })).rules).toEqual([
        "derived-ci-continue-on-error",
      ]);
      expect((await run({ jobExtra: "continue-on-error: true" })).rules).toEqual([
        "derived-ci-continue-on-error",
      ]);
      expect((await run({ stepExtra: "if: github.event_name == 'push'" })).rules).toEqual([
        "derived-ci-skippable",
      ]);
      expect((await run({ needs: ["classify"] })).rules).toEqual(["derived-ci-not-required"]);
    });

    it("(ix)(x) swallowed exit status", async () => {
      expect((await run({ step: "ut-tdd regenerate --check || true" })).rules).toEqual([
        "derived-ci-swallowed",
      ]);
      expect((await run({ step: "ut-tdd regenerate --check; true" })).rules).toEqual([
        "derived-ci-swallowed",
      ]);
    });

    it("(xi)(xii)(xiii)(xiv) aggregate that ignores, does not use, or cannot interpret the result", async () => {
      const ignores = await run({
        aggregateEnv: [`CLASSIFY_RESULT: \${{ needs.classify.result }}`],
        aggregateRun: 'test "$CLASSIFY_RESULT" = "success"',
      });
      expect(ignores.rules).toEqual(["derived-ci-aggregate-ignores"]);
      expect(ignores.calls).toHaveLength(0);
      const unused = await run({ aggregateRun: 'echo "$CLASSIFY_RESULT $REGEN_RESULT"' });
      expect(unused.rules).toEqual(["derived-ci-aggregate-passes-on-failure"]);
      const literal = await run({
        aggregateEnv: [
          "CLASSIFY_RESULT: success",
          `REGEN_RESULT: \${{ needs.regen-check.result }}`,
        ],
        aggregateRun: 'test "$CLASSIFY_RESULT" = "success" && echo "$REGEN_RESULT"',
      });
      expect(literal.rules).toEqual(["derived-ci-aggregate-passes-on-failure"]);
      expect(literal.calls[0]?.env).toEqual(failingEnv);
      const unsupported = await run({
        aggregateEnv: [
          `CLASSIFY_RESULT: \${{ needs.classify.result }}`,
          `REGEN_RESULT: \${{ needs.regen-check.result }}`,
          `X: \${{ github.sha }}`,
        ],
      });
      expect(unsupported.rules).toEqual(["derived-ci-unsupported-expression"]);
      expect(unsupported.calls).toHaveLength(0);
    });

    it("(xvi)(xvii) partial and split checks", async () => {
      expect((await run({ step: "ut-tdd regenerate --check --only ac-coverage" })).rules).toEqual([
        "derived-ci-partial",
      ]);
      const split = await run({
        needs: ["classify", "regen-check-a", "regen-check-b"],
        aggregateEnv: [
          `CLASSIFY_RESULT: \${{ needs.classify.result }}`,
          `A_RESULT: \${{ needs.regen-check-a.result }}`,
          `B_RESULT: \${{ needs.regen-check-b.result }}`,
        ],
        aggregateRun: 'test "$A_RESULT" = success || test "$B_RESULT" = success',
        extraJobs: `  regen-check-a:
    runs-on: ubuntu-latest
    steps:
      - run: ut-tdd regenerate --check
  regen-check-b:
    runs-on: ubuntu-latest
    steps:
      - run: ut-tdd regenerate --check
`,
      });
      expect(split.rules).toEqual(["derived-ci-multiple-check"]);
    });

    // (xviii)〜(xxii): L6 §6.1 の 2026-12-04 改訂 (#2159)。検査の対象は参照 step、実行は評価可能な step だけ。
    const runText = async (text: string) => {
      const a = await api();
      const calls: { script: string; env: Record<string, string> }[] = [];
      const found = a.analyzeRegenerateCiWiring([{ name: "harness-check.yml", text }], (s, e) => {
        calls.push({ script: s, env: e });
        return bashRunScript(s, e);
      });
      return { rules: found.map((f) => f.rule).sort(), calls };
    };
    // GitHub Actions の式 (noTemplateCurlyInString を避けて組み立てる)。
    const ex = (body: string) => ["$", "{{ ", body, " }}"].join("");
    const laneEnv = [
      `CLASSIFY_RESULT: ${ex("needs.classify.result")}`,
      `REGEN_RESULT: ${ex("needs.regen-check.result")}`,
      `LANE: ${ex("needs.classify.outputs.lane")}`,
    ];
    const dedicated = (extra = "") =>
      `      - ${extra}env:\n          REGEN_RESULT: \${{ needs.regen-check.result }}\n        run: test "$REGEN_RESULT" = "success"\n`;

    it("(xviii)(xix) only evaluable referring steps run; an unrunnable dedicated step is not a pass", async () => {
      const base = workflowYaml({ aggregateEnv: laneEnv });
      const ok = await runText(base + dedicated());
      expect(ok.rules).toEqual([]);
      expect(ok.calls).toEqual([
        { script: 'test "$REGEN_RESULT" = "success"', env: { REGEN_RESULT: "failure" } },
        { script: 'test "$REGEN_RESULT" = "success"', env: { REGEN_RESULT: "success" } },
      ]);
      const skipped = await runText(base + dedicated("if: github.event_name == 'push'\n        "));
      expect(skipped.rules).toEqual(["derived-ci-unsupported-expression"]);
      expect(skipped.calls).toHaveLength(0);
    });

    it("(xx) an expression in the run body is unsupported, not a bash expansion failure", async () => {
      const r = await run({ aggregateRun: `test "${ex("needs.regen-check.result")}" = "success"` });
      expect(r.rules).toEqual(["derived-ci-unsupported-expression"]);
      expect(r.calls).toHaveLength(0);
    });

    it("(xxi) a non-referring step with other expressions is neither checked nor run", async () => {
      const r = await runText(
        `${workflowYaml()}      - if: \${{ always() }}\n        env:\n          NEEDS_JSON: \${{ toJSON(needs) }}\n        run: exit 0\n`,
      );
      expect(r.rules).toEqual([]);
      expect(r.calls.map((c) => c.env)).toEqual([failingEnv, passingEnv]);
    });

    it("(xxii) a step with an overridden shell is not evaluable", async () => {
      const text = workflowYaml().replace(
        "        run: test",
        "        shell: sh\n        run: test",
      );
      expect(text).toContain("shell: sh");
      const r = await runText(text);
      expect(r.rules).toEqual(["derived-ci-aggregate-passes-on-failure"]);
      expect(r.calls).toHaveLength(0);
    });

    it("(xxiii)(xxiv) continue-on-error on the aggregate step or job leaves no evaluable step", async () => {
      const stepCoe = workflowYaml().replace(
        "        run: test",
        "        continue-on-error: true\n        run: test",
      );
      const jobCoe = workflowYaml().replace(
        `    if: ${ex("always()")}\n`,
        `    if: ${ex("always()")}\n    continue-on-error: true\n`,
      );
      for (const text of [stepCoe, jobCoe]) {
        expect(text).toContain("continue-on-error: true");
        const r = await runText(text);
        expect(r.rules).toEqual(["derived-ci-aggregate-passes-on-failure"]);
        expect(r.calls).toHaveLength(0);
      }
    });

    it("(xxv) the aggregate script runs under bash -e, not plain bash", async () => {
      const script =
        'test "$CLASSIFY_RESULT" = "success" && test "$REGEN_RESULT" = "success"\necho done\n';
      const r = await run({
        aggregateRun: `|\n          ${script.trimEnd().split("\n").join("\n          ")}\n`,
      });
      expect(r.rules).toEqual([]);
      expect(r.calls.map((c) => c.env)).toEqual([failingEnv, passingEnv]);
      expect(r.calls[0]?.script).toBe(script);
      expect(bashRunScript(script, failingEnv)).toBe(1);
      const plain = spawnSync("bash", ["-c", script], {
        env: { PATH: process.env.PATH ?? "", ...failingEnv },
        windowsHide: true,
      });
      expect(plain.status).toBe(0);
    });

    it("(xxvi) a script that fails without GitHub default env is not propagation (success-side control)", async () => {
      const r = await run({
        aggregateRun: 'test -n "$GITHUB_RUN_ID" && test "$REGEN_RESULT" = "success"',
      });
      expect(r.rules).toEqual(["derived-ci-aggregate-fails-on-success"]);
      expect(r.calls.map((c) => c.env)).toEqual([failingEnv, passingEnv]);
      // 必要な env を明示して与えれば伝播と認める (runScript は渡した env だけで動く)。
      const explicit = await run({
        aggregateEnv: [
          `CLASSIFY_RESULT: ${ex("needs.classify.result")}`,
          `REGEN_RESULT: ${ex("needs.regen-check.result")}`,
          "GITHUB_RUN_ID: fixture-run",
        ],
        aggregateRun: 'test -n "$GITHUB_RUN_ID" && test "$REGEN_RESULT" = "success"',
      });
      expect(explicit.rules).toEqual([]);
    });
  });

  it("CANDIDATE-U-DERIVE-028 (a): output does not depend on environment, cwd or time", async () => {
    const a = await api();
    const plans: Plan[] = [];
    for (const [tz, lang, user, home, cwd, time] of [
      ["UTC", "C", "alice", "/home/a", "/tmp/a", "2020-01-01T00:00:00Z"],
      ["Asia/Tokyo", "ja_JP.UTF-8", "bob", "C:\\Users\\b", "/work/b", "2031-06-30T12:34:56Z"],
      ["America/New_York", "en_US.UTF-8", "carol", "/root", "/", "2044-12-31T23:59:59Z"],
    ] as const) {
      vi.stubEnv("TZ", tz);
      vi.stubEnv("LANG", lang);
      vi.stubEnv("USER", user);
      vi.stubEnv("HOME", home);
      const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(cwd);
      vi.useFakeTimers();
      vi.setSystemTime(new Date(time));
      try {
        plans.push(
          a.planRegenerate(makeInput(fakeRepo(withOut(X.replace("FR-1 |", "FR-8 |"))), [E1])),
        );
      } finally {
        vi.useRealTimers();
        cwdSpy.mockRestore();
        vi.unstubAllEnvs();
      }
    }
    for (const p of plans) {
      expect(p.entries[0]?.expected).toBe(X);
      expect(p.findings).toEqual(plans[0]?.findings);
      expect(p.findings).toEqual([{ rule: "derived-stale", subject: OUT }]);
    }
  });

  it("CANDIDATE-U-DERIVE-029: source_digest is verified against independent literals", async () => {
    const digestOf = async (files: Record<string, string>, entry: Entry) => {
      const c = await check(files, [entry]);
      const match = /source_digest=sha256:([0-9a-f]{64})/.exec(c.plan.entries[0]?.expected ?? "");
      return match?.[1] ?? "";
    };
    expect(await digestOf(baseFiles(), E1)).toBe(DIGEST);
    expect(await digestOf(baseFiles(), { ...E1, generator: "ac-coverage@2" })).toBe(DIGEST_GEN2);
    expect(
      await digestOf(
        { "docs/acceptance2.md": SRC_TEXT },
        { ...E1, sources: ["docs/acceptance2.md"] },
      ),
    ).toBe(DIGEST_PATH2);
    const files = { ...baseFiles(), "docs/b.md": "AC-4 FR-4\n" };
    const forward = await digestOf(files, { ...E1, sources: [SRC, "docs/b.md"] });
    expect(forward).toBe(
      expectedDigest("ac-coverage@1", { [SRC]: SRC_TEXT, "docs/b.md": "AC-4 FR-4\n" }),
    );
    expect(forward).not.toBe(DIGEST);
    expect(await digestOf(files, { ...E1, sources: ["docs/b.md", SRC] })).toBe(forward);
  });
});
