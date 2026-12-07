import * as ts from "typescript";
import { afterAll, describe, expect, it } from "vitest";
import { loadIfPresent } from "./support/human-free-acceptance-fixtures.ts";
import {
  cleanupFakeGh,
  commandOnly,
  defaultRoadmap,
  type EntryDeps,
  INVALID_LINE,
  makeInput,
  makeProject,
  NONE_LINE,
  NOW_MS,
  pr,
  ROADMAP_PATH,
  type RoadmapNextResult,
  roadmapJson,
  runCli,
  SNAPSHOT_PATH,
  type Stage,
  UNAVAILABLE_LINE,
  writeProjectFile,
} from "./support/roadmap-next-red-fixture.ts";
import {
  api,
  INPUTS_PATH,
  lines,
  loadInputs,
  NEXT_PATH,
  readIfPresent,
  run,
  spec,
} from "./support/roadmap-next-red-harness.ts";
import { removeTestTree } from "./support/temp-tree.ts";

afterAll(() => cleanupFakeGh());

describe("issue #2111 Red: roadmap next 契約 (静的・終了コード・入口の評価)", () => {
  it("CANDIDATE-U-RMNEXT-020: next.ts is pure and does not rebuild the start check", async () => {
    const text = readIfPresent(NEXT_PATH);
    expect(text).toBeTypeOf("string");
    const file = ts.createSourceFile(NEXT_PATH, text as string, ts.ScriptTarget.ES2022, true);
    const forbiddenModule =
      /^(node:)?(fs|fs\/promises|child_process|os|net|http|https|worker_threads)$/;
    const forbiddenImportPath = /(^|\/)(runtime|advisor)(\/|$)|advisor/;
    const startFields = new Set(["assignee", "assignees", "closingIssues", "body"]);
    const offenders: string[] = [];
    const moduleOffender = (spec: string): boolean =>
      forbiddenModule.test(spec) || forbiddenImportPath.test(spec);
    // top-level の関数的な宣言を局所名で引く。公開名 selectNext の束縛 (alias を含む) を解決する。
    const bodies = new Map<string, ts.Node>();
    let publicLocal: string | undefined;
    for (const st of file.statements) {
      if (ts.isFunctionDeclaration(st) && st.name) {
        bodies.set(st.name.text, st);
        if (st.name.text === "selectNext") publicLocal = "selectNext";
      }
      if (ts.isVariableStatement(st)) {
        for (const d of st.declarationList.declarations) {
          if (ts.isIdentifier(d.name) && d.initializer) {
            bodies.set(d.name.text, d.initializer);
            if (d.name.text === "selectNext") publicLocal = "selectNext";
          }
        }
      }
      if (ts.isExportDeclaration(st) && st.exportClause && ts.isNamedExports(st.exportClause)) {
        for (const e of st.exportClause.elements) {
          if (e.name.text === "selectNext") publicLocal = (e.propertyName ?? e.name).text;
        }
      }
    }
    const visit = (node: ts.Node): void => {
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
        const spec = node.moduleSpecifier;
        if (ts.isStringLiteral(spec) && moduleOffender(spec.text))
          offenders.push(`import ${spec.text}`);
      }
      if (ts.isCallExpression(node)) {
        const dynamic = node.expression.kind === ts.SyntaxKind.ImportKeyword;
        const req = ts.isIdentifier(node.expression) && node.expression.text === "require";
        const arg = node.arguments[0];
        if ((dynamic || req) && arg && (!ts.isStringLiteral(arg) || moduleOffender(arg.text))) {
          offenders.push(`${dynamic ? "import()" : "require"} ${arg.getText(file)}`);
        }
        if (ts.isIdentifier(node.expression) && node.expression.text === "fetch")
          offenders.push("fetch");
      }
      if (ts.isPropertyAccessExpression(node)) {
        const target = node.expression.getText(file);
        const name = node.name.text;
        if ((target === "Date" && name === "now") || (target === "Math" && name === "random"))
          offenders.push(`${target}.${name}`);
        if (target === "process" && (name === "env" || name === "cwd"))
          offenders.push(`process.${name}`);
      }
      if (
        ts.isNewExpression(node) &&
        node.expression.getText(file) === "Date" &&
        (node.arguments?.length ?? 0) === 0
      ) {
        offenders.push("new Date()");
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
    expect(publicLocal, "selectNext is exported (function, const or alias)").toBeTypeOf("string");
    const target = bodies.get(publicLocal as string);
    expect(target, "selectNext binding is a top-level function or arrow").toBeDefined();
    // 選定の関数が読む欄だけを見る (識別子や文字列の存在ではなく、property と element の読み取り)。
    const reads: string[] = [];
    const scan = (node: ts.Node): void => {
      if (ts.isPropertyAccessExpression(node) && startFields.has(node.name.text))
        reads.push(node.name.text);
      if (
        ts.isElementAccessExpression(node) &&
        ts.isStringLiteralLike(node.argumentExpression) &&
        startFields.has(node.argumentExpression.text)
      ) {
        reads.push(node.argumentExpression.text);
      }
      if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
        const key = node.propertyName ?? node.name;
        if ((ts.isIdentifier(key) || ts.isStringLiteralLike(key)) && startFields.has(key.text))
          reads.push(key.text);
      }
      ts.forEachChild(node, scan);
    };
    scan(target as ts.Node);
    expect(offenders).toEqual([]);
    expect(reads).toEqual([]);
  });
  it("CANDIDATE-U-RMNEXT-021: exit code priority and the nowMs flip", async () => {
    const prs = [pr({ number: 301, body: "Refs #999" })];
    const specs = [spec(102, { priority: "priority:P0" })];
    const before = await run(
      makeInput(specs, { prs, unplannedPrFailAfter: "2026-12-15T00:00:00Z", nowMs: NOW_MS }),
    );
    const after = await run(
      makeInput(specs, {
        prs,
        unplannedPrFailAfter: "2026-12-15T00:00:00Z",
        nowMs: Date.parse("2026-12-16T00:00:00Z"),
      }),
    );
    expect(before.result.unplannedFail).toBe(false);
    expect(after.result.unplannedFail).toBe(true);
    expect(before.text.stderr).toContain("warning: unplanned-pr #301");
    expect(after.text.stderr).toContain("fail: unplanned-pr #301");
    expect([before.exit, after.exit]).toEqual([0, 1]);
    const stale = await run(
      makeInput(specs, {
        prs,
        unplannedPrFailAfter: "2026-12-15T00:00:00Z",
        nowMs: Date.parse("2026-12-16T00:00:00Z"),
      }),
      { fetchedAt: "2026-11-30T23:00:00Z", stale: true, stalls: [] },
    );
    expect(stale.result.unplannedFail).toBe(true);
    expect(stale.text.stderr).toContain("warning: unplanned-pr #301");
    expect(stale.exit).toBe(0);
    const none = await run(makeInput([spec(170, { start: "claimed" })]));
    const selected = await run(makeInput(specs));
    expect([none.exit, selected.exit]).toEqual([0, 0]);
    const m = await api();
    const unavailable: RoadmapNextResult = {
      schema_version: "roadmap-next.v1",
      outcome: "unavailable",
      lane: "claude",
      selected: null,
      candidates: [],
      excluded: [],
      orphans: [],
      unplannedPrs: [],
      unplannedFail: false,
      stalls: null,
      source: { fetchedAt: "", stale: true },
    };
    expect(m.exitCodeOf(unavailable)).toBe(0);
    const { dir, ghLog } = makeProject();
    try {
      const usage = runCli(dir, ghLog, []);
      expect(usage.status).toBe(2);
      expect(usage.ghCalls).toEqual([]);
      expect(usage.readCalls).toEqual([]);
      writeProjectFile(dir, SNAPSHOT_PATH, "not json");
      const both = runCli(dir, ghLog, ["--lane", "ghost"]);
      expect(both.status).toBe(2);
      expect(both.stdout).toBe("");
      expect(both.ghCalls).toEqual([]);
      expect(both.readCalls).toEqual([]);
    } finally {
      removeTestTree(dir);
    }
    expect(lines(m.renderRoadmapNext(unavailable, "text").stdout)).toEqual([UNAVAILABLE_LINE]);
  });

  it("CANDIDATE-U-RMNEXT-029: evaluateStageEntry follows L6 4.1", async () => {
    const m = await api();
    const calls: Array<{ argv: string[]; timeoutMs: number }> = [];
    let clock = 0;
    const mk = (over: Partial<EntryDeps> = {}): EntryDeps => ({
      runCommand: (argv, timeoutMs) => {
        calls.push({ argv, timeoutMs });
        return { exit: 0 };
      },
      oracleVerdict: () => "pass",
      parentIssueState: () => "CLOSED",
      stageById: (id) => defaultRoadmap().stages.find((s) => s.id === id),
      nowMs: () => clock,
      ...over,
    });
    const stage = (over: Partial<Stage>): Stage =>
      ({ ...defaultRoadmap().stages[0], ...over }) as Stage;
    const cmd = (...argv: string[]) => ({ kind: "command" as const, argv });
    const ora = (id: string) => ({ kind: "oracle" as const, id });
    expect(m.evaluateStageEntry(stage({ entry: [], depends_on: [] }), mk())).toBe("met");
    const dep = stage({ depends_on: ["S02"] });
    expect(m.evaluateStageEntry(dep, mk({ parentIssueState: () => "CLOSED" }))).toBe("met");
    expect(m.evaluateStageEntry(dep, mk({ parentIssueState: () => "OPEN" }))).toBe("unmet");
    expect(m.evaluateStageEntry(dep, mk({ parentIssueState: () => "unknown" }))).toBe("unknown");
    const withCmd = stage({ entry: [cmd("ut-tdd", "status")] });
    expect(m.evaluateStageEntry(withCmd, mk({ runCommand: () => ({ exit: 0 }) }))).toBe("met");
    expect(m.evaluateStageEntry(withCmd, mk({ runCommand: () => ({ exit: 1 }) }))).toBe("unmet");
    expect(m.evaluateStageEntry(withCmd, mk({ runCommand: () => "timeout" }))).toBe("unknown");
    expect(m.evaluateStageEntry(withCmd, mk({ runCommand: () => "error" }))).toBe("unknown");
    const withOracle = stage({ entry: [ora("UTV4-AC-097")] });
    for (const [verdict, expected] of [
      ["pass", "met"],
      ["fail", "unmet"],
      ["none", "unmet"],
      ["unknown", "unknown"],
    ] as const) {
      expect(m.evaluateStageEntry(withOracle, mk({ oracleVerdict: () => verdict }))).toBe(expected);
    }
    const results = ["error", { exit: 1 }, { exit: 0 }] as const;
    let i = 0;
    const mixed = stage({ entry: [cmd("a"), cmd("b"), cmd("c")] });
    expect(m.evaluateStageEntry(mixed, mk({ runCommand: () => results[i++] as never }))).toBe(
      "unmet",
    );
    calls.length = 0;
    expect(m.evaluateStageEntry(withCmd, mk())).toBe("met");
    expect(calls).toEqual([{ argv: ["ut-tdd", "status"], timeoutMs: expect.any(Number) }]);
    expect(calls[0]?.timeoutMs).toBeLessThanOrEqual(10_000);
    // 回帰 (#2228 r1 P1): 予算から引くのは実際の経過時間。すぐ成功する 4 件は全部評価される
    clock = 0;
    calls.length = 0;
    const fast = stage({ entry: [cmd("a"), cmd("b"), cmd("c"), cmd("d")] });
    expect(m.evaluateStageEntry(fast, mk())).toBe("met");
    expect(calls.map((c) => c.argv[0])).toEqual(["a", "b", "c", "d"]);
    // 経過が 30 秒に達した後の command は実行せず unknown
    clock = 0;
    calls.length = 0;
    const lateStart = mk({
      runCommand: (argv, timeoutMs) => {
        calls.push({ argv, timeoutMs });
        clock += 30_000;
        return { exit: 0 };
      },
    });
    expect(m.evaluateStageEntry(fast, lateStart)).toBe("unknown");
    expect(calls).toHaveLength(1);
    clock = 0;
    const slow = stage({ entry: [cmd("a"), cmd("b"), cmd("c"), cmd("d")] });
    calls.length = 0;
    const slowDeps = mk({
      runCommand: (argv, timeoutMs) => {
        calls.push({ argv, timeoutMs });
        clock += timeoutMs; // timeout は上限まで時間を使い切る
        return "timeout";
      },
    });
    expect(m.evaluateStageEntry(slow, slowDeps)).toBe("unknown");
    expect(calls.length).toBeGreaterThan(0);
    const budget = calls.reduce((sum, c) => sum + c.timeoutMs, 0);
    expect(calls.every((c) => c.timeoutMs <= 10_000)).toBe(true);
    expect(budget).toBeLessThanOrEqual(30_000);
    const seen: number[] = [];
    const verdicts: string[] = [];
    const roadmap = defaultRoadmap();
    const chain = roadmap.stages.map((st) =>
      st.id === "S01"
        ? { ...st, depends_on: ["S02"] }
        : st.id === "S02"
          ? { ...st, depends_on: ["S03"] }
          : st,
    );
    const top = chain[0] as Stage;
    expect(
      m.evaluateStageEntry(
        top,
        mk({
          stageById: (id) => chain.find((st) => st.id === id),
          parentIssueState: (n) => {
            seen.push(n);
            return n === 920 ? "OPEN" : "CLOSED";
          },
          oracleVerdict: (id) => {
            verdicts.push(id);
            return "pass";
          },
        }),
      ),
    ).toBe("met");
    expect(seen).toEqual([910]);
    expect(verdicts).toEqual([]);
  });
});

