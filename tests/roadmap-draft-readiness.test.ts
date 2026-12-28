import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  canonicalizeReviewRequest,
  issueReviewRequest,
  projectReviewVerdict,
} from "../src/feedback/review-attestation.ts";
import {
  beginReviewAttempt,
  reviewIdentityDigest,
} from "../src/feedback/review-verdict-custody.ts";
import {
  checkReview,
  checkSource,
  createDraftEvidencePorts,
  type GitRunner,
  type ReviewPorts,
} from "../src/roadmap/draft-evidence.ts";
import {
  type DraftReadiness,
  evaluateDraftReadiness,
  isAc046Target,
  parseUpstreamRefs,
  readinessOfBody,
} from "../src/roadmap/draft-readiness.ts";
import {
  buildReport,
  type IssueSnapshot,
  renderRoadmapNext,
  selectNext,
} from "../src/roadmap/next.ts";
import { withDraftReadiness } from "../src/roadmap/next-fetch.ts";
import {
  createRoadmapNextPorts,
  loadRoadmapNext,
  type RoadmapNextPorts,
  serializeRoadmapSnapshot,
} from "../src/roadmap/next-inputs.ts";
import { makeInput } from "./support/roadmap-next-red-fixture.ts";
import { spec } from "./support/roadmap-next-red-harness.ts";

const SHA = "a".repeat(40);
const SHA2 = "b".repeat(40);
const PATH = "docs/design/harness/L6-function-design/x.md";
const PAIR = "docs/test-design/harness/L7-x.md";
const READY: DraftReadiness = { state: "ready" };
const body = (...refs: string[]) => `### 上流の設計 revision\n\n${refs.join("\n")}\n\n### 他\nx`;
const hit = (calls: string[], tag: string): DraftReadiness => {
  calls.push(tag);
  return READY;
};
const select = (labels: string[], readiness?: DraftReadiness, target = true) => {
  const input = makeInput([spec(150, { labels: ["lane:claude", ...labels] })]);
  const issue = input.issues[0];
  if (issue && target) {
    const extended = issue as typeof issue &
      Pick<IssueSnapshot, "isAc046Target" | "draftReadiness">;
    extended.isAc046Target = true;
    if (readiness) extended.draftReadiness = readiness;
  }
  return selectNext(input);
};

/** path ごとの内容を返す fake git。`files` は `<rev>:<path>` -> 内容、`main` は `<path>` -> blob id。 */
function fakeGit(over: {
  files?: Record<string, string>;
  onMain?: boolean | "error";
  mainBlob?: Record<string, string>;
  type?: number;
}): GitRunner {
  const files = over.files ?? {};
  return (args) => {
    const [cmd, a, b] = args;
    if (cmd === "cat-file" && a === "-t") return { status: over.type ?? 0, stdout: "commit" };
    if (cmd === "merge-base") {
      if (over.onMain === "error") return { status: 128, stdout: "" };
      return { status: over.onMain === false ? 1 : 0, stdout: "" };
    }
    if (cmd === "cat-file") return { status: b !== undefined && b in files ? 0 : 128, stdout: "" };
    if (cmd === "show")
      return a && a in files
        ? { status: 0, stdout: files[a] as string }
        : { status: 128, stdout: "" };
    if (cmd === "rev-parse" && a?.startsWith("origin/main:")) {
      const blob = over.mainBlob?.[a.slice("origin/main:".length)];
      return blob ? { status: 0, stdout: `${blob}\n` } : { status: 128, stdout: "" };
    }
    if (cmd === "rev-parse" && a) {
      const text = files[a];
      return text === undefined
        ? { status: 128, stdout: "" }
        : { status: 0, stdout: `${text.length}\n` };
    }
    return { status: 128, stdout: "" };
  };
}
const doc = (status: string, pair?: string) =>
  `---\nstatus: ${status}\n${pair ? `pair_artifact: ${pair}\n` : ""}---\nbody`;
