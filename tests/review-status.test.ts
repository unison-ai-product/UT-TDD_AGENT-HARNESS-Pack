import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe } from "vitest";
import { type RedContext, redWithPreparationPair } from "./support/red-pair.ts";
import { importRepoModule } from "./support/repo-layout.ts";

// Issue #2373 / L7-review-status-auto-merge-test-design (CANDIDATE-U-RVSTAT-*)。
// slice 1 (verdict を commit status `ut-tdd/review` として書く) の Red。実装 (src/feedback/review-status.ts)
// は未実装で、契約候補の関数を `api(t)` で呼ぶ。設定 (branch protection / auto-merge) は読まず、gh は port で注入する。

const MODULE_PATH = "src/feedback/review-status.ts";
const loaded = (await importRepoModule(MODULE_PATH).catch(() => undefined)) as
  | Record<string, unknown>
  | undefined;

const H = "a".repeat(40);
const H2 = "b".repeat(40);
const G = "c".repeat(40);
const NOW = "2026-12-08T01:00:00.000Z";
const PR = 2373;

interface PrView {
  headRefOid: string;
  state: "OPEN" | "MERGED" | "CLOSED";
  isDraft: boolean;
}
interface Calls {
  names: string[];
  statuses: Array<Record<string, unknown>>;
  autoMerge: Array<Record<string, unknown>>;
}
interface Ports {
  viewPullRequest: (pr: number) => PrView;
  createCommitStatus: (input: Record<string, unknown>) => void;
  enableAutoMerge: (input: Record<string, unknown>) => void;
  readRepoSettings: () => { allowAutoMerge: boolean };
}
interface ReviewStatusApi {
  evaluateReviewStatus: (input: Record<string, unknown>) => Record<string, unknown>;
  publishReviewStatus: (input: Record<string, unknown>) => Record<string, unknown>;
}

const noop: unknown = new Proxy(() => noop, { get: () => noop, apply: () => noop });

function api(t: RedContext): ReviewStatusApi {
  return new Proxy({} as ReviewStatusApi, {
    get: (_target, name: string) => (input: Record<string, unknown>) => {
      if (t.mode === "pair") return noop;
      const fn = loaded?.[name];
      if (typeof fn !== "function") {
        throw new Error(`not implemented: src/feedback/review-status.ts#${name}`);
      }
      return fn(input);
    },
  });
}

interface ReceiptSpec {
  reviewerFamily?: string;
  reviewerModel?: string;
  verdict?: "PASS" | "PASS-WEAK" | "FLAG";
  blocking?: number;
  attempt?: number;
  head?: string;
}
interface Scenario {
  root: string;
  calls: Calls;
  ports: Ports;
}

