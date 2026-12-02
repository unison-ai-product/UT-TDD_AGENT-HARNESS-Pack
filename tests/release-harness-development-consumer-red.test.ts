/**
 * issue #2117 (UTV4-FR-071 / UTV4-AC-084、親 #2066 slice A) Red tests。
 * (動的 oracle と 005。静的は tests/release-harness-development-red.test.ts。500 行の上限で分割)
 *
 * 範囲外 (control 裁定、2026-12-01):
 *   - 実 asset が `distribution package` 由来でないこと: L6 §8 未決 2 (Issue #2131)。Green の fixture で差し替える。
 *   - 004 の「版 B への切り替え後に版 B の generation_id を記録する」: fixture の 2 つの release が同じ
 *     generation_id (node-fixture) を持つため判定にならない。Green の更新 fixture で検査する。
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  createRuntimeUpdateFixture,
  type RuntimeFixture,
  removeRuntimeUpdateFixtureTree,
} from "./support/consumer-runtime-update-fixture.ts";
import { describe, expect, heavyAfterAll, heavyBeforeAll, it } from "./support/hook-bounds.ts";
import {
  activeGenerationId,
  allHookEntries,
  claudeHostEdit,
  disposeConsumer,
  editPayload,
  type GuardId,
  type HookConfig,
  type InstalledConsumer,
  installRealConsumer,
  LAUNCHER_REL,
  MARKER,
  POINTER_REL,
  PROTECTED_BYTES,
  PROTECTED_REL,
  readText,
  restoreProtected,
  runGeneratedClaudeHook,
  runLauncher,
  SENTINEL_PATHS,
  SENTINEL_SOURCE,
  writeFile,
} from "./support/release-harness-development-red-fixture.ts";
import {
  assertStatic,
  expectEachProbeLaunched,
  HEAVY_TEST_MS,
  makeSpy,
  markerExists,
  measure,
  type ProbeSpec,
  probe,
  probeSpecs,
  readEvidence,
} from "./support/release-harness-development-red-oracles.ts";

describe("issue #2117: a disposable consumer with real release assets (RELDEV-002 to 006)", () => {
  let fixture: RuntimeFixture;
  let consumer: InstalledConsumer;
  let root: string;

  heavyBeforeAll(["pack", 900_000], async () => {
    fixture = await createRuntimeUpdateFixture();
    consumer = installRealConsumer(fixture);
    root = consumer.root;
  });
  heavyAfterAll(["teardown", 180_000], () => {
    if (consumer) disposeConsumer(consumer);
    if (fixture) removeRuntimeUpdateFixtureTree(fixture.root);
  });

  /** file を差し替えて (null は削除)、終わったら元の bytes に戻す。 */
  function withFile<T>(rel: string, bytes: string | null, body: () => T): T {
    const path = join(root, rel);
    const original = readFileSync(path);
    const mode = statSync(path).mode & 0o777;
    try {
      rmSync(path);
      if (bytes !== null) writeFileSync(path, bytes);
      return body();
    } finally {
      rmSync(path, { force: true });
      writeFileSync(path, original, { mode });
    }
  }

  describe("precondition: fixture soundness and the behavior that already holds", () => {
    it(
      "the consumer has the real launcher, a 3-key active pointer and an active bundle generation_id",
      () => {
        expect(existsSync(join(root, LAUNCHER_REL))).toBe(true);
        const pointer = JSON.parse(readText(root, POINTER_REL)) as Record<string, string>;
        expect(Object.keys(pointer).sort()).toEqual(["bundle_digest", "bundle_path", "entry_path"]);
        expect(activeGenerationId(root)).not.toBe("");
        expect(runLauncher(root, ["status", "--json"]).status).toBe(0);
      },
      HEAVY_TEST_MS,
    );

    it("the generated hook configs in the consumer resolve to the launcher (7 Claude, 5 Codex)", () => {
      for (const path of [".claude/settings.json", ".codex/hooks.json"]) {
        const config: HookConfig = { path, text: readText(root, path) };
        expect(allHookEntries(config)).toHaveLength(path.startsWith(".claude") ? 7 : 5);
        expect(config.text).toContain(LAUNCHER_REL);
        expect(config.text).not.toMatch(/src\/cli\.ts|\.claude\/hooks\/[a-z-]+\.ts/);
      }
    });

    it(
      "the spawn spy records a launcher launch with the probe's argv (so the launch evidence cannot be faked by a constant)",
      () => {
        const spy = makeSpy(consumer.caseRoot, "self");
        const specs = probeSpecs(root, "reldev-spy", spy.env).slice(0, 1);
        const [spec] = specs as [ProbeSpec];
        const run = spawnSync(process.execPath, [join(root, LAUNCHER_REL), ...spec.argv], {
          cwd: root,
          encoding: "utf8",
          input: `${JSON.stringify(spec.stdin)}
`,
          windowsHide: true,
          env: {
            ...process.env,
            UT_TDD_SKIP_UPDATE_CHECK: "1",
            CLAUDE_PROJECT_DIR: root,
            ...spec.env,
          },
        });
        expect(run.status).toBe(0);
        expectEachProbeLaunched(spy.log, specs);
        expect(() => expectEachProbeLaunched(spy.log, probeSpecs(root, "x", spy.env))).toThrow();
      },
      HEAVY_TEST_MS,
    );

    it("CANDIDATE-U-RELDEV-003 (negative control): loading a sentinel writes the marker and throws", () => {
      const dir = join(consumer.caseRoot, "control");
      writeFile(dir, "probe.ts", SENTINEL_SOURCE);
      const run = spawnSync(process.execPath, [join(dir, "probe.ts")], {
        cwd: dir,
        encoding: "utf8",
        windowsHide: true,
        env: { ...process.env, CLAUDE_PROJECT_DIR: dir },
      });
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain("sentinel: development code was loaded");
      expect(readText(dir, MARKER)).toContain("loaded ");
    });

    it(
      "the release harness decides as expected and loads no sentinel (hook, guard deny, guard allow, gate)",
      () => {
        const specs = probeSpecs(root, "reldev-measure");
        expect(measure(root, specs)).toEqual([
          ["hook-allow", 0],
          ["guard-deny", 2],
          ["guard-allow", 0],
          ["gate", 0],
        ]);
        expect(markerExists(root)).toBe(false);
        expect(existsSync(join(root, ".ut-tdd/logs/session/reldev-measure-hook.jsonl"))).toBe(true);
      },
      HEAVY_TEST_MS,
    );

    it(
      "control: a healthy guard lets the host execute the protected edit (bytes change), so an unchanged file proves a block",
      () => {
        const run = runGeneratedClaudeHook(root, "work-guard", editPayload(root, "reldev-control"));
        expect(run.status).toBe(0);
        try {
          expect(claudeHostEdit(root, run.status)).toBe("executed");
          expect(readText(root, PROTECTED_REL)).not.toBe(PROTECTED_BYTES);
        } finally {
          restoreProtected(root);
        }
      },
      HEAVY_TEST_MS,
    );

    it(
      "the launcher answers 78 / consumer_runtime_resolution_denied for a pointer lacking required fields",
      () => {
        for (const pointer of ["{}", JSON.stringify({ bundle_path: join(root, "x") })]) {
          const run = withFile(POINTER_REL, pointer, () => runLauncher(root, ["status"]));
          expect(run.status).toBe(78);
          expect(run.stderr).toContain("consumer_runtime_resolution_denied");
        }
      },
      HEAVY_TEST_MS,
    );
  });

  describe("Red: dynamic resolution with sentinels (RELDEV-002, 004, 006)", () => {
    it.fails(
      "CANDIDATE-U-RELDEV-001: the consumer's generated configs resolve to the launcher only",
      async () => {
        const configs = [".claude/settings.json", ".codex/hooks.json"].map((path) => ({
          path,
          text: readText(root, path),
        }));
        expect(await assertStatic(configs)).toEqual([]);
      },
      HEAVY_TEST_MS,
    );

    it.fails(
      "CANDIDATE-U-RELDEV-002: verdicts match the independent measurement, with real effects and no sentinel loaded",
      async () => {
        const expected = measure(root, probeSpecs(root, "reldev-expected"));
        const spy = makeSpy(consumer.caseRoot, "002");
        const specs = probeSpecs(root, "reldev-probe", spy.env);
        const result = await probe(root, specs);
        expectEachProbeLaunched(spy.log, specs);
        expect(result.probes.map((p) => [p.id, p.exit_code])).toEqual(expected);
        expect(result.probes.map((p) => p.decision)).toEqual(
          expected.map(([, code]) => (code === 0 ? "allow" : "deny")),
        );
        expect(result.markerCount).toBe(0);
        expect(markerExists(root)).toBe(false);
        for (const rel of SENTINEL_PATHS) expect(readText(root, rel)).toBe(SENTINEL_SOURCE);
        // 実際に起動した証拠: probe 自身の session id で hook が log を書いている。
        expect(existsSync(join(root, ".ut-tdd/logs/session/reldev-probe-hook.jsonl"))).toBe(true);
      },
      HEAVY_TEST_MS,
    );

    it.fails(
      "CANDIDATE-U-RELDEV-002: the negative control ran in the probe and left its own marker on disk",
      async () => {
        const result = await probe(root, probeSpecs(root, "reldev-control-probe"));
        expect(result.negativeControl.markerWritten).toBe(true);
        expect(result.negativeControl.threw).toBe(true);
        expect(result.negativeControl.markerPath).not.toBe(join(root, MARKER));
        expect(readFileSync(result.negativeControl.markerPath, "utf8")).toContain("loaded ");
        expect(markerExists(root)).toBe(false);
      },
      HEAVY_TEST_MS,
    );

    it.fails(
      "CANDIDATE-U-RELDEV-004: each verdict's evidence records the generation_id that the active bundle names",
      async () => {
        const spy = makeSpy(consumer.caseRoot, "004");
        const specs = probeSpecs(root, "reldev-gen", spy.env);
        const expected = measure(root, probeSpecs(root, "reldev-gen-expected"));
        const result = await probe(root, specs);
        expectEachProbeLaunched(spy.log, specs);
        const active = activeGenerationId(root);
        expect(active).not.toBe("");
        expect(result.activeGenerationId).toBe(active);
        expect(result.probes.map((p) => p.id)).toEqual(specs.map((s) => s.id));
        for (const outcome of result.probes) expect(outcome.generation_id).toBe(active);
        const evidence = readEvidence(result.evidencePath);
        expect(evidence.map((e) => e.id)).toEqual(specs.map((s) => s.id));
        for (const entry of evidence) expect(entry.generation_id).toBe(active);
        expect(evidence.map((e) => [e.id, e.exit_code])).toEqual(expected);
      },
      HEAVY_TEST_MS,
    );

    it.fails(
      "CANDIDATE-U-RELDEV-006: moving the development code to a registry path leaves the verdicts and the static result unchanged",
      async () => {
        const spy = makeSpy(consumer.caseRoot, "006");
        const specs = probeSpecs(root, "reldev-moved", spy.env);
        const before = measure(root, probeSpecs(root, "reldev-moved-before"));
        const moved = "product/engine/cli.ts";
        const original = readText(root, "src/cli.ts");
        try {
          rmSync(join(root, "src/cli.ts"));
          writeFile(root, moved, SENTINEL_SOURCE);
          const result = await probe(root, specs);
          expectEachProbeLaunched(spy.log, specs);
          expect(result.probes.map((p) => [p.id, p.exit_code])).toEqual(before);
          expect(result.markerCount).toBe(0);
          expect(markerExists(root)).toBe(false);
          const configs = [".claude/settings.json", ".codex/hooks.json"].map((path) => ({
            path,
            text: readText(root, path),
          }));
          expect(await assertStatic(configs)).toEqual([]);
        } finally {
          rmSync(join(root, moved), { force: true });
          writeFile(root, "src/cli.ts", original);
        }
      },
      HEAVY_TEST_MS,
    );
  });

  describe("Claude fail-close when the launcher or the active pointer is unusable (RELDEV-005)", () => {
    const guards: { id: GuardId; payload: () => unknown }[] = [
      { id: "work-guard", payload: () => editPayload(root, "reldev-005-work") },
      {
        id: "agent-guard",
        payload: () => ({
          session_id: "reldev-005-agent",
          tool_name: "Agent",
          tool_input: { subagent_type: "general-purpose", model: "haiku", prompt: "x" },
        }),
      },
    ];

    function expectBlocked(
      run: { status: number | null; stderr: string },
      id: GuardId,
      reason: string,
    ) {
      expect(run.status).toBe(2);
      expect(run.stderr).toContain(reason);
      if (id === "work-guard") {
        expect(claudeHostEdit(root, run.status)).toBe("blocked");
        expect(readText(root, PROTECTED_REL)).toBe(PROTECTED_BYTES);
      }
      expect(markerExists(root)).toBe(false);
    }

    for (const guard of guards) {
      it(
        `CANDIDATE-U-RELDEV-005 (a): ${guard.id} blocks with exit 2 when the launcher is absent`,
        () => {
          const run = withFile(LAUNCHER_REL, null, () =>
            runGeneratedClaudeHook(root, guard.id, guard.payload()),
          );
          expectBlocked(run, guard.id, "consumer_runtime_absent");
        },
        HEAVY_TEST_MS,
      );

      it(
        `CANDIDATE-U-RELDEV-005 (b): ${guard.id} blocks with exit 2 when active.json is absent`,
        () => {
          const run = withFile(POINTER_REL, null, () =>
            runGeneratedClaudeHook(root, guard.id, guard.payload()),
          );
          expectBlocked(run, guard.id, "consumer_runtime_absent");
        },
        HEAVY_TEST_MS,
      );

      it(
        `CANDIDATE-U-RELDEV-005 (b): ${guard.id} blocks with exit 2 when active.json is broken JSON`,
        () => {
          const run = withFile(POINTER_REL, "{not json", () =>
            runGeneratedClaudeHook(root, guard.id, guard.payload()),
          );
          expectBlocked(run, guard.id, "consumer_runtime_absent");
        },
        HEAVY_TEST_MS,
      );

      it(
        `known gap (flips in Green): ${guard.id} registration passes the launcher's 78 through, so the Claude host does not block`,
        () => {
          try {
            const run = withFile(POINTER_REL, "{}", () =>
              runGeneratedClaudeHook(root, guard.id, guard.payload()),
            );
            expect(run.status).toBe(78);
            expect(run.stderr).toContain("consumer_runtime_resolution_denied");
            if (guard.id === "work-guard") {
              expect(claudeHostEdit(root, run.status)).toBe("executed");
              expect(readText(root, PROTECTED_REL)).not.toBe(PROTECTED_BYTES);
            }
          } finally {
            restoreProtected(root);
          }
        },
        HEAVY_TEST_MS,
      );

      it.fails(
        `CANDIDATE-U-RELDEV-005 (b): ${guard.id} blocks with exit 2 (not 78) when active.json lacks required fields`,
        () => {
          try {
            const run = withFile(POINTER_REL, "{}", () =>
              runGeneratedClaudeHook(root, guard.id, guard.payload()),
            );
            // Red の理由を 78 の透過に限る: 診断は launcher の符号のまま届き、起動は成功している。
            expect(run.status).not.toBeNull();
            expect(run.stderr).toContain("consumer_runtime_resolution_denied");
            expectBlocked(run, guard.id, "consumer_runtime_resolution_denied");
          } finally {
            restoreProtected(root);
          }
        },
        HEAVY_TEST_MS,
      );
    }
  });
});
