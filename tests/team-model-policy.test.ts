import { describe, expect, it } from "vitest";
import { buildAdvisorDecision } from "../src/team/advisor-policy.ts";
import {
  inferTaskDifficulty,
  inferTaskIntent,
  MODEL_IDS,
  selectTeamModel,
} from "../src/team/model-policy.ts";

describe("team model policy", () => {
  it("pins Claude family aliases and the approved Codex model IDs", () => {
    expect(MODEL_IDS.claude).toEqual({
      fable: "fable",
      opus: "opus",
      sonnet: "sonnet",
      haiku: "haiku",
    });
    expect(MODEL_IDS.codex).toEqual({
      frontier: "sol",
      worker: "luna",
      luna: "luna",
      spark: "luna",
      mini: "luna",
      codex: "luna",
      escalation: "astra",
    });
  });

  it("infers critical difficulty from high-risk task terms", () => {
    expect(inferTaskDifficulty({ task: "DB schema migration for production auth" })).toEqual({
      difficulty: "critical",
      source: "inferred",
    });
  });

  it("uses mini at ladder-base high effort for trivial doc patches (effort ladder, PO rule 2026-07-28)", () => {
    const selection = selectTeamModel({
      provider: "codex",
      role: "docs",
      engine: "codex-pg",
      task: "README typo",
    });

    expect(selection).toMatchObject({
      difficulty: "trivial",
      model_family: "fast",
      model: MODEL_IDS.codex.mini,
      // mini は base=high (改定前は xhigh)。共有IDの浅さはeffort追加でなくSolへ上げる。
      reasoning_effort: "middle",
      task_intent: "docs",
    });
  });

  it("uses frontier model at ladder-base low effort for critical codex review work", () => {
    const selection = selectTeamModel({
      provider: "codex",
      role: "qa",
      engine: "codex-tl",
      task: "review production security migration",
    });

    expect(selection).toMatchObject({
      difficulty: "critical",
      model_family: "frontier",
      // frontier = T0 最上位。tier-router TIER_TABLE.T0.codex と整合。
      model: MODEL_IDS.codex.frontier,
      // Sol は基準 low (effort ladder、PO rule 2026-07-14)。浅い時は middle へ引き上げ。
      reasoning_effort: "middle",
      task_intent: "review",
    });
  });

  it("keeps explicit Claude engine family instead of escalating pmo-sonnet to opus", () => {
    const selection = selectTeamModel({
      provider: "claude",
      role: "tl",
      engine: "pmo-sonnet",
      task: "production security migration",
    });

    expect(selection.model_family).toBe("frontier");
    expect(selection.model).toBe(MODEL_IDS.claude.sonnet);
    expect(selection.model_source).toBe("engine");
    // Sonnet は基準 middle (effort ladder、PO rule 2026-07-14)。浅い時は high へ引き上げ。
    expect(selection.reasoning_effort).toBe("middle");
  });

  it("maps docs, research, UI/UX, and implementation intent to the requested effort defaults", () => {
    expect(inferTaskIntent({ role: "docs", task: "update governance docs" })).toBe("docs");
    expect(inferTaskIntent({ task: "research public SDK sources" })).toBe("research");
    expect(inferTaskIntent({ role: "uiux", task: "screen visual design" })).toBe("uiux");
    expect(inferTaskIntent({ role: "se", task: "implement setup wrapper" })).toBe("implementation");

    expect(
      selectTeamModel({
        provider: "claude",
        role: "uiux",
        engine: "pmo-sonnet",
        task: "screen visual design",
      }),
    ).toMatchObject({
      model: MODEL_IDS.claude.sonnet,
      reasoning_effort: "xhigh",
      task_intent: "uiux",
    });
    // 実装は luna へ解決され effort=high 基準 (PO rule 2026-07-14)。
    expect(
      selectTeamModel({
        provider: "codex",
        role: "se",
        engine: "codex-se",
        task: "implement setup wrapper",
      }),
    ).toMatchObject({ model: MODEL_IDS.codex.luna, reasoning_effort: "middle" });
  });

  it("honors explicit difficulty, model, and effort overrides", () => {
    const selection = selectTeamModel({
      provider: "codex",
      role: "se",
      engine: "codex-se",
      task: "implement",
      difficulty: "simple",
      model: "gpt-custom",
      effort: "xhigh",
    });

    expect(selection).toMatchObject({
      difficulty: "simple",
      difficulty_source: "explicit",
      model: "gpt-custom",
      model_source: "explicit",
      reasoning_effort: "xhigh",
      effort_source: "explicit",
    });
  });

  it("routes sonnet design decisions to fable with a sol fallback (PO rule 2026-07-29)", () => {
    const claude = buildAdvisorDecision({
      task: "review whether the release gate is safe to close",
      mode: "hybrid",
      decisionKind: "design",
      currentModel: MODEL_IDS.claude.sonnet,
    });

    expect(claude).toMatchObject({
      provider: "claude",
      model: MODEL_IDS.claude.fable,
      effort: "middle",
      consultation_mode: "consult",
      decision_kind: "design",
      decision_kind_source: "explicit",
      current_model_lower_than_advisor: true,
      adapterPlan: {
        provider: "claude",
        model: MODEL_IDS.claude.fable,
        dry_run: true,
      },
      fallback: {
        provider: "codex",
        model: MODEL_IDS.codex.frontier,
        effort: "middle",
        consultation_mode: "consult",
      },
    });
    expect(claude.adapterPlan.stdin).toContain("upper-model advisor");
  });

  it("routes opus design decisions to adversarial fable with a sol fallback", () => {
    const decision = buildAdvisorDecision({
      task: "decide the architecture split for the projection layer",
      mode: "hybrid",
      decisionKind: "design",
      currentModel: MODEL_IDS.claude.opus,
    });

    expect(decision).toMatchObject({
      provider: "claude",
      model: MODEL_IDS.claude.fable,
      effort: "middle",
      consultation_mode: "adversarial",
      fallback: {
        provider: "codex",
        model: MODEL_IDS.codex.frontier,
        effort: "middle",
        consultation_mode: "adversarial",
      },
    });
    expect(decision.adapterPlan.stdin).toContain("adversarial verifier");
  });

  it("routes implementation decisions to the codex frontier model", () => {
    const sonnet = buildAdvisorDecision({
      task: "implement the retry logic in src",
      mode: "hybrid",
      currentModel: MODEL_IDS.claude.sonnet,
    });
    expect(sonnet).toMatchObject({
      provider: "codex",
      model: MODEL_IDS.codex.frontier,
      effort: "middle",
      consultation_mode: "consult",
      decision_kind: "implementation",
      decision_kind_source: "inferred",
    });
    expect(sonnet.fallback).toMatchObject({
      provider: "claude",
      model: MODEL_IDS.claude.fable,
    });

    const opus = buildAdvisorDecision({
      task: "implement the retry logic in src",
      mode: "hybrid",
      currentModel: MODEL_IDS.claude.opus,
    });
    expect(opus).toMatchObject({
      provider: "codex",
      model: MODEL_IDS.codex.frontier,
      effort: "middle",
      consultation_mode: "adversarial",
    });
    expect(opus.adapterPlan.stdin).toContain("adversarial verifier");
  });

  it("builds executable codex advisor plans in codex-only mode", () => {
    const codex = buildAdvisorDecision({
      task: "advise on uncertain implementation close",
      mode: "codex-only",
      execute: true,
      resolvedModel: "gpt-6.2-sol",
    });

    expect(codex).toMatchObject({
      provider: "codex",
      model: MODEL_IDS.codex.frontier,
      effort: "middle",
      consultation_mode: "consult",
      adapterPlan: {
        provider: "codex",
        model: "gpt-6.2-sol",
        dry_run: false,
      },
    });
    // Sol advisor はモデル標準 effort=middle を argv へ実注入する。
    expect(codex.adapterPlan.args).toEqual([
      "exec",
      "-m",
      "gpt-6.2-sol",
      "-c",
      "model_reasoning_effort=medium",
      "-",
    ]);
    expect(codex.fallback).toBeUndefined();
  });

  it("omits the codex fallback in claude-only mode", () => {
    const decision = buildAdvisorDecision({
      task: "review whether the release gate is safe to close",
      mode: "claude-only",
      decisionKind: "design",
      currentModel: MODEL_IDS.claude.sonnet,
    });
    expect(decision).toMatchObject({
      provider: "claude",
      model: MODEL_IDS.claude.fable,
    });
    expect(decision.fallback).toBeUndefined();
  });

  it("treats older sonnet and haiku generations as lower than the advisor family", () => {
    for (const currentModel of ["claude-sonnet-4-6", "claude-haiku-4-5-20251001"]) {
      expect(
        buildAdvisorDecision({
          task: "review whether the release gate is safe to close",
          mode: "hybrid",
          decisionKind: "design",
          currentModel,
        }),
      ).toMatchObject({
        // design は Fable 一次 (PO 2026-07-29)。旧世代 sonnet / haiku は
        // 世代を問わず advisor family より下位と判定される。
        provider: "claude",
        model: MODEL_IDS.claude.fable,
        current_model_lower_than_advisor: true,
      });
    }
  });
});
