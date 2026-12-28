import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { executeAdapterPlanForCli } from "../src/cli/delegation.ts";
import {
  buildBlindReviewPacket,
  buildBlindReviewPacketForReviewer,
} from "../src/feedback/blind-review-packet.ts";
import { resolveRepositoryRoot } from "../src/feedback/repository-root.ts";
import { reviewerAdmissionDenial } from "../src/feedback/review-admission-check.ts";
import {
  issueReviewRequest,
  projectReviewVerdict,
  type ReviewAttestation,
} from "../src/feedback/review-attestation.ts";
import {
  resolvePrivateMemoryStore,
  reviewMemoryNamespaceDenial,
} from "../src/feedback/review-context-namespace.ts";
import {
  beginReviewAttempt,
  REVIEW_VERDICT_SCHEMA_VERSION,
} from "../src/feedback/review-verdict-custody.ts";
import { buildAdapterPlan } from "../src/runtime/adapter.ts";
import { claudeProjectSlug } from "../src/state-db/token-tracker.ts";
import { MODEL_IDS } from "../src/team/model-policy.ts";
import { useFakeProviderBins } from "./support/review-home-fixture.ts";

// 契約: dev/docs/design/harness/L6-function-design/self-review-denial.md (Issue #2480)
// oracle: dev/docs/test-design/harness/L7-unit/L7-self-review-denial-test-design.md

const HEAD = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
const PACKET = { diff: "diff --git a/x b/x", oracle: "oracle text", exactHead: HEAD };

describe("(a) blind 入口は拒否される宛先の packet を生成しない", () => {
  const sameFamily = {
    packet: PACKET,
    authorFamily: "claude" as const,
    provider: "claude" as const,
    model: MODEL_IDS.claude.sonnet,
  };

  it("CANDIDATE-U-SRDEN-001: 同 family 宛ては本文を持たず、入力が不正でも拒否が先", () => {
    const denied = buildBlindReviewPacketForReviewer(sameFamily);
    expect(denied).toEqual({ ok: false, reasons: ["same_family_reviewer_denied"] });
    expect(JSON.stringify(denied)).not.toContain("oracle text");
    expect(buildBlindReviewPacketForReviewer({ ...sameFamily, packet: { diff: "d" } })).toEqual({
      ok: false,
      reasons: ["same_family_reviewer_denied"],
    });
  });

  it("CANDIDATE-U-SRDEN-002: 対照として反対 family は通り、本文は builder と一致する", () => {
    const built = buildBlindReviewPacketForReviewer({
      packet: PACKET,
      authorFamily: "codex",
      provider: "claude",
      model: MODEL_IDS.claude.fable,
    });
    expect(built).toEqual(buildBlindReviewPacket(PACKET));
    expect(built.ok).toBe(true);
  });

  it("CANDIDATE-U-SRDEN-003: model の下限と tier も生成前に止まる", () => {
    const base = { packet: PACKET, authorFamily: "codex" as const, provider: "claude" as const };
    expect(buildBlindReviewPacketForReviewer({ ...base, model: MODEL_IDS.claude.sonnet })).toEqual({
      ok: false,
      reasons: ["reviewer_model_below_floor"],
    });
    expect(
      buildBlindReviewPacketForReviewer({
        ...base,
        model: MODEL_IDS.claude.opus,
        authorModel: MODEL_IDS.codex.frontier,
      }),
    ).toEqual({ ok: false, reasons: ["reviewer_tier_below_author"] });
  });

  it("CANDIDATE-U-SRDEN-004: 入口の判定は reviewerAdmissionDenial と一致する", () => {
    const cases = [
      { authorFamily: "claude", provider: "claude", model: MODEL_IDS.claude.fable },
      { authorFamily: "codex", provider: "claude", model: MODEL_IDS.claude.sonnet },
      {
        authorFamily: "codex",
        provider: "claude",
        model: MODEL_IDS.claude.opus,
        authorModel: MODEL_IDS.codex.frontier,
      },
      { authorFamily: "codex", provider: "claude", model: MODEL_IDS.claude.fable },
    ] as const;
    for (const entry of cases) {
      const denial = reviewerAdmissionDenial(entry);
      const built = buildBlindReviewPacketForReviewer({ packet: PACKET, ...entry });
      if (denial) expect(built).toEqual({ ok: false, reasons: [denial] });
      else expect(built.ok).toBe(true);
    }
  });
});