function seed(root: string, requestHead: string, receipts: ReceiptSpec[] = []): void {
  const requests = join(root, ".ut-tdd", "review", "requests");
  const dir = join(root, ".ut-tdd", "review", "receipts");
  mkdirSync(requests, { recursive: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(requests, "request.json"),
    JSON.stringify({
      memoryId: `review:${PR}:head:1`,
      pr: PR,
      exactHead: requestHead,
      reviewRevision: "review-r1",
      authorFamily: "codex",
      requestedAt: "2026-12-08T00:30:00.000Z",
    }),
  );
  receipts.forEach((spec, index) => {
    const attempt = spec.attempt ?? index + 1;
    writeFileSync(
      join(dir, `receipt-${attempt}.json`),
      JSON.stringify({
        memoryId: `review:${PR}:head:1`,
        pr: PR,
        head: spec.head ?? requestHead,
        reviewRevision: "review-r1",
        reviewerFamily: spec.reviewerFamily ?? "claude",
        reviewerModel: spec.reviewerModel ?? "claude-fable-5-2",
        kind: "verdict",
        verdict: spec.verdict ?? "PASS",
        blockingFindings: Array.from({ length: spec.blocking ?? 0 }, (_, i) => `finding-${i}`),
        at: `2026-12-08T00:4${attempt}:00.000Z`,
      }),
    );
  });
}

function scenario(opts: {
  views?: PrView[];
  allowAutoMerge?: boolean;
  statusThrows?: boolean;
  requestHead?: string;
  receipts?: ReceiptSpec[];
}): Scenario {
  const root = mkdtempSync(join(tmpdir(), "ut-rvstat-"));
  seed(root, opts.requestHead ?? H, opts.receipts ?? [{}]);
  const calls: Calls = { names: [], statuses: [], autoMerge: [] };
  const views = opts.views ?? [{ headRefOid: H, state: "OPEN", isDraft: false }];
  let viewIndex = 0;
  const ports: Ports = {
    viewPullRequest: () => {
      calls.names.push("view");
      const view = views[Math.min(viewIndex, views.length - 1)] as PrView;
      viewIndex += 1;
      return view;
    },
    createCommitStatus: (input) => {
      calls.names.push("status");
      if (opts.statusThrows) throw new Error("gh_status_failed");
      calls.statuses.push(input);
    },
    enableAutoMerge: (input) => {
      calls.names.push("autoMerge");
      calls.autoMerge.push(input);
    },
    readRepoSettings: () => ({ allowAutoMerge: opts.allowAutoMerge ?? true }),
  };
  return { root, calls, ports };
}

function withScenario(opts: Parameters<typeof scenario>[0], body: (s: Scenario) => void): void {
  const s = scenario(opts);
  try {
    body(s);
  } finally {
    rmSync(s.root, { recursive: true, force: true });
  }
}

function publish(t: RedContext, s: Scenario): Record<string, unknown> {
  return api(t).publishReviewStatus({ pr: PR, repoRoot: s.root, ports: s.ports, now: NOW });
}

// .ut-tdd/review/receipts/ のうち review_status receipt だけを読む (verdict receipt は除く)。
function readReviewStatusReceipts(root: string): Array<Record<string, unknown>> {
  const dir = join(root, ".ut-tdd", "review", "receipts");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .sort()
    .map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")) as Record<string, unknown>)
    .filter((receipt) => receipt.receiptKind === "review_status");
}

describe("review status: publishReviewStatus (Red)", () => {
  redWithPreparationPair(
    "CANDIDATE-U-RVSTAT-001: a PASS on the exact head writes ut-tdd/review success then reserves auto-merge",
    (t) => {
      withScenario({}, (s) => {
        publish(t, s);
        t.expect(s.calls.statuses).toHaveLength(1);
        const status = (s.calls.statuses[0] ?? {}) as Record<string, unknown>;
        t.expect(status.sha).toBe(H);
        t.expect(status.context).toBe("ut-tdd/review");
        t.expect(status.state).toBe("success");
        t.expect(String(status.description).length).toBeLessThanOrEqual(140);
        t.expect(String(status.description)).toContain("PASS by claude/");
        t.expect(s.calls.autoMerge).toHaveLength(1);
        t.expect(s.calls.autoMerge[0]).toMatchObject({ pr: PR, sha: H });
        t.expect(s.calls.names.indexOf("status")).toBeLessThan(s.calls.names.indexOf("autoMerge"));
        // L6 §4 手順6: 結果を review_status receipt として保存する (内容を検証する)。
        const saved = readReviewStatusReceipts(s.root);
        t.expect(saved).toHaveLength(1);
        t.expect(saved[0]).toMatchObject({
          receiptKind: "review_status",
          pr: PR,
          exactHead: H,
          state: "success",
          timestamp: NOW,
        });
        t.expect(Array.isArray(saved[0]?.reasons)).toBe(true);
      });
    },
  );

  redWithPreparationPair("CANDIDATE-U-RVSTAT-002: PASS-WEAK is success", (t) => {
    withScenario({ receipts: [{ verdict: "PASS-WEAK" }] }, (s) => {
      publish(t, s);
      t.expect(s.calls.statuses[0]).toMatchObject({ state: "success" });
      t.expect(String(s.calls.statuses[0]?.description)).toContain("PASS-WEAK");
      t.expect(s.calls.autoMerge).toHaveLength(1);
    });
  });

  redWithPreparationPair("CANDIDATE-U-RVSTAT-003: FLAG is failure and never reserves", (t) => {
    withScenario({ receipts: [{ verdict: "FLAG", blocking: 2 }] }, (s) => {
      publish(t, s);
      t.expect(s.calls.statuses[0]).toMatchObject({ state: "failure" });
      t.expect(String(s.calls.statuses[0]?.description)).toContain("FLAG blocking=2");
      t.expect(s.calls.autoMerge).toHaveLength(0);
    });
  });

  redWithPreparationPair("CANDIDATE-U-RVSTAT-006: a request without verdict is pending", (t) => {
    withScenario({ receipts: [] }, (s) => {
      publish(t, s);
      t.expect(s.calls.statuses[0]).toMatchObject({ state: "pending" });
      t.expect(s.calls.autoMerge).toHaveLength(0);
    });
  });

  redWithPreparationPair(
    "CANDIDATE-U-RVSTAT-007: no request on the current head writes nothing (no carry-over from another head)",
    (t) => {
      withScenario({ requestHead: G, receipts: [{}] }, (s) => {
        publish(t, s);
        t.expect(s.calls.statuses).toHaveLength(0);
        t.expect(s.calls.autoMerge).toHaveLength(0);
      });
    },
  );

  redWithPreparationPair(
    "CANDIDATE-U-RVSTAT-008: works from the review lane process without any control/pilot state",
    (t) => {
      withScenario({}, (s) => {
        // fixture は .ut-tdd/review/ だけ。control 用 state は置かない。
        publish(t, s);
        t.expect(s.calls.statuses).toHaveLength(1);
        t.expect(s.calls.autoMerge).toHaveLength(1);
      });
    },
  );

  redWithPreparationPair(
    "CANDIDATE-U-RVSTAT-009: allow_auto_merge=false still writes success but does not reserve",
    (t) => {
      withScenario({ allowAutoMerge: false }, (s) => {
        const result = publish(t, s);
        t.expect(s.calls.statuses[0]).toMatchObject({ state: "success" });
        t.expect(s.calls.autoMerge).toHaveLength(0);
        t.expect(JSON.stringify(result)).toContain("auto_merge_unavailable");
      });
    },
  );

  redWithPreparationPair(
    "CANDIDATE-U-RVSTAT-010: head moved between the two observations writes nothing",
    (t) => {
      withScenario(
        {
          views: [
            { headRefOid: H, state: "OPEN", isDraft: false },
            { headRefOid: H2, state: "OPEN", isDraft: false },
          ],
        },
        (s) => {
          const result = publish(t, s);
          t.expect(JSON.stringify(result)).toContain("head_moved");
          t.expect(s.calls.statuses).toHaveLength(0);
          t.expect(s.calls.autoMerge).toHaveLength(0);
        },
      );
    },
  );

  redWithPreparationPair(
    "CANDIDATE-U-RVSTAT-011: a PASS on the old head is not carried to a new head",
    (t) => {
      withScenario(
        { requestHead: H, views: [{ headRefOid: H2, state: "OPEN", isDraft: false }] },
        (s) => {
          publish(t, s);
          t.expect(s.calls.statuses).toHaveLength(0);
          t.expect(s.calls.autoMerge).toHaveLength(0);
        },
      );
    },
  );

  redWithPreparationPair(
    "CANDIDATE-U-RVSTAT-012: a later FLAG on the same head wins over an earlier PASS",
    (t) => {
      withScenario(
        {
          receipts: [
            { verdict: "PASS", attempt: 1 },
            { verdict: "FLAG", blocking: 1, attempt: 2 },
          ],
        },
        (s) => {
          publish(t, s);
          t.expect(s.calls.statuses[0]).toMatchObject({ state: "failure" });
          t.expect(s.calls.autoMerge).toHaveLength(0);
        },
      );
    },
  );

  redWithPreparationPair(
    "CANDIDATE-U-RVSTAT-013: a draft PR gets success but no reservation",
    (t) => {
      withScenario({ views: [{ headRefOid: H, state: "OPEN", isDraft: true }] }, (s) => {
        publish(t, s);
        t.expect(s.calls.statuses[0]).toMatchObject({ state: "success" });
        t.expect(s.calls.autoMerge).toHaveLength(0);
      });
    },
  );

  redWithPreparationPair(
    "CANDIDATE-U-RVSTAT-020: MERGED / CLOSED PRs are not_open and nothing is written",
    (t) => {
      for (const state of ["MERGED", "CLOSED"] as const) {
        withScenario({ views: [{ headRefOid: H, state, isDraft: false }] }, (s) => {
          const result = publish(t, s);
          t.expect(JSON.stringify(result)).toContain("not_open");
          t.expect(s.calls.statuses).toHaveLength(0);
          t.expect(s.calls.autoMerge).toHaveLength(0);
        });
      }
    },
  );
});

describe("review status: evaluateReviewStatus (Red)", () => {
  const evaluate = (t: RedContext, s: Scenario): Record<string, unknown> => {
    const read = (category: string): unknown[] => {
      const dir = join(s.root, ".ut-tdd", "review", category);
      return readdirSync(dir)
        .sort()
        .map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")));
    };
    return api(t).evaluateReviewStatus({
      pr: PR,
      headSha: H,
      requests: read("requests"),
      receipts: read("receipts"),
      now: NOW,
    });
  };

  redWithPreparationPair(
    "CANDIDATE-U-RVSTAT-005: a verdict from a below-floor reviewer model is failure with reviewer_model_below_floor",
    (t) => {
      withScenario({ receipts: [{ reviewerModel: "claude-haiku-3" }] }, (s) => {
        const decision = evaluate(t, s);
        t.expect(decision.state).toBe("failure");
        t.expect(JSON.stringify(decision.reasons)).toContain("reviewer_model_below_floor");
      });
    },
  );

  // 同じ head に、verdict 無しの 2 件目の request を足す。
  const addMissingVerdictRequest = (s: Scenario): void => {
    writeFileSync(
      join(s.root, ".ut-tdd", "review", "requests", "request-2.json"),
      JSON.stringify({
        memoryId: `review:${PR}:head:2`,
        pr: PR,
        exactHead: H,
        reviewRevision: "review-r2",
        authorFamily: "codex",
        requestedAt: "2026-12-08T00:35:00.000Z",
      }),
    );
  };

  redWithPreparationPair(
    "CANDIDATE-U-RVSTAT-019: FLAG + missing verdict on the same head is failure, not pending",
    (t) => {
      withScenario({ receipts: [{ verdict: "FLAG", blocking: 1 }] }, (s) => {
        addMissingVerdictRequest(s);
        const decision = evaluate(t, s);
        t.expect(decision.state).toBe("failure");
        t.expect(JSON.stringify(decision.reasons)).toContain("verdict_missing");
        t.expect(JSON.stringify(decision.reasons)).toContain("FLAG");
        const result = publish(t, s);
        t.expect(JSON.stringify(result)).toContain("verdict_missing");
        t.expect(s.calls.autoMerge).toHaveLength(0);
      });
    },
  );

  redWithPreparationPair(
    "CANDIDATE-U-RVSTAT-019b: same-family denied verdict + missing verdict on the same head is failure, not pending",
    (t) => {
      // (b): 1 件は同族 (codex) の reviewer で拒否、もう 1 件は verdict 無し。
      withScenario({ receipts: [{ reviewerFamily: "codex", verdict: "PASS" }] }, (s) => {
        addMissingVerdictRequest(s);
        const decision = evaluate(t, s);
        t.expect(decision.state).toBe("failure");
        t.expect(JSON.stringify(decision.reasons)).toContain("verdict_missing");
        t.expect(JSON.stringify(decision.reasons)).toContain("same_family_reviewer");
        const result = publish(t, s);
        t.expect(JSON.stringify(result)).toContain("verdict_missing");
        t.expect(JSON.stringify(result)).toContain("same_family_reviewer");
        t.expect(s.calls.autoMerge).toHaveLength(0);
      });
    },
  );
});
