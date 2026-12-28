import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildAdapterPlan } from "../src/runtime/adapter.ts";
import { resolveCodexLaunchModel } from "../src/runtime/codex-model/launch.ts";
import { CODEX_SERIES_ALIASES } from "../src/schema/index.ts";
import { modelOverrideSchema } from "../src/schema/team.ts";
import { CODEX_MODEL_SERIES_NAMES } from "../src/shared/codex-model-series.ts";
import { authorModelDenial } from "../src/team/author-model.ts";
import { resolveDelegationRouting } from "../src/team/delegation-routing.ts";
import {
  escalateShallowResponse,
  isReviewFloorModel,
  MODEL_IDS,
} from "../src/team/model-policy.ts";
import { reviewerTierAtLeastAuthor, selectReviewerModel } from "../src/team/reviewer-tier.ts";
import {
  bundledOutput,
  DAY_MS,
  LIST_A,
  memoryPorts,
  recordOf,
  refreshedOutput,
} from "./support/codex-model-fixture.ts";

const repoRoot = process.cwd();
const ports = (extra: readonly { slug: string; visibility: string }[] = []) =>
  memoryPorts({ outputs: [refreshedOutput([...LIST_A, ...extra])] });
const modelOf = (requested: string, p = ports()) => {
  const result = resolveCodexLaunchModel(requested, repoRoot, p);
  return result.ok ? result.model : result.message;
};

describe("U-CXSER: CLI の起動経路の解決 (#2939)", () => {
  it("CANDIDATE-U-CXSER-014: 系列名も世代付き ID も系列の最新へ解決する", () => {
    for (const requested of ["sol", "gpt-6.1-sol", "gpt-6.2-sol"]) {
      expect(modelOf(requested), requested).toBe("gpt-6.2-sol");
    }
    expect(modelOf("gpt-reserve")).toContain("codex_model_series_unknown");
  });

  it("CANDIDATE-U-CXSER-006: 確かめられないときは、最後に refreshed で解決した時刻を出力する", () => {
    const record = recordOf("gpt-6.2-sol", DAY_MS);
    const result = resolveCodexLaunchModel(
      "sol",
      repoRoot,
      memoryPorts({ outputs: [bundledOutput()], gui: { sol: record } }),
    );
    expect(result.ok && result.audit).toContain(
      `source=unverified last_refreshed=${record.resolvedAt}`,
    );
  });

  it("CANDIDATE-U-CXSER-017: terra の著者記録は有効で、reviewer は Opus になる", () => {
    for (const model of ["terra", "gpt-6.1-terra"]) {
      expect(authorModelDenial("codex", model), model).toBeUndefined();
      expect(selectReviewerModel("codex", model), model).toBe("opus");
      expect(isReviewFloorModel("codex", model), model).toBe(false);
    }
  });

  it("一覧に新しい世代が増えると、code を変えずにそれを選ぶ", () => {
    const newer = ports([{ slug: "gpt-7-sol", visibility: "list" }]);
    expect(modelOf(MODEL_IDS.codex.frontier, newer)).toBe("gpt-7-sol");
  });

  it("選択値は系列名で、判断ゲートの routing は系列名を返す", () => {
    expect(MODEL_IDS.codex.frontier).toBe("sol");
    expect(MODEL_IDS.codex.worker).toBe("luna");
    const routing = resolveDelegationRouting({
      provider: "codex",
      role: "blind-reviewer",
      task: "t",
    });
    expect(routing.ok && routing.model).toBe("sol");
    expect(modelOverrideSchema.safeParse("sol").success).toBe(true);
    expect([...CODEX_SERIES_ALIASES]).toEqual([...CODEX_MODEL_SERIES_NAMES]);
  });

  it("CANDIDATE-U-CXSER-012: 解決結果の無い codex の execute は起動できない", () => {
    for (const model of ["sol", "gpt-6.1-sol", "gpt-6.2-sol", undefined]) {
      const plan = buildAdapterPlan(
        { provider: "codex", role: "se", task: "t", model, execute: true },
        "codex-only",
      );
      expect(plan.available, String(model)).toBe(false);
      expect(plan.messages).toContain("codex_model_unresolved");
    }
    const resolved = buildAdapterPlan(
      {
        provider: "codex",
        role: "se",
        task: "t",
        model: "sol",
        resolvedModel: "gpt-6.2-sol",
        execute: true,
      },
      "codex-only",
    );
    expect(resolved.model).toBe("gpt-6.2-sol");
    expect(resolved.args).toContain("gpt-6.2-sol");
    expect(resolved.args).not.toContain("sol");
  });

  it("CANDIDATE-U-CXSER-015: 過去と新しい世代の ID は系列で有効", () => {
    for (const model of ["gpt-5.6-sol", "gpt-6.1-sol", "gpt-6.2-sol"]) {
      expect(isReviewFloorModel("codex", model), model).toBe(true);
      expect(authorModelDenial("codex", model), model).toBeUndefined();
      expect(reviewerTierAtLeastAuthor("opus", model), model).toBe(true);
    }
    expect(isReviewFloorModel("codex", "gpt-6-luna")).toBe(false);
    expect(authorModelDenial("codex", "gpt-reserve")).toBe("review_author_model_unknown");
  });

  it("CANDIDATE-U-CXSER-017: astra の成果物を下位の reviewer に回さない", () => {
    expect(selectReviewerModel("codex", "gpt-6.2-astra")).toBeUndefined();
    expect(selectReviewerModel("claude", "fable")).toBe("sol");
  });

  it("CANDIDATE-U-CXSER-018: 既定はすべて middle、次は high、その次は上位モデルの middle", () => {
    const next: Record<string, string | null> = {
      astra: null,
      sol: "astra",
      terra: "sol",
      luna: "sol",
      fable: "sol",
      opus: "sol",
      sonnet: "opus",
      haiku: "sonnet",
    };
    for (const [model, target] of Object.entries(next)) {
      expect(escalateShallowResponse({ model, currentEffort: "middle" }), model).toEqual({
        model,
        effort: "high",
      });
      expect(escalateShallowResponse({ model, currentEffort: "high" }), model).toEqual(
        target ? { model: target, effort: "middle" } : null,
      );
    }
  });

  // 011、013、016、019 は codex-launch-model-records.test.ts。
  it("CANDIDATE-U-CXSER-020: 選択箇所に世代を固定した ID が無い", () => {
    const under = (dir: string): string[] =>
      readdirSync(join(repoRoot, dir), { recursive: true, encoding: "utf8" })
        .map((name) => `${dir}/${name.replaceAll("\\", "/")}`)
        .filter((name) => /\.(ts|md|json)$/.test(name));
    const files = [
      ...["src/team", "src/task", "docs/templates/adapter"].flatMap(under),
      "src/setup/templates.ts",
      "src/memory/curation-ledger.ts",
      "src/shared/codex-model-series.ts",
      "CLAUDE.md",
      "AGENTS.md",
      ...under("docs/governance").filter((path) => /\/operating-rules-[^/]+\.md$/.test(path)),
    ];
    const pinned = /gpt-\d+(?:\.\d+)*-(?:astra|sol|terra|luna)\b/;
    expect(pinned.test("gpt-6.2-sol")).toBe(true);
    expect(files.filter((path) => pinned.test(readFileSync(join(repoRoot, path), "utf8")))).toEqual(
      [],
    );
  });
});