const roots: string[] = [];
const savedEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  for (const key of ["HOME", "USERPROFILE"] as const) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  vi.restoreAllMocks();
});

function tempDir(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

/** 一時 home に claude / codex の private memory の保存先を作る。 */
function makeHome(repoRoot: string, options: { claude?: boolean; codex?: boolean } = {}) {
  const home = tempDir("ut-tdd-srden-home-");
  const claudeStore = join(home, ".claude", "projects", claudeProjectSlug(repoRoot), "memory");
  const codexStore = join(home, ".codex", "memories");
  if (options.claude !== false) mkdirSync(claudeStore, { recursive: true });
  if (options.codex !== false) mkdirSync(codexStore, { recursive: true });
  return { home, claudeStore, codexStore };
}

describe("(c) private memory の保存先の導出と共有の判定", () => {
  it("CANDIDATE-U-SRDEN-005: 保存先は実在のディレクトリだけから導き、不在・未対応は解決不能", () => {
    const repo = tempDir("ut-tdd-srden-repo-");
    const full = makeHome(repo);
    const store = (family: string, homeDir: string, repoRoot = repo) =>
      resolvePrivateMemoryStore({ family, homeDir, repoRoot });
    const claude = store("claude", full.home);
    const codex = store("codex", full.home);
    expect(claude.ok && claude.store.endsWith("/memory")).toBe(true);
    expect(codex.ok && codex.store.endsWith("/.codex/memories")).toBe(true);
    const bare = makeHome(repo, { claude: false, codex: false });
    for (const unresolved of [
      store("claude", bare.home),
      store("codex", bare.home),
      store("gemini", full.home),
      store("claude", ""),
      store("claude", full.home, " "),
    ]) {
      expect(unresolved).toEqual({ ok: false });
    }
  });

  it("CANDIDATE-U-SRDEN-006: 同じ namespace は共有で、前後の空白を無視し、reason に値を出さない", () => {
    for (const reviewer of ["/home/x/store", "  /home/x/store  "]) {
      const denial = reviewMemoryNamespaceDenial({
        workMemoryId: "memory-x",
        authorContextNamespace: "/home/x/store",
        reviewerContextNamespace: reviewer,
        authorResolved: true,
        reviewerResolved: true,
      });
      expect(denial).toBe("review_memory_namespace_shared");
      expect(denial).not.toContain("/home/x");
    }
  });

  it("CANDIDATE-U-SRDEN-007: 業務用 memory の流用は共有、別の保存先は通る", () => {
    const base = { authorResolved: true, reviewerResolved: true };
    expect(
      reviewMemoryNamespaceDenial({
        ...base,
        workMemoryId: "memory-x",
        authorContextNamespace: "/a",
        reviewerContextNamespace: "memory-x",
      }),
    ).toBe("review_memory_namespace_shared");
    expect(
      reviewMemoryNamespaceDenial({
        ...base,
        workMemoryId: "memory-x",
        authorContextNamespace: "/a",
        reviewerContextNamespace: "/b",
      }),
    ).toBeUndefined();
  });

  it("CANDIDATE-U-SRDEN-008: 解決不能と空の namespace は拒否 (fail closed)", () => {
    const base = {
      workMemoryId: "memory-x",
      authorContextNamespace: "/a",
      reviewerContextNamespace: "/b",
      authorResolved: true,
      reviewerResolved: true,
    };
    for (const override of [
      { authorResolved: false },
      { reviewerResolved: false },
      { reviewerContextNamespace: "" },
      { reviewerContextNamespace: "   " },
      { authorContextNamespace: "", reviewerContextNamespace: "" },
    ]) {
      expect(reviewMemoryNamespaceDenial({ ...base, ...override })).toBe(
        "review_memory_namespace_unresolvable",
      );
    }
  });

  it("CANDIDATE-U-SRDEN-014: 導出した namespace を比較する (family 違いは別、同じ実体の別名は同じ)", () => {
    const repo = tempDir("ut-tdd-srden-repo-");
    const { home } = makeHome(repo);
    const derive = (family: string, homeDir: string) => {
      const out = resolvePrivateMemoryStore({ family, homeDir, repoRoot: repo });
      return { ns: out.ok ? out.store : undefined, resolved: out.ok };
    };
    const judge = (a: ReturnType<typeof derive>, r: ReturnType<typeof derive>) =>
      reviewMemoryNamespaceDenial({
        workMemoryId: "memory-x",
        authorContextNamespace: a.ns,
        reviewerContextNamespace: r.ns,
        authorResolved: a.resolved,
        reviewerResolved: r.resolved,
      });
    expect(judge(derive("claude", home), derive("codex", home))).toBeUndefined();
    expect(judge(derive("claude", home), derive("claude", home))).toBe(
      "review_memory_namespace_shared",
    );
    const alias = tempDir("ut-tdd-srden-alias-");
    const aliasHome = join(alias, "home-link");
    symlinkSync(home, aliasHome, "junction");
    expect(judge(derive("codex", home), derive("codex", aliasHome))).toBe(
      "review_memory_namespace_shared",
    );
  });
});

describe("(c) attestation の拒否 (projectReviewVerdict)", () => {
  function strictFixture(
    root: string,
    authorFamily: "claude" | "codex",
    attestationOverrides: Partial<ReviewAttestation>,
  ) {
    const reviewer =
      authorFamily === "claude"
        ? { provider: "codex" as const, model: MODEL_IDS.codex.frontier }
        : { provider: "claude" as const, model: MODEL_IDS.claude.fable };
    execFileSync("git", ["init", "--quiet"], { cwd: root, windowsHide: true, stdio: "ignore" });
    const issued = issueReviewRequest({
      repoRoot: root,
      request: {
        memoryId: "memory-srden",
        pr: 2480,
        exactHead: HEAD,
        reviewRevision: "review-srden-strict",
        authorFamily,
        requestedAt: "2026-12-18T01:00:00.000Z",
      },
      strict: true,
    });
    if (!issued.ok) throw new Error(`request fixture failed: ${issued.reason}`);
    const attempt = beginReviewAttempt({
      repoRoot: root,
      request: issued.request,
      ...reviewer,
      now: "2026-12-18T01:00:00.000Z",
    });
    if (!attempt.ok) throw new Error(`attempt fixture failed: ${attempt.reason}`);
    writeFileSync(
      attempt.path,
      [
        `schema_version: ${REVIEW_VERDICT_SCHEMA_VERSION}`,
        `request_digest: ${issued.digest}`,
        `attempt: ${attempt.attempt}`,
        `pr: ${issued.request.pr}`,
        `exact_head: ${issued.request.exactHead}`,
        `review_revision: ${issued.request.reviewRevision}`,
        `reviewer_provider: ${reviewer.provider}`,
        `reviewer_model: ${reviewer.model}`,
        `invocation_nonce: ${issued.request.invocationNonce}`,
        "ATTACK: 境界を試した",
        "VERDICT: PASS",
      ].join("\n"),
      "utf8",
    );
    return {
      request: issued.request,
      verdictFile: attempt.path,
      attestation: {
        ...reviewer,
        role: "blind-reviewer",
        pr: issued.request.pr,
        head: HEAD,
        reviewRevision: issued.request.reviewRevision,
        startedAt: "2026-12-18T01:00:00.000Z",
        completedAt: "2026-12-18T01:05:00.000Z",
        exitCode: 0,
        attempt: attempt.attempt,
        invocationNonce: issued.request.invocationNonce,
        ...attestationOverrides,
      } satisfies ReviewAttestation,
    };
  }

  function run(
    attestationOverrides: Partial<ReviewAttestation>,
    authorFamily: "claude" | "codex" = "codex",
  ) {
    const root = tempDir("ut-tdd-srden-");
    const fixture = strictFixture(root, authorFamily, attestationOverrides);
    const result = projectReviewVerdict({
      repoRoot: root,
      request: fixture.request,
      attestation: fixture.attestation,
      verdictFile: fixture.verdictFile,
    });
    const dir = join(root, ".ut-tdd", "review", "receipts");
    return { result, receipts: existsSync(dir) ? readdirSync(dir).length : 0 };
  }

  const resolvedBoth = { authorNamespaceResolved: true, reviewerNamespaceResolved: true };

  it("CANDIDATE-U-SRDEN-009: 族が違っても保存先が author と同じなら成立せず receipt も書かない", () => {
    const shared = run({
      ...resolvedBoth,
      authorContextNamespace: "/home/x/store",
      reviewerContextNamespace: "/home/x/store",
    });
    expect(shared.result).toEqual({ ok: false, reason: "review_memory_namespace_shared" });
    expect(shared.receipts).toBe(0);
  });

  it("CANDIDATE-U-SRDEN-010: 対照として別の保存先なら成立する", () => {
    const separate = run({
      ...resolvedBoth,
      authorContextNamespace: "/home/x/claude-store",
      reviewerContextNamespace: "/home/x/codex-store",
    });
    expect(separate.result.ok).toBe(true);
    expect(separate.receipts).toBe(1);
  });

  it("CANDIDATE-U-SRDEN-011: 族の拒否が先で、namespace の欄が無い strict は解決不能で拒否", () => {
    expect(
      run(
        {
          provider: "claude",
          ...resolvedBoth,
          authorContextNamespace: "/s",
          reviewerContextNamespace: "/s",
        },
        "claude",
      ).result,
    ).toEqual({ ok: false, reason: "same_family_reviewer_denied" });
    const missing = run({});
    expect(missing.result).toEqual({
      ok: false,
      reason: "review_memory_namespace_unresolvable",
    });
    expect(missing.receipts).toBe(0);
  });
});

describe("(c) 委譲の配線 (executeAdapterPlanForCli)", () => {
  const DEPS = {
    gitHead: () => HEAD,
    runSessionStartSideEffects: () => {},
    writeHandoverWarnings: () => {},
  };

  /** author は claude、reviewer は codex の strict な review を、差し替えた spawnSync で実行する。 */
  function delegate(homes: (root: string) => { authorHome: string; reviewerHome: string }) {
    useFakeProviderBins();
    const root = tempDir("ut-tdd-srden-wire-");
    execFileSync("git", ["init", "--quiet"], { cwd: root, windowsHide: true, stdio: "ignore" });
    vi.spyOn(process, "cwd").mockReturnValue(root);
    // 委譲の実行側は resolveRepositoryRoot(process.cwd()) を repoRoot に使う。Windows の一時 directory は
    // 8.3 短縮名 (RUNNER~1 など) を含みうるので、request と attempt も同じ正規化した root で作る。
    const repoRoot = resolveRepositoryRoot(root);
    const { authorHome, reviewerHome } = homes(repoRoot);
    process.env.HOME = authorHome;
    process.env.USERPROFILE = authorHome;
    const issued = issueReviewRequest({
      repoRoot,
      request: {
        memoryId: "memory-srden",
        pr: 2480,
        exactHead: HEAD,
        reviewRevision: "review-srden-wire",
        authorFamily: "claude",
        requestedAt: "2026-12-18T01:00:00.000Z",
      },
      strict: true,
    });
    if (!issued.ok) throw new Error(issued.reason);
    const reviewer = { provider: "codex" as const, model: MODEL_IDS.codex.frontier };
    const attempt = beginReviewAttempt({
      repoRoot,
      request: issued.request,
      ...reviewer,
      now: "2026-12-18T01:00:00.000Z",
    });
    if (!attempt.ok) throw new Error(attempt.reason);
    const plan = buildAdapterPlan(
      {
        provider: "codex",
        role: "blind-reviewer",
        task: "probe",
        model: reviewer.model,
        resolvedModel: reviewer.model,
        execute: true,
      },
      "hybrid",
    );
    plan.env = { HOME: reviewerHome, USERPROFILE: reviewerHome };
    let spawned = 0;
    const result = executeAdapterPlanForCli(
      plan,
      {
        sessionPrefix: "srden",
        toolName: "codex",
        reviewRole: "blind-reviewer",
        review: {
          request: issued.request,
          verdictFile: attempt.path,
          attempt: attempt.attempt,
          startedAt: "2026-12-18T01:00:00.000Z",
        },
      },
      {
        ...DEPS,
        spawnSync: () => {
          spawned += 1;
          writeFileSync(
            attempt.path,
            [
              `schema_version: ${REVIEW_VERDICT_SCHEMA_VERSION}`,
              `request_digest: ${issued.digest}`,
              `attempt: ${attempt.attempt}`,
              `pr: ${issued.request.pr}`,
              `exact_head: ${issued.request.exactHead}`,
              `review_revision: ${issued.request.reviewRevision}`,
              `reviewer_provider: ${reviewer.provider}`,
              `reviewer_model: ${reviewer.model}`,
              `invocation_nonce: ${issued.request.invocationNonce}`,
              "ATTACK: 境界を試した",
              "VERDICT: PASS",
            ].join("\n"),
            "utf8",
          );
          return { status: 0, signal: null };
        },
      },
    );
    return { result, spawned };
  }

  it("CANDIDATE-U-SRDEN-012: reviewer が author と同じ保存先を読む構成は拒否され、別の保存先は通る", () => {
    // (a) author の .codex/memories は author の claude の保存先への別名。reviewer は同じ home を使う。
    const sharedHome = tempDir("ut-tdd-srden-shared-");
    const denied = delegate((root) => {
      const store = join(sharedHome, ".claude", "projects", claudeProjectSlug(root), "memory");
      mkdirSync(store, { recursive: true });
      mkdirSync(join(sharedHome, ".codex"), { recursive: true });
      symlinkSync(store, join(sharedHome, ".codex", "memories"), "junction");
      return { authorHome: sharedHome, reviewerHome: sharedHome };
    });
    expect(denied.result.review).toEqual({ ok: false, reason: "review_memory_namespace_shared" });
    expect(denied.spawned).toBe(0);
    // (b) reviewer へ別の home (別の実在する保存先) を渡す。
    const authorHome = tempDir("ut-tdd-srden-author-");
    const reviewerHome = tempDir("ut-tdd-srden-reviewer-");
    const allowed = delegate((root) => {
      mkdirSync(join(authorHome, ".claude", "projects", claudeProjectSlug(root), "memory"), {
        recursive: true,
      });
      mkdirSync(join(reviewerHome, ".codex", "memories"), { recursive: true });
      return { authorHome, reviewerHome };
    });
    expect(allowed.spawned).toBe(1);
    expect(allowed.result.review?.ok, JSON.stringify(allowed.result.review)).toBe(true);
  });

  it("CANDIDATE-U-SRDEN-015: reviewer 側の保存先が解決できなければ子 process を起動せず拒否する", () => {
    const authorHome = tempDir("ut-tdd-srden-author-");
    const bareReviewerHome = tempDir("ut-tdd-srden-bare-");
    const unresolved = delegate((root) => {
      mkdirSync(join(authorHome, ".claude", "projects", claudeProjectSlug(root), "memory"), {
        recursive: true,
      });
      return { authorHome, reviewerHome: bareReviewerHome };
    });
    expect(unresolved.result.review).toEqual({
      ok: false,
      reason: "review_memory_namespace_unresolvable",
    });
    expect(unresolved.spawned).toBe(0);
    expect(unresolved.result.executed).toBe(false);
  });
});

describe("(b) 自己評価の余分な鍵は拒否される", () => {
  it.each([
    "selfAssessment",
    "confidence",
    "summary",
    "testsPass",
  ])("CANDIDATE-U-SRDEN-013: %s は blind_packet_free_field で、値は reason に出ない", (key) => {
    const built = buildBlindReviewPacket({ ...PACKET, [key]: "SECRET-VALUE-XYZ" });
    expect(built).toEqual({
      ok: false,
      reasons: ["blind_packet_free_field", `unexpected_key:${key}`],
    });
    expect(JSON.stringify(built)).not.toContain("SECRET-VALUE-XYZ");
  });
});