const goodFiles = () => ({
  [`${SHA}:${PATH}`]: doc("confirmed", PAIR),
  [`${SHA}:${PAIR}`]: doc("confirmed"),
});
const goodMain = () => ({ [PATH]: String(doc("confirmed", PAIR).length) });

const request = (head: string, family: "claude" | "codex" = "claude") => {
  return {
    memoryId: "m",
    pr: 7,
    exactHead: head,
    reviewRevision: "rv1-x",
    authorFamily: family,
    requestedAt: "t",
  };
};
const receipt = (head: string, over: Record<string, unknown> = {}) => ({
  memoryId: "m",
  pr: 7,
  head,
  reviewRevision: "rv1-x",
  reviewerFamily: "codex",
  kind: "verdict",
  verdict: "PASS",
  at: "t",
  ...over,
});
function reviewPorts(requests: unknown[], terminal: unknown | undefined): ReviewPorts {
  return {
    requests: () => requests as unknown as ReturnType<ReviewPorts["requests"]>,
    terminalReceipt: () => terminal as unknown as ReturnType<ReviewPorts["terminalReceipt"]>,
  };
}

// isStrictReviewRequest は rv1-<digest> を要求するため、正しい identity を持つ request を作る。
import { canonicalReviewRevision } from "../src/feedback/review-identity.ts";
import { okAttestation } from "./support/review-attestation-namespaces.ts";

function strict(head: string, family: "claude" | "codex" = "claude") {
  const r = { memoryId: "m", pr: 7, exactHead: head, authorFamily: family, reviewRevision: "" };
  return { ...r, reviewRevision: canonicalReviewRevision(r), requestedAt: "t" };
}

/**
 * 実 custody (request / attempt / verdict / receipt と audit の attempt_completed) を作る。
 * author は codex、reviewer は claude。`unverifiedPass` は同じ key の PASS を別 file に置く。
 */
function custodyRoot(verdict: "PASS" | "FLAG", unverifiedPass = false): string {
  const root = mkdtempSync(join(tmpdir(), "ut-draftready-"));
  execFileSync("git", ["init", "--quiet"], { cwd: root, stdio: "ignore" });
  const issued = issueReviewRequest({
    repoRoot: root,
    request: canonicalizeReviewRequest({
      memoryId: "memory:draftready",
      pr: 7,
      exactHead: SHA,
      reviewRevision: "draftready",
      authorFamily: "codex",
      requestedAt: "2026-12-01T00:00:00.000Z",
    }),
    strict: true,
  });
  if (!issued.ok) throw new Error(issued.reason);
  const req = issued.request;
  const model = "claude-opus-5-5";
  const attempt = beginReviewAttempt({ repoRoot: root, request: req, provider: "claude", model });
  if (!attempt.ok) throw new Error(attempt.reason);
  const envelope = [
    "schema_version: ut-tdd.review-verdict/v1",
    `request_digest: ${reviewIdentityDigest(req)}`,
    `attempt: ${attempt.attempt}`,
    `pr: ${req.pr}`,
    `exact_head: ${req.exactHead}`,
    `review_revision: ${req.reviewRevision}`,
    "reviewer_provider: claude",
    `reviewer_model: ${model}`,
    `invocation_nonce: ${req.invocationNonce}`,
    // blind role の PASS は反証 1 件以上で PASS のまま (L6 blind-review-packet.md §4.2)。
    ...(verdict === "PASS" ? ["ATTACK: fixture counter-example attempt"] : []),
    `VERDICT: ${verdict}`,
    ...(verdict === "FLAG" ? ["FINDING[correctness]: x"] : []),
  ];
  writeFileSync(attempt.path, envelope.join("\n"), "utf8");
  const projected = projectReviewVerdict({
    repoRoot: root,
    request: req,
    verdictFile: attempt.path,
    attestation: {
      provider: "claude",
      model,
      pr: req.pr,
      head: SHA,
      reviewRevision: req.reviewRevision,
      startedAt: "2026-12-01T00:00:00.000Z",
      completedAt: "2026-12-01T00:01:00.000Z",
      ...okAttestation(),
      attempt: attempt.attempt,
      invocationNonce: req.invocationNonce,
    },
  });
  if (!projected.ok) throw new Error(projected.reason);
  if (unverifiedPass) {
    const dir = join(root, ".ut-tdd", "review", "receipts");
    mkdirSync(dir, { recursive: true });
    const pass = receipt(SHA, {
      memoryId: req.memoryId,
      reviewRevision: req.reviewRevision,
      reviewerFamily: "claude",
      blockingFindings: [],
    });
    writeFileSync(join(dir, "unverified-pass.json"), `${JSON.stringify(pass)}\n`, "utf8");
  }
  return root;
}