describe("issue #2111 Red: roadmap next 黒箱 (実 CLI、fake の gh は常に失敗し呼び出しを記録する)", () => {
  function withProject(
    files: Record<string, string>,
    body: (ctx: { dir: string; ghLog: string }) => void,
  ): void {
    const ctx = makeProject();
    try {
      for (const [path, text] of Object.entries(files)) writeProjectFile(ctx.dir, path, text);
      body(ctx);
    } finally {
      removeTestTree(ctx.dir);
    }
  }

  const cliRoadmap = () => commandOnly(defaultRoadmap());

  // #2151 (Green slice 1) の時点では期待 Red のまま: 取得の層 (next-inputs.ts) は、snapshot の形と入口を
  // 定める契約の補足 (#2125) の後に実装する。(9) の正本の欠陥は 030 と同じ経路で既に通る。
  it.fails("CANDIDATE-U-RMNEXT-005 (AC-098 e): GitHub unreachable without a usable cache is unavailable (not an empty result), exit 0", () => {
    const base = roadmapJson(cliRoadmap());
    for (const cache of [undefined, "not json"]) {
      const files: Record<string, string> = { [ROADMAP_PATH]: base };
      if (cache !== undefined) files[SNAPSHOT_PATH] = cache;
      withProject(files, ({ dir, ghLog }) => {
        const out = runCli(dir, ghLog, ["--lane", "claude"]);
        expect(lines(out.stdout)).toEqual([UNAVAILABLE_LINE]);
        expect(out.stdout).not.toContain(NONE_LINE);
        expect(out.status).toBe(0);
        expect(out.ghCalls.length).toBeGreaterThan(0);
      });
    }
    // (9) roadmap unreadable: invalid, exit 3, no fetch attempted
    withProject({ [SNAPSHOT_PATH]: "not json" }, ({ dir, ghLog }) => {
      const out = runCli(dir, ghLog, ["--lane", "claude"]);
      expect(lines(out.stdout)).toEqual([INVALID_LINE]);
      expect(out.status).toBe(3);
      expect(out.ghCalls).toEqual([]);
    });
  });

  it("CANDIDATE-U-RMNEXT-016: a bad --lane is a usage error (exit 2) before any fetch", () => {
    const bad = [
      ["--lane", "Claude"],
      ["--lane", "ghost"],
      [],
      ["--lane", "claude", "--lane", "codex"],
    ];
    withProject({}, ({ dir, ghLog }) => {
      for (const args of bad) {
        const out = runCli(dir, ghLog, args);
        expect(out.status, args.join(" ")).toBe(2);
        expect(out.stdout, args.join(" ")).toBe("");
        expect(out.stderr).toContain("--lane");
        for (const lane of ["control", "claude", "codex"]) expect(out.stderr).toContain(lane);
        expect(out.stderr).not.toMatch(/unknown command/i);
        expect(out.ghCalls, args.join(" ")).toEqual([]);
        expect(out.readCalls, args.join(" ")).toEqual([]);
      }
      // a valid lane proceeds to loading the roadmap (absent here): invalid, still no fetch
      const ok = runCli(dir, ghLog, ["--lane", "control"]);
      expect(lines(ok.stdout)).toEqual([INVALID_LINE]);
      expect(ok.status).toBe(3);
      expect(ok.ghCalls).toEqual([]);
    });
  });

  // catalog を組み立てられる project (package.json と、工程の exit が参照する検査 ID の宣言)
  const SOUND_PROJECT: Record<string, string> = {
    "package.json": JSON.stringify({ scripts: {} }),
    "docs/governance/candidates/ut-tdd-concept-v4-acceptance.md": [
      "| ID | 内容 |",
      "| --- | --- |",
      ...["095", "096", "097", "098"].map((n) => `| UTV4-AC-${n} | 検査 |`),
      "",
    ].join("\n"),
  };

  it("CANDIDATE-U-RMNEXT-030: a defective roadmap is roadmap-invalid (exit 3) without fetching or using the cache", () => {
    // 対照: 欠陥の無い正本は意味検査を通り、roadmap-invalid にならず取得の層へ進む (取得の層は未実装なので標準出力は空)
    withProject(
      { ...SOUND_PROJECT, [ROADMAP_PATH]: roadmapJson(cliRoadmap()), [SNAPSHOT_PATH]: "not json" },
      ({ dir, ghLog }) => {
        const out = runCli(dir, ghLog, ["--lane", "claude"]);
        expect(out.stdout).not.toContain(INVALID_LINE);
        expect(out.stderr).toContain("next-inputs");
      },
    );
    const dupParent = cliRoadmap();
    if (dupParent.stages[1]) dupParent.stages[1].parent_issue = 900;
    const cycle = cliRoadmap();
    if (cycle.stages[0] && cycle.stages[1]) {
      cycle.stages[0].depends_on = ["S02"];
      cycle.stages[1].depends_on = ["S01"];
    }
    const unknownKey = `${JSON.stringify({ ...cliRoadmap(), extra: 1 })}\n`;
    const variants: Array<[string, string | undefined]> = [
      ["missing file", undefined],
      ["violations (unknown key)", unknownKey],
      ["RM-PARENT-DUP", roadmapJson(dupParent)],
      ["RM-CYCLE", roadmapJson(cycle)],
    ];
    for (const [name, text] of variants) {
      const files: Record<string, string> = { ...SOUND_PROJECT, [SNAPSHOT_PATH]: "not json" };
      if (text !== undefined) files[ROADMAP_PATH] = text;
      withProject(files, ({ dir, ghLog }) => {
        const out = runCli(dir, ghLog, ["--lane", "claude"]);
        expect(lines(out.stdout), name).toEqual([INVALID_LINE]);
        expect(out.status, name).toBe(3);
        expect(out.ghCalls, name).toEqual([]);
      });
    }
  });
});

