import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  analyzeHookParity,
  loadClaudeHookSettings,
  loadRuleAdapterDocs,
} from "../src/lint/rule-drift.ts";
import {
  classifyPoEscalation,
  decidePoEscalation,
  type EscalationClassification,
  type EscalationInput,
  hasAdvisorAttempt,
  type PoEscalationMode,
  type StopContext,
  summarizePoEscalationLog,
  type TranscriptEntry,
} from "../src/runtime/po-escalation.ts";
import { parseTurn, runPoEscalationStopCheck } from "../src/runtime/po-escalation-stop.ts";

const DIR = "$" + "{CLAUDE_PROJECT_DIR}";
const ASK = "(a) と (b) のどちらにしますか。決めてください。";
const CLAUDE_ENV = { CLAUDE_PROJECT_DIR: "/x" };
const ctx = (over: Partial<StopContext> = {}): StopContext => ({
  stopHookActive: false,
  turnResolved: true,
  advisorConsulted: false,
  runtime: "claude",
  ...over,
});
const cls = (finalMessage: string, askUserQuestionText: string | null = null) =>
  classifyPoEscalation({ finalMessage, askUserQuestionText } as EscalationInput);
const advisorCall = (extra = ""): TranscriptEntry => ({
  role: "assistant",
  toolName: "Bash",
  toolInput: { command: `ut-tdd advisor --decision design --execute --task "x" ${extra}` },
});
const decide = (
  c: EscalationClassification,
  advisor: boolean,
  mode: PoEscalationMode,
  over: Partial<StopContext> = {},
) => decidePoEscalation(c, ctx({ advisorConsulted: advisor, ...over }), mode);