describe("AC-046 draft issue readiness (#2477)", () => {
  it("CANDIDATE-U-DRAFTREADY-001: draft label が evidence ready でも draft で除外する", () => {
    expect(select(["draft", "forward"], READY).excluded).toContainEqual({
      number: 150,
      reason: "draft",
    });
  });

  it("CANDIDATE-U-DRAFTREADY-002: 欄が無い・空・重複・形式不正は blocked で draft-evidence 除外し、警告を出す", () => {
    for (const b of [
      "x",
      body(),
      body(`${PATH}@${SHA}`, `${PATH}@${SHA}`),
      body("nonsense"),
      body(`${PATH}@${SHA.toUpperCase()}`),
    ]) {
      expect(readinessOfBody(b, { sourceCheck: () => READY, reviewCheck: () => READY }).state).toBe(
        "blocked",
      );
    }
    const result = buildReport(select(["forward"], { state: "blocked", reason: "x" }), {
      fetchedAt: "t",
      stale: false,
      stalls: [],
    });
    expect(result.excluded).toEqual([{ number: 150, reason: "draft-evidence" }]);
    expect(renderRoadmapNext(result, "text").stderr).toContain("warning: draft-evidence #150");
  });

  it("CANDIDATE-U-DRAFTREADY-003: 許可外・絶対・traversal path と confirmed でない revision は blocked", () => {
    for (const p of [
      "src/a.md",
      "/docs/design/a.md",
      "docs/design/../a.md",
      "docs/design/./a.md",
      "C:/docs/design/a.md",
    ]) {
      expect(parseUpstreamRefs(body(`${p}@${SHA}`)).ok).toBe(false);
    }
    const files = { [`${SHA}:${PATH}`]: doc("draft") };
    expect(checkSource(fakeGit({ files }), { path: PATH, revision: SHA })).toEqual({
      state: "blocked",
      reason: "source-unconfirmed",
    });
    expect(checkSource(fakeGit({}), { path: PATH, revision: SHA }).state).toBe("blocked");
  });

  it("accepts moved harness design refs while retaining path boundaries", () => {
    const moved = "dev/docs/design/harness/L6-function-design/x.md";
    const movedPair = "dev/docs/test-design/harness/L7-x.md";
    expect(parseUpstreamRefs(body(`${moved}@${SHA}`, `${movedPair}@${SHA}`)).ok).toBe(true);
    expect(parseUpstreamRefs(body(`dev/docs/design-other/x.md@${SHA}`)).ok).toBe(false);
    expect(parseUpstreamRefs(body(`dev/docs/governance/x.md@${SHA}`)).ok).toBe(false);
  });

  it("CANDIDATE-U-DRAFTREADY-004: main 外 revision・pair 欠落/未確定・main blob 不一致は blocked", () => {
    const ref = { path: PATH, revision: SHA };
    expect(
      checkSource(fakeGit({ files: goodFiles(), onMain: false, mainBlob: goodMain() }), ref).state,
    ).toBe("blocked");
    expect(
      checkSource(
        fakeGit({ files: { [`${SHA}:${PATH}`]: doc("confirmed", PAIR) }, mainBlob: goodMain() }),
        ref,
      ).state,
    ).toBe("blocked");
    expect(
      checkSource(
        fakeGit({
          files: { ...goodFiles(), [`${SHA}:${PAIR}`]: doc("draft") },
          mainBlob: goodMain(),
        }),
        ref,
      ).state,
    ).toBe("blocked");
    expect(
      checkSource(fakeGit({ files: goodFiles(), mainBlob: { [PATH]: "other" } }), ref),
    ).toEqual({ state: "blocked", reason: "source-stale" });
    expect(
      checkSource(fakeGit({ files: goodFiles(), onMain: "error", mainBlob: goodMain() }), ref)
        .state,
    ).toBe("unknown");
  });

  it("CANDIDATE-U-DRAFTREADY-005: receipt 無し・terminal でない・別 head/pr/memoryId の receipt は ready にならない", () => {
    const ref = { path: PATH, revision: SHA };
    const r = strict(SHA);
    const rev = r.reviewRevision;
    const check = (requests: unknown[], terminal?: unknown) =>
      checkReview(reviewPorts(requests, terminal), ref).state;
    expect(check([])).toBe("blocked");
    expect(check([r], undefined)).toBe("blocked");
    expect(check([r], receipt(SHA2, { reviewRevision: rev }))).toBe("blocked");
    expect(check([r], receipt(SHA, { pr: 8, reviewRevision: rev }))).toBe("blocked");
    expect(check([r], receipt(SHA, { memoryId: "other", reviewRevision: rev }))).toBe("blocked");
    expect(check([request(SHA)], receipt(SHA))).toBe("blocked");
  });

  it("CANDIDATE-U-DRAFTREADY-006: 同 family、FLAG、PASS-WEAK は blocked。検証済みでない同 key の PASS は採用しない", () => {
    const ref = { path: PATH, revision: SHA };
    const r = strict(SHA);
    const rev = r.reviewRevision;
    expect(
      checkReview(
        reviewPorts([r], receipt(SHA, { reviewRevision: rev, reviewerFamily: "claude" })),
        ref,
      ).state,
    ).toBe("blocked");
    for (const verdict of ["FLAG", "PASS-WEAK"]) {
      expect(
        checkReview(reviewPorts([r], receipt(SHA, { reviewRevision: rev, verdict })), ref),
      ).toEqual({ state: "blocked", reason: "review-not-pass" });
    }
  });

  it("CANDIDATE-U-DRAFTREADY-006: 実 custody の terminal FLAG と同じ key の検証されていない PASS が並んでも PASS を採用しない", () => {
    const ref = { path: PATH, revision: SHA };
    const noGit: GitRunner = () => ({ status: 128, stdout: "" });
    const mixed = custodyRoot("FLAG", true);
    const pass = custodyRoot("PASS");
    try {
      // 実 resolver (canonical custody) は FLAG を返し、別 file の PASS は採用されない。
      expect(createDraftEvidencePorts(mixed, noGit).reviewCheck(ref)).toEqual({
        state: "blocked",
        reason: "review-not-pass",
      });
      // 対照: 同じ組み立ての terminal PASS は ready になる (fixture が resolver を通っている証拠)。
      expect(createDraftEvidencePorts(pass, noGit).reviewCheck(ref)).toEqual(READY);
    } finally {
      rmSync(mixed, { recursive: true, force: true });
      rmSync(pass, { recursive: true, force: true });
    }
  });

  it("CANDIDATE-U-DRAFTREADY-007: source・pair・main blob・異 family terminal PASS が揃えば ready で、候補に入る", () => {
    const ref = { path: PATH, revision: SHA };
    const r = strict(SHA);
    expect(checkSource(fakeGit({ files: goodFiles(), mainBlob: goodMain() }), ref)).toEqual(READY);
    expect(
      checkReview(reviewPorts([r], receipt(SHA, { reviewRevision: r.reviewRevision })), ref),
    ).toEqual(READY);
    expect(select(["forward"], READY).candidates).toEqual([150]);
  });

  it("CANDIDATE-U-DRAFTREADY-008: 複数参照は全件必須で、1 件でも不正なら Issue 全体を除外する", () => {
    const b = body(`${PATH}@${SHA}`, `${PAIR}@${SHA2}`);
    const ports = {
      sourceCheck: (r: { revision: string }) =>
        r.revision === SHA ? READY : ({ state: "blocked", reason: "stale" } as const),
      reviewCheck: () => READY,
    };
    expect(readinessOfBody(b, ports)).toEqual({ state: "blocked", reason: "stale" });
    expect(select(["forward"], readinessOfBody(b, ports)).excluded).toEqual([
      { number: 150, reason: "draft-evidence" },
    ]);
  });

  it("CANDIDATE-U-DRAFTREADY-009: draft が外れた forward Issue は番号つき警告だけを出し、path/revision を出さない", () => {
    const result = buildReport(
      select(["forward"], { state: "unknown", reason: `${PATH}@${SHA}` }),
      { fetchedAt: "t", stale: false, stalls: [] },
    );
    const out = renderRoadmapNext(result, "json");
    expect(out.stderr.filter((l) => l.includes("draft-evidence"))).toEqual([
      "warning: draft-evidence #150",
    ]);
    expect(out.stdout).not.toContain(SHA);
    expect(select(["forward"]).excluded).toEqual([{ number: 150, reason: "draft-evidence" }]);
  });

  it("CANDIDATE-U-DRAFTREADY-010: marker が無い Issue は port を呼ばずこの判定で除外されない", () => {
    const calls: string[] = [];
    const ports = {
      sourceCheck: () => hit(calls, "s"),
      reviewCheck: () => hit(calls, "r"),
    };
    const issue = makeInput([spec(150)]).issues[0];
    if (!issue) throw new Error("fixture");
    expect(withDraftReadiness({ ...issue }, "### 上流の設計 revisionx\nmalformed", ports)).toEqual({
      ...issue,
      isAc046Target: false,
    });
    expect(calls).toEqual([]);
    expect(select(["priority:P0"], undefined, false).candidates).toEqual([150]);
  });

  it("CANDIDATE-U-DRAFTREADY-011: 取得失敗後の cache の ready は unknown に置き換わり除外される", async () => {
    const input = makeInput([spec(150)]);
    const issue = input.issues[0];
    if (!issue) throw new Error("fixture");
    Object.assign(issue, { isAc046Target: true, draftReadiness: READY });
    const { lane: _l, nowMs: _n, ...snapshotInput } = input;
    const text = serializeRoadmapSnapshot({
      schema_version: "roadmap-snapshot.v1",
      fetchedAt: "2026-11-30T00:00:00.000Z",
      input: snapshotInput,
      stalls: [],
    });
    const base = createRoadmapNextPorts("/nonexistent", input.roadmap);
    const result = await loadRoadmapNext(
      {
        ...base,
        fetchInput: async () => {
          throw new Error("offline");
        },
        readSnapshot: () => text,
        writeSnapshot: () => {},
        clock: () => input.nowMs,
      },
      { lane: "claude", nowMs: input.nowMs },
    );
    expect(result.source.stale).toBe(true);
    expect(result.excluded).toContainEqual({ number: 150, reason: "draft-evidence" });
    expect(result.candidates).toEqual([]);
  });

  it("CANDIDATE-U-DRAFTREADY-011: 対象の識別 (isAc046Target) を持たない移行前 cache は使わず、節だけで対象の Issue を候補にしない", async () => {
    // 移行前の writer は本文も isAc046Target も保存しない。節だけで対象の #150 は label からも識別できない。
    const input = makeInput([spec(150)]);
    const { lane: _l, nowMs: _n, ...snapshotInput } = input;
    const text = `${JSON.stringify({
      schema_version: "roadmap-snapshot.v1",
      fetchedAt: "2026-11-30T00:00:00.000Z",
      input: snapshotInput,
      stalls: [],
    })}\n`;
    const offline: RoadmapNextPorts = {
      fetchInput: async () => {
        throw new Error("offline");
      },
      readSnapshot: () => text,
      writeSnapshot: () => {},
      clock: () => input.nowMs,
    };
    const result = await loadRoadmapNext(offline, { lane: "claude", nowMs: input.nowMs });
    expect(result.outcome).toBe("unavailable");
    expect(result.candidates).toEqual([]);
    // 取得の層が書く snapshot は非対象にも false を残すので、同じ Issue の再生は従来どおり候補になる。
    const issue = input.issues[0];
    if (!issue) throw new Error("fixture");
    const current = serializeRoadmapSnapshot({
      schema_version: "roadmap-snapshot.v1",
      fetchedAt: "2026-11-30T00:00:00.000Z",
      input: { ...snapshotInput, issues: [withDraftReadiness(issue, "", undefined)] },
      stalls: [],
    });
    const replayed = await loadRoadmapNext(
      { ...offline, readSnapshot: () => current },
      { lane: "claude", nowMs: input.nowMs },
    );
    expect(replayed.source.stale).toBe(true);
    expect(replayed.candidates).toEqual([150]);
  });

  it("CANDIDATE-U-DRAFTREADY-011: 移行前 cache (isAc046Target 無し) の forward Issue も readiness 未指定なら除外される", () => {
    const input = makeInput([spec(150, { labels: ["lane:claude", "forward"] })]);
    expect(selectNext(input).excluded).toEqual([{ number: 150, reason: "draft-evidence" }]);
    expect(selectNext(input).candidates).toEqual([]);
  });

  it("CANDIDATE-U-DRAFTREADY-012: evaluateDraftReadiness は欠落・不一致・blocked 優先・unknown・ready を固定順で返す", () => {
    const blocked: DraftReadiness = { state: "blocked", reason: "b" };
    const unknown: DraftReadiness = { state: "unknown", reason: "u" };
    expect(evaluateDraftReadiness({ sourceChecks: [], reviewChecks: [] })).toEqual({
      state: "blocked",
      reason: "source-reference-missing",
    });
    expect(evaluateDraftReadiness({ sourceChecks: [READY], reviewChecks: [] })).toEqual({
      state: "blocked",
      reason: "evidence-cardinality-mismatch",
    });
    expect(evaluateDraftReadiness({ sourceChecks: [unknown], reviewChecks: [blocked] })).toEqual(
      blocked,
    );
    expect(evaluateDraftReadiness({ sourceChecks: [READY], reviewChecks: [unknown] })).toEqual(
      unknown,
    );
    expect(evaluateDraftReadiness({ sourceChecks: [READY], reviewChecks: [READY] })).toEqual(READY);
  });

  it("CANDIDATE-U-DRAFTREADY-013: forward label が無くても upstream_design 節が残れば対象で、evidence 欠落は除外される", () => {
    const b = body(`${PATH}@${SHA}`);
    expect(isAc046Target([], b)).toBe(true);
    expect(isAc046Target([], "no section")).toBe(false);
    const issue = makeInput([spec(150)]).issues[0];
    if (!issue) throw new Error("fixture");
    const evaluated = withDraftReadiness({ ...issue }, b, {
      sourceCheck: () => ({ state: "unknown", reason: "git-unavailable" }),
      reviewCheck: () => READY,
    });
    expect(evaluated.isAc046Target).toBe(true);
    expect(evaluated.draftReadiness?.state).toBe("unknown");
    const input = makeInput([spec(150)]);
    input.issues = [evaluated as unknown as (typeof input.issues)[number]];
    expect(selectNext(input).excluded).toEqual([{ number: 150, reason: "draft-evidence" }]);
  });
});
