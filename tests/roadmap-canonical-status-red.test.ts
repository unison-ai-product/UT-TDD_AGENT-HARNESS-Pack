/**
 * issue #2084 Red: ロードマップの正本 (FR-081 / AC-097)。
 * 契約: dev/docs/design/harness/L6-function-design/roadmap-canonical.md
 * test-design: dev/docs/test-design/harness/L7-unit/L7-roadmap-canonical-test-design.md の
 * CANDIDATE-U-RMAP-001〜016。
 *
 * 実装 (Green) の PR で `it.fails` を `it` に戻す。実装 module が無い間は、各 oracle の最初の
 * assertion (関数が存在すること、または実装が置く file / 配線が在ること) で赤になる。fixture の
 * 健全性は、実装に依存しない通常テストで先に確かめる。
 * 期待値は literal で持ち、実装の定数から組み立てない。
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { aggregateHarnessResultsPass } from "../src/lint/github-ci-policy.ts";
import {
  base,
  type Catalog,
  catalog,
  cleanupTempRoots,
  cmd,
  contentsOf,
  declarationDocs,
  downSource,
  exitOf,
  expectOnlyCacheAdded,
  fn,
  type Io,
  ioOf,
  type Json,
  ROADMAP_PATH,
  resolver,
  rmapStep,
  type Source,
  STATIC_VIOLATING,
  seedTracked,
  setExit,
  setParent,
  snapshotFile,
  snapshotRoot,
  source,
  stages,
  tmpRoot,
  with_,
  workflow,
} from "./support/roadmap-canonical-fixtures.ts";

afterAll(cleanupTempRoots);

describe("Issue #2084 Red: 現在地・CI の配線・実 file・宣言 ID の収集 (AC-097)", () => {
  it("CANDIDATE-U-RMAP-009: 検査も現在地も command を実行しない", async () => {
    const root = tmpRoot("rmap-009-");
    const marker = "dev/scripts/fixture-marker.mjs";
    mkdirSync(dirname(join(root, marker)), { recursive: true });
    writeFileSync(
      join(root, marker),
      `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(join(root, "marker.txt"))}, "ran");\n`,
    );
    const r = with_(setExit(cmd("node", marker)));
    const checked = await (await fn("runRoadmapCheck"))({
      path: ROADMAP_PATH,
      io: ioOf(r),
      catalog: catalog(),
      resolver: resolver(),
      cwd: root,
    });
    expect(checked.exitCode).toBe(0);
    const status = await (await fn("runRoadmapStatus"))({
      path: ROADMAP_PATH,
      io: ioOf(r),
      catalog: catalog(),
      source: source(),
      cachePath: join(root, ".ut-tdd/cache/roadmap-status.json"),
      now: () => new Date("2026-12-01T00:00:00Z"),
      cwd: root,
    });
    expect(status.exitCode).toBe(0);
    expect(status.output.stale).toBe(false);
    expect(existsSync(join(root, "marker.txt"))).toBe(false);
  });

  it("CANDIDATE-U-RMAP-010: 現在地は sub-issue から導き、書くのは cache だけ", async () => {
    const root = tmpRoot("rmap-010-");
    const text = JSON.stringify(base(), null, 2);
    expect(text).not.toContain("3001");
    seedTracked(root, text);
    const before = contentsOf(root);
    const out = await (await fn("runRoadmapStatus"))({
      path: ROADMAP_PATH,
      io: { readText: (p) => readFileSync(join(root, p), "utf8") },
      catalog: catalog(),
      source: source(),
      cachePath: join(root, ".ut-tdd/cache/roadmap-status.json"),
      now: () => new Date("2026-12-01T00:00:00Z"),
      cwd: root,
    });
    expect(out.exitCode).toBe(0);
    const s03 = out.output.stages.find((s) => s.id === "S03");
    expect(s03?.members).toEqual([3001, 3002, 3003]);
    expect([s03?.open, s03?.closed]).toEqual([2, 1]);
    expect(typeof out.output.fetchedAt).toBe("string");
    expectOnlyCacheAdded(root, before);
  });

  it("CANDIDATE-U-RMAP-011: CI の static job が roadmap check を --offline なしで呼ぶ", () => {
    const job = workflow().jobs["harness-check-static"];
    const runs = job.steps
      .map((s) => String(s.run ?? ""))
      .filter((run) => /roadmap check/.test(run));
    expect(runs).toHaveLength(1);
    expect(runs[0]).not.toContain("--offline");
    expect(job.permissions).toEqual({ contents: "read", issues: "read" });
  });

  it("CANDIDATE-U-RMAP-013: 実 file が検査を通り、README の現在地は参照に置き換わる", async () => {
    expect(existsSync(join(snapshotRoot, ROADMAP_PATH))).toBe(true);
    const io: Io = { readText: (p) => readFileSync(join(snapshotRoot, p), "utf8") };
    const loaded = (await fn("loadRoadmap"))(ROADMAP_PATH, io);
    expect(loaded.kind).toBe("ok");
    const ids = (await fn("collectDeclaredCheckIds"))(declarationDocs());
    const pkg = JSON.parse(snapshotFile("package.json")) as { scripts: Record<string, string> };
    const real: Catalog = {
      oracleIds: ids,
      cliCommands: new Set(
        [...snapshotFile("src/cli.ts").matchAll(/\.command\("([a-z-]+)/g)].map((m) => m[1]),
      ),
      fileExists: (p) => existsSync(join(snapshotRoot, p)),
      npmScripts: new Set(Object.keys(pkg.scripts)),
    };
    const roadmap = (loaded as { roadmap: Json }).roadmap;
    expect((await fn("checkRoadmap"))(roadmap, real)).toEqual([]);
    expect(stages(roadmap)).toHaveLength(11);
    for (const s of stages(roadmap)) {
      const exits = s.exit as { kind: string; id?: string }[];
      expect([s.id, exits.length > 0]).toEqual([s.id, true]);
      for (const c of exits) {
        expect([s.id, c.kind]).toEqual([s.id, "oracle"]);
        // 契約の改訂 (#2084 r1): exit は catalog.oracleIds に宣言された ID (UTV4-AC-NNN・AT-* を含む)。
        expect([s.id, ids.has(c.id as string)]).toEqual([s.id, true]);
      }
    }
    // 工程の完了条件を表す出口 (L6 §3 の末尾の表)。README が名指しする出口を固定する。
    const exitIds = (id: string) =>
      (stages(roadmap).find((s) => s.id === id)?.exit as { id?: string }[] | undefined)?.map(
        (c) => c.id,
      );
    expect(exitIds("S01")).toEqual(["AT-RMAP-S01-001"]);
    expect(exitIds("S04")).toEqual([
      "UTV4-AC-079",
      "UTV4-AC-082",
      "UTV4-AC-083",
      "AT-RMAP-S04-001",
    ]);
    expect(exitIds("S11")).toEqual(["AT-RMAP-S11-001"]);
    const readme = snapshotFile("dev/docs/governance/candidates/v4-roadmap/README.md");
    expect(readme).not.toMatch(/^#+ .*現在地/m);
    expect(readme).toContain("roadmap status");
  });

  it("CANDIDATE-U-RMAP-014: CI での失敗が握りつぶされず、終了符号が非 0 になる", async () => {
    const wf = workflow();
    const job = wf.jobs["harness-check-static"];
    expect(job["continue-on-error"]).toBeUndefined();
    const step = rmapStep(job);
    expect(step).toBeDefined();
    expect(step?.["continue-on-error"]).toBeUndefined();
    expect(step?.if).toBeUndefined();
    // 失敗の握りつぶし (`|| :`、`;`、`&`、pipe など) を許さないよう、run は 1 つの command だけに限る。
    expect(String(step?.run).trim()).toMatch(/^node src\/cli\.ts roadmap check( --json)?$/);
    const aggregate = wf.jobs["harness-check"];
    expect(aggregate.needs).toContain("harness-check-static");
    expect(aggregate.if).toBe(["$", "{{ always() }}"].join(""));
    const gate = aggregate.steps.find((x) => x.env && "STATIC_RESULT" in (x.env as object));
    expect((gate?.env as Record<string, string>).STATIC_RESULT).toBe(
      ["$", "{{ needs.harness-check-static.result }}"].join(""),
    );
    expect(gate?.["continue-on-error"]).toBeUndefined();
    expect(gate?.if).toBeUndefined();
    expect(aggregate["continue-on-error"]).toBeUndefined();
    expect(String(gate?.run)).toContain('test "$STATIC_RESULT" = "success"');
    // 実際の run を bash -e で実行し、static=failure で非 0、全て success で 0 になることを確かめる。
    const results = [
      "CLASSIFY_RESULT",
      "PR_DISCIPLINE_RESULT",
      "STATIC_RESULT",
      "LINUX_RESULT",
      "WINDOWS_RESULT",
      "NODE_GENERATION_LINUX_RESULT",
      "NODE_GENERATION_WINDOWS_RESULT",
    ];
    const runGate = (overrides: Record<string, string>) =>
      spawnSync("bash", ["-e", "-c", String(gate?.run)], {
        env: {
          ...process.env,
          ...Object.fromEntries(results.map((name) => [name, "success"])),
          CLASSIFY_LANE: "full",
          ...overrides,
        },
      }).status;
    expect(runGate({})).toBe(0);
    expect(runGate({ STATIC_RESULT: "failure" })).not.toBe(0);
    const ok = Object.fromEntries(
      [
        "classify",
        "harness-check-pr-discipline",
        "harness-check-static",
        "harness-check-linux",
        "harness-check-windows",
      ].map((n) => [n, "success"]),
    );
    expect(aggregateHarnessResultsPass(ok)).toBe(true);
    expect(aggregateHarnessResultsPass({ ...ok, "harness-check-static": "failure" })).toBe(false);
    expect(STATIC_VIOLATING).toHaveLength(28);
    for (const [index, input] of STATIC_VIOLATING.entries())
      expect([index, (await exitOf(input)).exitCode]).toEqual([index, 1]);
    for (const parent of [9999, 2069])
      expect((await exitOf(with_(setParent(1, parent)))).exitCode).toBe(1);
    expect((await exitOf(with_(setParent(1, 7777)))).exitCode).toBe(3);
    expect((await exitOf(base(), { offline: true })).exitCode).toBe(4);
  });

  it("CANDIDATE-U-RMAP-015: GitHub を読めない status は保存結果を stale で出す", async () => {
    const root = tmpRoot("rmap-015-");
    seedTracked(root, JSON.stringify(base(), null, 2));
    const before = contentsOf(root);
    const run = await fn("runRoadmapStatus");
    const input = (src: Source, now: string) => ({
      path: ROADMAP_PATH,
      io: ioOf(base()),
      catalog: catalog(),
      source: src,
      cachePath: join(root, ".ut-tdd/cache/roadmap-status.json"),
      now: () => new Date(now),
      cwd: root,
    });
    const first = await run(input(downSource(), "2026-12-01T00:00:00Z"));
    expect(first.exitCode).toBe(0);
    expect(first.output.stale).toBe(true);
    expect(first.output.snapshot).toBe("none");
    for (const s of first.output.stages) expect(s.members).toBeNull();
    expectOnlyCacheAdded(root, before);
    const fresh = await run(input(source(), "2026-12-01T01:00:00Z"));
    expect(fresh.output.stale).toBe(false);
    const stale = await run(input(downSource(), "2026-12-01T02:00:00Z"));
    expect(stale.exitCode).toBe(0);
    expect(stale.output.stale).toBe(true);
    expect(stale.output.fetchedAt).toBe(fresh.output.fetchedAt);
    expect(stale.output.stages.find((s) => s.id === "S03")?.members).toEqual([3001, 3002, 3003]);
    expectOnlyCacheAdded(root, before);
  });

  it("CANDIDATE-U-RMAP-016: 宣言された検査 ID を repo の文書から集める", async () => {
    const docs = declarationDocs();
    const ids = (await fn("collectDeclaredCheckIds"))(docs);
    for (const id of [
      "UTV4-AC-097",
      "AT-CANARY-UPGRADE-005",
      "AT-RMAP-S01-001",
      "AT-RMAP-S04-001",
      "AT-RMAP-S11-001",
      "U-RTUPD-001",
      "CANDIDATE-U-RMAP-001",
    ])
      expect(ids.has(id)).toBe(true);
    // AT-*・CANDIDATE-*・UTV4-AC-NNN は表の先頭のセルで宣言したものだけを集める。
    // 箇条書き・本文・表の 2 列目以降での言及は宣言ではない (3 種それぞれ)。
    const undeclared = ["AT-FAKE-001", "CANDIDATE-U-FAKE-001", "UTV4-AC-999"];
    const mention = (id: string) =>
      `- \`${id}\` 箇条書き\n本文で ${id} に触れる\n| x | \`${id}\` |\n`;
    const mentioned = (await fn("collectDeclaredCheckIds"))([
      { path: "x.md", text: undeclared.map(mention).join("") },
    ]);
    for (const id of undeclared) expect([id, mentioned.has(id)]).toEqual([id, false]);
    const declared = (await fn("collectDeclaredCheckIds"))([
      { path: "y.md", text: undeclared.map((id) => `| \`${id}\` | 宣言 |\n`).join("") },
    ]);
    for (const id of undeclared) expect([id, declared.has(id)]).toEqual([id, true]);
    // oracle-test-trace.ts の ORACLE_ID と同じ規則 (literal のコピー。二重定義は実装側で解消する)。
    const oracle = "(?<![A-Z0-9-])(?:U|IT|ST|P|M)-[A-Z0-9]+(?:-[A-Z0-9]+)*-[0-9]{2,3}(?![A-Z0-9-])";
    const expected = new Set(docs.flatMap((d) => d.text.match(new RegExp(oracle, "g")) ?? []));
    expect(expected.size).toBeGreaterThan(0);
    const got = new Set([...ids].filter((id) => new RegExp(`^${oracle}$`).test(id)));
    expect([...got].sort()).toEqual([...expected].sort());
  });
});