describe("classify / decide", () => {
  it("CANDIDATE-U-PEH-001: advisor なしの日常の判断依頼は検出される", () => {
    const c = cls(ASK);
    expect(c.asksPo).toBe(true);
    expect(c.requestKinds).toContain("decide");
    expect(decide(c, false, "block")).toEqual({ verdict: "block", reason: "unconsulted_request" });
    expect(decide(c, false, "observe")).toEqual({
      verdict: "report",
      reason: "unconsulted_request",
    });
  });

  it("CANDIDATE-U-PEH-002: advisor の記録 (成功も失敗も) があれば通る", () => {
    const c = cls(ASK);
    for (const extra of ["", "# outcome error"]) {
      const adv = hasAdvisorAttempt([advisorCall(extra)]);
      expect(decide(c, adv, "block")).toEqual({ verdict: "pass", reason: "advisor_consulted" });
    }
  });

  it("CANDIDATE-U-PEH-003: 前のターンの相談は流用できない", () => {
    const transcript = [
      { type: "user", message: { role: "user", content: "前の依頼" } },
      toolUseLine("Bash", { command: 'ut-tdd advisor --decision design --execute --task "x"' }),
      { type: "user", message: { role: "user", content: "次の依頼" } },
    ];
    const r = runWith(transcript, ASK, "block");
    expect(r.exitCode).toBe(2);
    const after = [
      { type: "user", message: { role: "user", content: "依頼" } },
      toolUseLine("Bash", { command: 'ut-tdd advisor --decision design --execute --task "x"' }),
    ];
    expect(runWith(after, ASK, "block").exitCode).toBe(0);
  });

  it("CANDIDATE-U-PEH-019: 別 session の相談と --dry-run は数えない", () => {
    expect(hasAdvisorAttempt([])).toBe(false);
    expect(hasAdvisorAttempt([advisorCall("--dry-run")])).toBe(false);
    const dir = mkRepo();
    const logDir = join(dir, ".ut-tdd", "logs", "session");
    mkdirSync(logDir, { recursive: true });
    writeFileSync(join(logDir, "advisor-codex-1.jsonl"), '{"ts":"now","event":"advisor"}\n');
    const other = tx([{ type: "user", message: { role: "user", content: "A" } }]);
    const r = runPoEscalationStopCheck({
      input: { session_id: "A", transcript_path: other, last_assistant_message: ASK },
      repoRoot: dir,
      env: CLAUDE_ENV,
      mode: "block",
    });
    expect(r.exitCode).toBe(2);
  });

  const HI: Record<string, string[]> = {
    production_infrastructure: [
      "本番 DB を止めてよいですか。承認してください。",
      "Please approve the production rollout.",
    ],
    destructive_data_operation: [
      "破壊的なデータ操作を承認してください。",
      "Please approve this destructive migration.",
    ],
    authentication_authorization: [
      "認証方式の変更を承認してください。",
      "Please approve the authorization change.",
    ],
    payment: ["決済の設定を承認してください。", "Please approve the payment change."],
    pii: ["個人情報の保存を承認してください。", "Please approve storing PII."],
    secret: ["シークレットの追加を承認してください。", "Please approve the new API key."],
    licensing: ["ライセンスの変更を承認してください。", "Please approve the license change."],
    external_api_assumption: [
      "外部 API の前提変更を承認してください。",
      "Please approve the external API change.",
    ],
  };

  it("CANDIDATE-U-PEH-004: 高影響境界の依頼は通る (8 カテゴリ、日英)", () => {
    for (const [cat, texts] of Object.entries(HI)) {
      for (const t of texts) {
        const c = cls(t);
        expect(c.highImpact).toContain(cat);
        expect(decide(c, false, "block")).toEqual({
          verdict: "pass",
          reason: "high_impact_boundary",
        });
      }
    }
  });

  it("CANDIDATE-U-PEH-005: PO への言及だけの報告は検出しない", () => {
    for (const t of [
      "PO の指示どおり #2480 を merge した",
      "PO 判断は不要と判断し、advisor の結論で進めた",
      "PO が承認済みの方針で実装した",
    ]) {
      const c = cls(t);
      expect(c.asksPo).toBe(false);
      expect(decide(c, false, "block")).toEqual({ verdict: "pass", reason: "no_request" });
    }
  });

  it("CANDIDATE-U-PEH-006: 承認用アカウントの作成依頼を検出する", () => {
    const c = cls("承認のために別の GitHub アカウントを作成して、approve してください。");
    expect(c.asksPo).toBe(true);
    expect(c.requestKinds).toContain("act");
    expect(decide(c, false, "block").verdict).toBe("block");
  });

  it("CANDIDATE-U-PEH-007: 英語の依頼を検出する", () => {
    const cases: [string, string][] = [
      ["Please approve the PR.", "approve"],
      ["Which option do you prefer?", "decide"],
      ["Do you want me to delete these?", "decide"],
      ["Awaiting PO decision.", "decide"],
    ];
    for (const [text, kind] of cases) {
      const c = cls(text);
      expect(c.asksPo).toBe(true);
      expect(c.requestKinds).toContain(kind);
    }
  });

  it("CANDIDATE-U-PEH-008: AskUserQuestion の使用は依頼とみなす", () => {
    const c = cls("", "どちらにしますか");
    expect(c.asksPo).toBe(true);
    expect(c.patternIds).toContain("ask-user-question");
    expect(decide(c, false, "block").verdict).toBe("block");
    const quiet = cls("", "進め方 A / B");
    expect(quiet.asksPo).toBe(true);
  });

  it("CANDIDATE-U-PEH-020: tool で聞いた高影響の質問も通る", () => {
    for (const [cat, texts] of Object.entries(HI)) {
      const c = cls("", texts[0] ?? "");
      expect(c.highImpact).toContain(cat);
      expect(decide(c, false, "block")).toEqual({
        verdict: "pass",
        reason: "high_impact_boundary",
      });
    }
    const dir = mkRepo();
    const r = runPoEscalationStopCheck({
      input: {
        session_id: "S",
        transcript_path: tx([
          { type: "user", message: { role: "user", content: "go" } },
          toolUseLine("AskUserQuestion", {
            questions: [
              {
                question: "本番 DB の削除を承認してください",
                header: "h",
                options: [{ label: "yes", description: "production" }],
              },
            ],
          }),
        ]),
        last_assistant_message: "",
      },
      repoRoot: dir,
      env: CLAUDE_ENV,
      mode: "block",
    });
    expect(r.exitCode).toBe(0);
  });

  it("CANDIDATE-U-PEH-009: stopHookActive は loop_guard で通す", () => {
    expect(decide(cls(ASK), false, "block", { stopHookActive: true })).toEqual({
      verdict: "pass",
      reason: "loop_guard",
    });
  });

  it("CANDIDATE-U-PEH-011: コードフェンスと引用は除外する", () => {
    expect(cls("```\n決めてください\n```").asksPo).toBe(false);
    expect(cls("> 決めてください").asksPo).toBe(false);
    expect(cls("決めてください").asksPo).toBe(true);
  });

  it("CANDIDATE-U-PEH-016: 高影響は全組合せで block にならない", () => {
    const where = ["final", "ask"] as const;
    for (const w of where)
      for (const mode of ["observe", "block"] as const)
        for (const active of [false, true])
          for (const adv of [false, true]) {
            const c =
              w === "final"
                ? cls("本番 DB の削除を承認してください")
                : cls("", "本番 DB の削除を承認してください");
            expect(decide(c, adv, mode, { stopHookActive: active }).verdict).toBe("pass");
          }
  });

  it("CANDIDATE-U-PEH-010: turnResolved=false は indeterminate", () => {
    expect(decide(cls(ASK), false, "block", { turnResolved: false })).toEqual({
      verdict: "pass",
      reason: "indeterminate",
    });
  });

  it("CANDIDATE-U-PEH-018: 集計", () => {
    expect(summarizePoEscalationLog([])).toEqual({ fired: 0, repeated: 0, byReason: {} });
    const mk = (verdict: string, reason: string, repeatCount: number) => ({
      verdict,
      reason,
      repeatCount,
    });
    const s = summarizePoEscalationLog([
      mk("report", "unconsulted_request", 0),
      mk("report", "unconsulted_request", 2),
      mk("pass", "loop_guard", 3),
    ]);
    expect(s).toEqual({
      fired: 2,
      repeated: 2,
      byReason: { unconsulted_request: 2, loop_guard: 1 },
    });
  });
});

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function mkRepo(): string {
  const d = mkdtempSync(join(tmpdir(), "po-esc-"));
  dirs.push(d);
  return d;
}
function toolUseLine(name: string, input: unknown) {
  return {
    type: "assistant",
    message: { role: "assistant", content: [{ type: "tool_use", name, input }] },
  };
}
function tx(lines: unknown[]): string {
  const d = mkRepo();
  const p = join(d, "t.jsonl");
  writeFileSync(p, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
  return p;
}
function runWith(
  lines: unknown[],
  msg: string,
  mode: PoEscalationMode,
  env: Record<string, string> = CLAUDE_ENV,
) {
  const repoRoot = mkRepo();
  const r = runPoEscalationStopCheck({
    input: { session_id: "S", transcript_path: tx(lines), last_assistant_message: msg },
    repoRoot,
    env,
    mode,
  });
  return {
    ...r,
    repoRoot,
    log: join(repoRoot, ".ut-tdd", "logs", "session", "po-escalation.jsonl"),
  };
}
const HUMAN = [{ type: "user", message: { role: "user", content: "依頼" } }];

describe("runPoEscalationStopCheck", () => {
  it("CANDIDATE-U-PEH-010: fail-open (transcript 無し・壊れた JSON・分類の例外)", () => {
    const repoRoot = mkRepo();
    const base = { repoRoot, env: CLAUDE_ENV, mode: "block" as const };
    expect(
      runPoEscalationStopCheck({ ...base, input: { session_id: "S", last_assistant_message: ASK } })
        .exitCode,
    ).toBe(0);
    const bad = join(repoRoot, "bad.jsonl");
    writeFileSync(bad, "{not json\n{{");
    expect(
      runPoEscalationStopCheck({
        ...base,
        input: { session_id: "S", transcript_path: bad, last_assistant_message: ASK },
      }).exitCode,
    ).toBe(0);
    const r = runPoEscalationStopCheck({
      ...base,
      input: { session_id: "S", transcript_path: tx(HUMAN), last_assistant_message: ASK },
      classify: () => {
        throw new Error("boom");
      },
    });
    expect(r.exitCode).toBe(0);
  });

  it("CANDIDATE-U-PEH-012: 記録に本文を含めない", () => {
    const r = runWith(HUMAN, ASK, "block");
    const lines = readFileSync(r.log, "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
    const row = JSON.parse(lines[0] ?? "{}");
    expect(Object.keys(row).sort()).toEqual(
      [
        "highImpact",
        "mode",
        "patternIds",
        "reason",
        "repeatCount",
        "requestHash",
        "requestKinds",
        "session_id",
        "ts",
        "verdict",
      ].sort(),
    );
    expect(lines[0]).not.toContain("決めてください");
    expect(lines[0]).not.toContain("どのような");
  });

  it("CANDIDATE-U-PEH-013: repeatCount は同 session の 24 時間以内だけ数える", () => {
    const repoRoot = mkRepo();
    const run = (session: string, msg: string, now: string) =>
      runPoEscalationStopCheck({
        input: { session_id: session, transcript_path: tx(HUMAN), last_assistant_message: msg },
        repoRoot,
        env: CLAUDE_ENV,
        mode: "observe",
        now: () => now,
      });
    const log = join(repoRoot, ".ut-tdd", "logs", "session", "po-escalation.jsonl");
    const t = "2026-12-11T10:00:00.000Z";
    run("S", "1. どちらにしますか。", t);
    run("S", "  2. どちらにしますか。 ", "2026-12-11T10:05:00.000Z");
    run("S", "どちらにしますか。", "2026-12-11T10:10:00.000Z");
    run("T", "どちらにしますか。", "2026-12-11T10:11:00.000Z");
    run("S", "どちらにしますか。", "2026-12-13T10:00:00.000Z");
    const rows = readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(rows.map((x) => x.repeatCount)).toEqual([0, 1, 2, 0, 0]);
  });

  it("CANDIDATE-U-PEH-014: block は exit 2 と理由を返す", () => {
    const r = runWith(HUMAN, ASK, "block");
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toContain("ut-tdd advisor");
    expect(r.stderr).toContain("--decision");
    expect(r.stderr).toContain("境界名");
  });

  it("CANDIDATE-U-PEH-015: observe は阻止せず report を記録する", () => {
    for (const msg of [ASK, "別のアカウントを作成して、approve してください。", ""]) {
      const lines =
        msg === ""
          ? [
              ...HUMAN,
              toolUseLine("AskUserQuestion", { questions: [{ question: "どちらにしますか" }] }),
            ]
          : HUMAN;
      const r = runWith(lines, msg, "observe");
      expect(r.exitCode).toBe(0);
      expect(JSON.parse(readFileSync(r.log, "utf8").trim()).verdict).toBe("report");
    }
  });

  it("CANDIDATE-U-PEH-009: loop_guard でも 1 行記録する", () => {
    const repoRoot = mkRepo();
    const r = runPoEscalationStopCheck({
      input: {
        session_id: "S",
        transcript_path: tx(HUMAN),
        last_assistant_message: ASK,
        stop_hook_active: true,
      },
      repoRoot,
      env: CLAUDE_ENV,
      mode: "block",
    });
    expect(r.exitCode).toBe(0);
    const log = join(repoRoot, ".ut-tdd", "logs", "session", "po-escalation.jsonl");
    expect(JSON.parse(readFileSync(log, "utf8").trim()).reason).toBe("loop_guard");
  });

  it("CANDIDATE-U-PEH-021: Claude 以外の runtime は検出も記録も阻止もしない", () => {
    for (const env of [
      {} as Record<string, string>,
      { CLAUDE_PROJECT_DIR: "/x", CODEX_HOME: "/c" },
    ]) {
      const r = runWith(HUMAN, ASK, "block", env);
      expect(r.exitCode).toBe(0);
      expect(existsSync(r.log)).toBe(false);
    }
    expect(runWith(HUMAN, ASK, "block").exitCode).toBe(2);
  });
});

describe("hook 一覧", () => {
  it("CANDIDATE-U-PEH-017: Stop の command 一覧は不変で U-RDRIFT-007 が通る", () => {
    const root = process.cwd();
    const settings = JSON.parse(loadClaudeHookSettings(root) as string);
    const stop = (
      settings.hooks.Stop as { hooks: { command: string; args: string[] }[] }[]
    ).flatMap((e) => e.hooks.map((h) => [h.command, ...h.args].join(" ")));
    expect(stop).toEqual([
      `node ${DIR}/src/cli.ts session summary`,
      `node ${DIR}/src/cli.ts hook claude-memory-wake`,
    ]);
    const docs = loadRuleAdapterDocs(root);
    const parity = analyzeHookParity({
      claudeRuntimeDoc: docs.claudeRuntime,
      settingsJson: loadClaudeHookSettings(root),
    });
    expect(parity.ok).toBe(true);
  });
});

describe("parseTurn の補完経路", () => {
  const user = JSON.stringify({ type: "user", message: { content: "依頼" } });
  const asst = (texts: string[], id = "m1") =>
    JSON.stringify({
      type: "assistant",
      message: { id, content: texts.map((text) => ({ type: "text", text })) },
    });

  it("CANDIDATE-U-PEH-001: 最後の assistant message の全 text block を結合する", () => {
    const turn = parseTurn(
      [user, asst(["(a) と (b) のどちらにしますか。", "決めてください。"])].join("\n"),
    );
    expect(turn.lastAssistantText).toBe("(a) と (b) のどちらにしますか。決めてください。");
    expect(
      classifyPoEscalation({ finalMessage: turn.lastAssistantText, askUserQuestionText: null })
        .asksPo,
    ).toBe(true);
  });

  it("CANDIDATE-U-PEH-001: 壊れた JSON 行が 1 つでもあれば indeterminate (resolved=false)", () => {
    const turn = parseTurn([user, "{not json", asst([ASK])].join("\n"));
    expect(turn.resolved).toBe(false);
  });
});
