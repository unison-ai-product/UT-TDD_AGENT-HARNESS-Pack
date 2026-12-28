import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { findStaleModelIdLiterals } from "../src/lint/model-id-doc-drift.ts";
import { normalizeModelFamily } from "../src/runtime/agent-guard.ts";
import {
  CLAUDE_MODEL_FAMILY_CATALOG,
  GENERIC_SUBAGENT_TYPES,
} from "../src/runtime/agent-guard-policy.ts";
import { modelProviderFromId } from "../src/schema/index.ts";
import { modelOverrideSchema } from "../src/schema/team.ts";
import { BUILTIN_GITHUB_TEMPLATES } from "../src/setup/templates.ts";
import { resolveDesignRoot } from "../src/shared/design-root.ts";
import { buildAdvisorDecision } from "../src/team/advisor-policy.ts";
import { authorModelDenial } from "../src/team/author-model.ts";
import { canonicalModelId } from "../src/team/canonical-model-id.ts";
import {
  advisorHeavyUseRecommended,
  escalateShallowResponse,
  isReviewFloorModel,
  MODEL_IDS,
  REVIEW_LANE_MODELS,
} from "../src/team/model-policy.ts";
import { reviewerTierAtLeastAuthor } from "../src/team/reviewer-tier.ts";

// PLAN-L7-256: real-repo regression for model ID SSoT drift.
// loadTemplates prefers disk templates over built-ins, so both sources must stay aligned.
//
// Execution path (PLAN-L7-421 test-hygiene-live-tree-fence): every test file in this repo
// runs under `dev/tests/global-setup.ts`, which fail-closes unless UT_TDD_TEST_EXECUTION_ROOT /
// UT_TDD_TEST_FENCE_ROOT / UT_TDD_HEAD_SNAPSHOT_ROOT are set. There is no per-file opt-out.
// - Canonical (post-commit, whole suite validates the committed HEAD tree):
//     bun run test -- dev/tests/model-id-ssot-drift.test.ts
//   (dev/scripts/run-vitest-snapshot.ts clones the current git HEAD commit; it does NOT see
//   uncommitted working-tree changes — this is the documented "HEAD-clone footgun".)
// - Local pre-commit verification against the live working tree (bash / git-bash only).
//   `./support/workspace-roots.ts` rejects UT_TDD_HEAD_SNAPSHOT_ROOT === process.cwd()
//   by design (it must be an independent detached read root, not the live execution root),
//   so a single shared root for all three env vars is NOT a valid bypass — it only appeared
//   to pass in some shells because of a POSIX-vs-Windows path string mismatch, not because
//   the roots were genuinely distinct. Use a real second directory (only `.claude/` and
//   `docs/` are read via this test file's `repoRoot`):
//     DEST="$(mktemp -d)" && mkdir -p "$DEST/.claude" "$DEST/docs" \
//       && cp -r .claude/. "$DEST/.claude/" && cp -r docs/. "$DEST/docs/" \
//       && UT_TDD_TEST_EXECUTION_ROOT="$(pwd)" UT_TDD_TEST_FENCE_ROOT="$(pwd)" \
//          UT_TDD_HEAD_SNAPSHOT_ROOT="$DEST" \
//          bunx vitest run dev/tests/model-id-ssot-drift.test.ts
import { headSnapshotRoot } from "./support/workspace-roots.ts";

const repoRoot = headSnapshotRoot();
// PLAN-RECOVERY-12 (issue #85): これらは L6 function-spec.md の model routing addendum に
// 実際に残留していた stale literal (gpt-5.5 / claude-sonnet-4-6 / gpt-5.4)。現行 doc からは
// 是正済みだが、負例 regression 用の fixture corpus として保持する。
const KNOWN_STALE_LITERALS = ["gpt-5.5", "claude-sonnet-4-6", "gpt-5.4"];

