/**
 * issue #2114 Red tests 3/3 (CANDIDATE-U-DERIVE-027〜029)。
 * 続き: 001〜013 は derived-regeneration-red.test.ts、014〜026 は derived-regeneration-marker-red.test.ts、
 * 027〜029 は derived-regeneration-ci-red.test.ts。除外した oracle と理由は derived-regeneration-red.test.ts の先頭。
 */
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

    it.fails("(i)(viii)(xv) correct wirings have no violation and the aggregate fails on a failed check", async () => {
      for (const options of [
        {},
        { jobExtra: "if: ${{ always() }}" },
        { envPlacement: "job" as const },
      ]) {
        const r = await run(options);
        expect(r.rules).toEqual([]);
        expect(r.calls).toHaveLength(1);
        expect(r.calls[0]?.env).toEqual(failingEnv);
      }
    });

    it.fails("(ii)(iii) missing and write-mode steps", async () => {
      expect((await run({ step: "echo noop" })).rules).toEqual(["derived-ci-missing"]);
      expect((await run({ step: "ut-tdd regenerate" })).rules).toEqual([
        "derived-ci-missing",
        "derived-ci-write-mode",
      ]);
    });

    it.fails("(iv)(v)(vi)(vii) continue-on-error, skippable and not-required", async () => {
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

    it.fails("(ix)(x) swallowed exit status", async () => {
      expect((await run({ step: "ut-tdd regenerate --check || true" })).rules).toEqual([
        "derived-ci-swallowed",
      ]);
      expect((await run({ step: "ut-tdd regenerate --check; true" })).rules).toEqual([
        "derived-ci-swallowed",
      ]);
    });

    it.fails("(xi)(xii)(xiii)(xiv) aggregate that ignores, does not use, or cannot interpret the result", async () => {
      const ignores = await run({
        aggregateEnv: ["CLASSIFY_RESULT: ${{ needs.classify.result }}"],
        aggregateRun: 'test "$CLASSIFY_RESULT" = "success"',
      });
      expect(ignores.rules).toEqual(["derived-ci-aggregate-ignores"]);
      expect(ignores.calls).toHaveLength(0);
      const unused = await run({ aggregateRun: 'echo "$CLASSIFY_RESULT $REGEN_RESULT"' });
      expect(unused.rules).toEqual(["derived-ci-aggregate-passes-on-failure"]);
      const literal = await run({
        aggregateEnv: ["CLASSIFY_RESULT: success", "REGEN_RESULT: ${{ needs.regen-check.result }}"],
        aggregateRun: 'test "$CLASSIFY_RESULT" = "success" && echo "$REGEN_RESULT"',
      });
      expect(literal.rules).toEqual(["derived-ci-aggregate-passes-on-failure"]);
      expect(literal.calls[0]?.env).toEqual(failingEnv);
      const unsupported = await run({
        aggregateEnv: [
          "CLASSIFY_RESULT: ${{ needs.classify.result }}",
          "REGEN_RESULT: ${{ needs.regen-check.result }}",
          "X: ${{ github.sha }}",
        ],
      });
      expect(unsupported.rules).toEqual(["derived-ci-unsupported-expression"]);
      expect(unsupported.calls).toHaveLength(0);
    });

    it.fails("(xvi)(xvii) partial and split checks", async () => {
      expect((await run({ step: "ut-tdd regenerate --check --only ac-coverage" })).rules).toEqual([
        "derived-ci-partial",
      ]);
      const split = await run({
        needs: ["classify", "regen-check-a", "regen-check-b"],
        aggregateEnv: [
          "CLASSIFY_RESULT: ${{ needs.classify.result }}",
          "A_RESULT: ${{ needs.regen-check-a.result }}",
          "B_RESULT: ${{ needs.regen-check-b.result }}",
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
  });

  it.fails("CANDIDATE-U-DERIVE-028 (a): output does not depend on environment, cwd or time", async () => {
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

  it.fails("CANDIDATE-U-DERIVE-029: source_digest is verified against independent literals", async () => {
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