describe("issue #2111 Red: 取得の層・実ポート・session 配線 (入口名は Green で決まる)", () => {
  async function pendingAdapter(): Promise<never> {
    const inputs = await loadIfPresent<Record<string, unknown>>(INPUTS_PATH, loadInputs);
    expect(Object.keys(inputs).length).toBeGreaterThan(0);
    throw new Error(
      "取得の層の入口名と fake gh の注入方法を L6 が定めていない。Green で入口が決まったらこの body を具体化する",
    );
  }

  it.fails("CANDIDATE-U-RMNEXT-005 (cache replay): a cached input is re-selected with the current lane, marked stale, exit 0", async () => {
    // L7 005 の (1)(2)(4)(5)(6)(7)(8): 有効な cache の形 (schema_version の値と保存構造) は L6 §8 が定めていない。
    // 契約の補足 (別 Issue) と、実装の保存経路を通す fake gh の注入が決まるまで body を具体化できない。
    // それまでこの項目は「常に fail」であり、cache の再生を検査した実績にならない (Green の完了条件に含める)。
    await pendingAdapter();
  });

  it.fails("CANDIDATE-U-RMNEXT-024: snapshot is written atomically from the input, blockedBy paging, 10 second budget", async () => {
    await pendingAdapter();
  });
  it.fails("CANDIDATE-U-RMNEXT-026: session start continues when roadmap next exits 1 / 2 or exceeds 10 seconds", async () => {
    await pendingAdapter();
  });
  it.fails("CANDIDATE-U-RMNEXT-027: real FR-005 / FR-081 ports feed startStatus and members", async () => {
    await pendingAdapter();
  });
  it.fails("CANDIDATE-U-RMNEXT-028: the real formatStallLines output reaches stderr unmodified", async () => {
    await pendingAdapter();
  });
  it.fails("CANDIDATE-U-RMNEXT-031: orphans come from all open issues; members come from deriveStageMembers", async () => {
    await pendingAdapter();
  });
});