describe("U-MODELID-SSOT: model ID single source of truth", () => {
  it("(a) .claude/agents definitions no longer exist (U-AGBOUND-028 owns the absence check)", () => {
    expect(existsSync(join(repoRoot, ".claude", "agents"))).toBe(false);
  });

  it("(b) docs/templates/adapter mirror matches BUILTIN_GITHUB_TEMPLATES", () => {
    const mismatches: string[] = [];
    for (const [name, content] of Object.entries(BUILTIN_GITHUB_TEMPLATES)) {
      if (!name.startsWith("adapter/")) continue;
      const diskPath = join(repoRoot, "docs", "templates", name);
      let disk: string;
      try {
        disk = readFileSync(diskPath, "utf8");
      } catch {
        mismatches.push(`${name}: mirror file missing`);
        continue;
      }
      if (disk.replaceAll("\r\n", "\n") !== content.replaceAll("\r\n", "\n")) {
        mismatches.push(`${name}: mirror content diverged from builtin`);
      }
    }
    expect(mismatches).toEqual([]);
  });

  it("(d) .claude/CLAUDE.md allowlist doc matches GENERIC_SUBAGENT_TYPES", () => {
    const docPath = join(repoRoot, ".claude", "CLAUDE.md");
    if (!existsSync(docPath)) {
      // Clean Pack artifacts intentionally omit the source-local Claude runtime policy.
      expect(docPath.includes(".claude")).toBe(true);
      return;
    }
    const text = readFileSync(docPath, "utf8");
    const section = text.match(/^Allowlist:\n\n((?:- `[^`]+`\n)+)/m);
    expect(section, "Allowlist bullet section missing in .claude/CLAUDE.md").not.toBeNull();
    const documented = new Set(
      [...(section as RegExpMatchArray)[1].matchAll(/- `([^`]+)`/g)].map((m) => m[1]),
    );
    const missingInDoc = [...GENERIC_SUBAGENT_TYPES].filter((name) => !documented.has(name)).sort();
    const extraInDoc = [...documented].filter((name) => !GENERIC_SUBAGENT_TYPES.has(name)).sort();
    expect({ missingInDoc, extraInDoc }).toEqual({ missingInDoc: [], extraInDoc: [] });
  });

  it("(e) MODEL_IDS.claude values normalize to their catalog family", () => {
    for (const [family, modelId] of Object.entries(MODEL_IDS.claude)) {
      expect(normalizeModelFamily(modelId), modelId).toBe(family);
    }
  });

  it("(f) runtime-layer CLAUDE_MODEL_FAMILY_CATALOG mirrors MODEL_IDS.claude (module-boundary duplicate)", () => {
    expect({ ...CLAUDE_MODEL_FAMILY_CATALOG }).toEqual({ ...MODEL_IDS.claude });
  });

  it("(g) L6 function-spec.md model routing addendum carries no stale model-id literal", () => {
    // L6 の root は旧配置と移動後の両方を既存 resolver で解決する (#2876)。
    const docPath = join(
      repoRoot,
      resolveDesignRoot(repoRoot),
      "L6-function-design",
      "function-spec.md",
    );
    const text = readFileSync(docPath, "utf8");
    const result = findStaleModelIdLiterals(text);
    expect(result.offenders).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it("(h) negative regression: findStaleModelIdLiterals flags reintroduced stale literals (real-repo fixture, PLAN-L7-256 gate extension)", () => {
    // real-repo regression: this proves the detector itself catches the exact stale
    // literals that were previously found in dev/docs/design/harness/L6-function-design/
    // function-spec.md (issue #85), rather than only asserting the current doc is clean.
    const injected = `ティア表: T0 = {claude: claude-opus-4-8, codex: gpt-5.5}, T1 = {claude: claude-sonnet-4-6, codex: gpt-5.4}`;
    const result = findStaleModelIdLiterals(injected);
    expect(result.ok).toBe(false);
    for (const literal of KNOWN_STALE_LITERALS) {
      expect(result.offenders).toContain(literal);
    }
    // 現行 catalog 値であっても doc に生 literal を再導入すれば SSoT が二重化する。
    // 「現在は一致する」ことを clean とみなさず、symbol 参照だけを許可する。
    const currentRawLiterals = `T0 = {claude: claude-opus-4-8, codex: gpt-5.6-sol}`;
    const currentResult = findStaleModelIdLiterals(currentRawLiterals);
    expect(currentResult.ok).toBe(false);
    expect(currentResult.offenders).toEqual(["claude-opus-4-8", "gpt-5.6-sol"]);

    const symbolic = `T0 = {claude: MODEL_IDS.claude.opus, codex: MODEL_IDS.codex.frontier}`;
    expect(findStaleModelIdLiterals(symbolic).ok).toBe(true);
  });

  it("CANDIDATE-U-MODELALIAS-001: Claude の選定値は世代を持たない family の alias", () => {
    const aliases = { fable: "fable", opus: "opus", sonnet: "sonnet", haiku: "haiku" };
    expect({ ...MODEL_IDS.claude }).toEqual(aliases);
    expect({ ...CLAUDE_MODEL_FAMILY_CATALOG }).toEqual(aliases);
    expect(REVIEW_LANE_MODELS["blind-review"].claude).toBe("opus");
  });

  it("CANDIDATE-U-MODELALIAS-002: live な指定箇所に版付きの Claude ID が無い", () => {
    // 価格表・記録の検証定数・過去の literal を説明するコメントは指定値ではない。
    const excluded = new Set([
      "src/state-db/token-tracker.ts",
      "src/memory/curation-ledger.ts",
      "src/lint/model-id-doc-drift.ts",
    ]);
    const under = (dir: string): string[] =>
      existsSync(join(repoRoot, dir))
        ? readdirSync(join(repoRoot, dir), { recursive: true, encoding: "utf8" })
            .map((name) => `${dir}/${name.replaceAll("\\", "/")}`)
            .filter((name) => /\.(ts|mjs|md|json)$/.test(name))
        : [];
    const files = [
      ...["src", "dev/scripts", "docs/templates/adapter", ".claude/hooks"].flatMap(under),
      ...["CLAUDE.md", "AGENTS.md", ".claude/CLAUDE.md", ".claude/settings.json"],
      ...under("docs/governance").filter((path) =>
        /^docs\/governance\/operating-rules-[^/]+\.md$/.test(path),
      ),
    ].filter((path) => !excluded.has(path) && existsSync(join(repoRoot, path)));
    expect(files).toContain("src/team/model-policy.ts");
    const offenders = files.filter((path) =>
      /claude-(fable|opus|sonnet|haiku)-\d/.test(readFileSync(join(repoRoot, path), "utf8")),
    );
    expect(offenders).toEqual([]);
  });

  it("CANDIDATE-U-MODELALIAS-003: alias と版付き ID は同じ tier になり、未知は拒否する", () => {
    const resultOf = (model: string) => ({
      floor: isReviewFloorModel("claude", model),
      denial: authorModelDenial("claude", model),
      reviewerOk: reviewerTierAtLeastAuthor(model, MODEL_IDS.codex.frontier),
      next: escalateShallowResponse({ model, currentEffort: "high" }),
      heavy: advisorHeavyUseRecommended({
        provider: "claude",
        phase: "design",
        currentModel: model,
      }),
    });
    for (const family of Object.keys(MODEL_IDS.claude)) {
      for (const version of ["5-2", "5-5", "5-6", "7", "6-1-20270101"]) {
        const id = `claude-${family}-${version}`;
        expect(resultOf(id), id).toEqual(resultOf(family));
      }
    }
    for (const id of [
      "claude-opus",
      "claude-opus-next",
      "claude-opus-5-6-mini",
      "claude-opus-5-6[1m]",
      "claude-mythos-5",
      "gpt-opus-5",
      "toString",
    ]) {
      expect(isReviewFloorModel("claude", id), id).toBe(false);
      expect(authorModelDenial("claude", id), id).toBe("review_author_model_unknown");
    }
    for (const id of ["gpt-6.1-sol", "gpt-6-luna"]) {
      expect(canonicalModelId(id), id).toBe(id);
      expect(authorModelDenial("codex", id), id).toBeUndefined();
      expect(authorModelDenial("claude", id), id).toBe("review_author_model_family_mismatch");
    }
    expect(isReviewFloorModel("codex", "gpt-6.1-sol")).toBe(true);
    expect(isReviewFloorModel("codex", "gpt-6-luna")).toBe(false);
  });

  it("CANDIDATE-U-MODELALIAS-004: fable の alias は provider 判定・team schema・advisor で使える", () => {
    expect(modelProviderFromId("fable")).toBe("claude");
    expect(modelOverrideSchema.safeParse("fable").success).toBe(true);
    const decision = buildAdvisorDecision({
      task: "設計方式の相談",
      mode: "claude-only",
      decisionKind: "design",
    });
    expect(decision.model).toBe("fable");
  });
});
