import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { finalizeReviewPolicy, type ReviewPolicyPorts } from "../src/cli/review-policy.ts";
import { readPolicyCustody } from "../src/feedback/policy-gate-facts.ts";
import { reviewCustodyAuditPath } from "../src/feedback/review-verdict-custody.ts";
import type { PolicyGuardConfig } from "../src/github/policy-guard.ts";
import {
  classifyPolicyFindings,
  evaluatePolicyGate,
  type PolicyCustodyRecord,
  parsePolicyIds,
} from "../src/github/policy-guard-review.ts";
import { removeTestTree } from "./support/temp-tree.ts";

/**
 * Harness Policy Guard: 違反は merge を保留するだけで PR を close しない。重大度と回復 (issue #2556)。
 * L7: dev/docs/test-design/harness/L7-unit/L7-harness-policy-guard-test-design.md (PR 2641) §4 / §6。
 * oracle: CANDIDATE-U-HPG-015 / 016 / 017 (保留・close しない) / 022 / 031〜033 / 036 / 037。
 */
const DEFAULT: PolicyGuardConfig = {
  policyPath: "dev/docs/governance/harness-policy.md",
  idPrefix: "HP",
};
const IDS = parsePolicyIds(
  ["# Harness Policy", "### HP-001 a", "### HP-002 b", "### HP-008 c"].join("\n"),
  DEFAULT,
);
const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
const QUOTE = "承認専用アカウントを新設する";
const VIOLATION = [
  "POLICY: VIOLATION HP-001",
  `POLICY-TEXT: ${QUOTE}`,
  "VERDICT: FLAG",
  "FINDING[correctness]: policy violation",
].join("\n");
function record(overrides: Partial<PolicyCustodyRecord> & { verdictText: string }) {
  return { exactHead: HEAD, independent: true, ...overrides } satisfies PolicyCustodyRecord;
}
const gate = (custody: PolicyCustodyRecord[], headSha = HEAD) =>
  evaluatePolicyGate({
    config: DEFAULT,
    policyIds: IDS,
    headSha,
    targeted: true,
    statuses: [{ sha: headSha, context: "harness-policy", state: "success" }],
    custody,
  });

describe("違反は保留だけで close しない (CANDIDATE-U-HPG-015 / 016 / 017)", () => {
  function run(verdict: string, custody: PolicyCustodyRecord[] = []) {
    const root = mkdtempSync(join(tmpdir(), "ut-hpg-r-"));
    try {
      const file = join(root, "verdict.txt");
      writeFileSync(file, verdict, "utf8");
      const posts: Array<{ sha: string; state: string; description: string }> = [];
      const comments: Array<{ pr: number; comment: string }> = [];
      const closes: number[] = [];
      const ports: ReviewPolicyPorts & { closePr(pr: number): void } = {
        postStatus: (input) => void posts.push(input),
        commentPr: (pr, comment) => void comments.push({ pr, comment }),
        closePr: (pr) => void closes.push(pr),
      };
      const result = finalizeReviewPolicy({
        context: {
          config: DEFAULT,
          policyIds: IDS,
          section: "",
          pr: 7,
          headSha: HEAD,
          repoRoot: root,
        },
        verdictFile: file,
        ports,
        custody,
      });
      return { result, posts, comments, closes };
    } finally {
      removeTestTree(root);
    }
  }

  it("CANDIDATE-U-HPG-015: 違反は failure の status と HP id・引用のコメント。close しない", () => {
    const { result, posts, comments, closes } = run(VIOLATION);
    expect(posts).toEqual([{ sha: HEAD, state: "failure", description: "HP-001 に違反" }]);
    expect(comments).toHaveLength(1);
    expect(comments[0]?.comment).toContain("HP-001");
    expect(comments[0]?.comment).toContain(QUOTE);
    expect(comments[0]?.comment).not.toContain("close します");
    expect(closes).toEqual([]);
    expect(result).toMatchObject({ state: "failure", held: true });
    expect(result).not.toHaveProperty("closed");
  });

  it("CANDIDATE-U-HPG-016: HP-002 の違反も保留だけで PR は開いたまま", () => {
    const { posts, closes, result } = run(
      "POLICY: VIOLATION HP-002\nPOLICY-TEXT: baseline を上げる\n",
    );
    expect(posts[0]?.state).toBe("failure");
    expect(closes).toEqual([]);
    expect(result.held).toBe(true);
  });

  it("CANDIDATE-U-HPG-017: PASS は success、抽出の失敗は error。どちらも close も保留もしない", () => {
    const passText = "POLICY: PASS\nVERDICT: PASS\n";
    const pass = run(passText, [record({ verdictText: passText })]);
    expect(pass.posts[0]?.state).toBe("success");
    expect(pass.result.held).toBe(false);
    const failed = run("VERDICT: PASS\n");
    expect(failed.posts[0]?.state).toBe("error");
    expect(failed.closes).toEqual([]);
    expect(failed.comments).toEqual([]);
  });

  it("CANDIDATE-U-HPG-037: 最新の custody 記録が PASS なら、過去の違反の後でも success に更新できる", () => {
    const pass = "POLICY: PASS\nVERDICT: PASS\n";
    const { posts } = run(pass, [
      record({ verdictText: VIOLATION }),
      record({ verdictText: pass }),
    ]);
    expect(posts[0]?.state).toBe("success");
  });

  it("CANDIDATE-U-HPG-037: 最新の custody 記録が PASS でない・読めない・空なら success にしない (古い PASS に戻らない)", () => {
    const pass = "POLICY: PASS\nVERDICT: PASS\n";
    const states = [
      [record({ verdictText: pass }), record({ verdictText: "" })],
      [record({ verdictText: pass }), record({ verdictText: VIOLATION })],
      [],
    ].map((custody) => run(pass, custody).posts[0]?.state);
    expect(states).toEqual(["error", "failure", "error"]);
  });
});

describe("status を投稿できない場合", () => {
  it("投稿失敗を結果に残し、保留の判断は変えない", () => {
    const root = mkdtempSync(join(tmpdir(), "ut-hpg-r-"));
    try {
      const file = join(root, "v.txt");
      writeFileSync(file, "POLICY: PASS\n", "utf8");
      const ports: ReviewPolicyPorts = {
        postStatus: () => {
          throw new Error("403");
        },
        commentPr: () => {},
      };
      const context = {
        config: DEFAULT,
        policyIds: IDS,
        section: "",
        pr: 7,
        headSha: HEAD,
        repoRoot: root,
      };
      expect(
        finalizeReviewPolicy({
          context,
          verdictFile: file,
          ports,
          custody: [record({ verdictText: "POLICY: PASS\n" })],
        }),
      ).toEqual({
        state: "success",
        held: false,
        posted: false,
        nonBlocking: [],
      });
    } finally {
      removeTestTree(root);
    }
  });
});

describe("重大度の分類 (CANDIDATE-U-HPG-031)", () => {
  it("correctness + FLAG は blocking (critical/high)。preference + PASS-WEAK は blocking に数えない (medium/low)", () => {
    const high = classifyPolicyFindings("VERDICT: FLAG\nFINDING[correctness]: 認可迂回\n");
    expect(high).toMatchObject({ hold: true, blocking: ["認可迂回"] });
    const medium = classifyPolicyFindings(
      "POLICY: PASS\nVERDICT: PASS-WEAK\nFINDING[preference]: 範囲の適正化\nFINDING[preference]: 重複統合\n",
    );
    expect(medium).toEqual({
      hold: false,
      blocking: [],
      nonBlocking: ["範囲の適正化", "重複統合"],
    });
  });

  it("字下げされた例の行は finding に数えない", () => {
    expect(classifyPolicyFindings("    FINDING[correctness]: x\n    VERDICT: FLAG\n").hold).toBe(
      false,
    );
  });
});

describe("回復 (CANDIDATE-U-HPG-022 / 032 / 033 / 036 / 037)", () => {
  const pass = (text = "POLICY: PASS\nVERDICT: PASS\n", overrides = {}) =>
    record({ verdictText: text, ...overrides });
  const violation = record({ verdictText: VIOLATION });
  const denied = { ok: false, reasons: ["policy_violation"] };
  const ok = { ok: true, reasons: [] };

  it("CANDIDATE-U-HPG-032: 最新の記録が違反なら、過去に PASS があっても拒否する", () => {
    expect(gate([pass(), violation])).toEqual(denied);
  });

  it("CANDIDATE-U-HPG-033 / 037: 違反の後に、入場済みの非著者 reviewer の最新の記録が POLICY: PASS なら解消する", () => {
    expect(gate([violation, pass()])).toEqual(ok);
    expect(gate([violation, pass(), violation, pass()])).toEqual(ok);
  });

  it("CANDIDATE-U-HPG-033: medium/preference (PASS-WEAK) は merge を止めない", () => {
    expect(
      gate([pass("POLICY: PASS\nVERDICT: PASS-WEAK\nFINDING[preference]: scope を絞る\n")]),
    ).toEqual(ok);
  });

  it("CANDIDATE-U-HPG-022: 通常 review の correctness finding は policy gate の対象外 (evaluateMergeGate が扱う)", () => {
    expect(
      gate([pass("POLICY: PASS\nVERDICT: FLAG\nFINDING[correctness]: コードの欠陥\n")]),
    ).toEqual(ok);
  });

  it("CANDIDATE-U-HPG-036: 最新の記録が空 (読めない・不一致) なら古い PASS に戻らず拒否する", () => {
    expect(gate([violation, pass(), pass("")]).reasons).toEqual(["policy_judgement_missing"]);
    expect(gate([pass(), pass("VERDICT: PASS")]).reasons).toEqual(["policy_judgement_missing"]);
  });

  it("CANDIDATE-U-HPG-036: 最新の PASS が入場済みの非著者 reviewer のものでなければ解消しない", () => {
    expect(gate([violation, pass(undefined, { independent: false })]).reasons).toEqual([
      "policy_judgement_missing",
    ]);
    expect(
      gate([violation, { exactHead: HEAD, verdictText: "POLICY: PASS\nVERDICT: PASS" }]).reasons,
    ).toEqual(["policy_judgement_missing"]);
  });

  it("古い head の判断は新しい head に作用しない (CANDIDATE-U-HPG-019 / 036)", () => {
    const oldPass = pass(undefined, { exactHead: OLD });
    expect(gate([oldPass]).reasons).toEqual(["policy_status_unbacked"]);
    // 旧 head の違反は新 head の gate を止めない。
    expect(gate([record({ verdictText: VIOLATION, exactHead: OLD }), pass()])).toEqual(ok);
    // 旧 head の PASS は、新 head の最新の違反を解消しない。
    expect(gate([violation, oldPass])).toEqual(denied);
  });
});

describe("readPolicyCustody: 最新は時系列で決める (CANDIDATE-U-HPG-036 / 037)", () => {
  const PR = 7;
  const digest = (n: number) => String(n).repeat(64);
  const envelope = (n: number, body: string, pr = PR) =>
    `pr: ${pr}\nexact_head: ${HEAD}\nrequest_digest: ${digest(n)}\n${body}\n`;

  function setup(
    events: Array<{
      n: number;
      recordedAt: string;
      attempt?: number;
      body: string;
      mutate?: "unreadable" | "digest" | "pr";
    }>,
  ) {
    const root = mkdtempSync(join(tmpdir(), "ut-hpg-c-"));
    execFileSync("git", ["init", "-q"], { cwd: root, stdio: "ignore", windowsHide: true });
    mkdirSync(dirname(reviewCustodyAuditPath(root)), { recursive: true });
    const lines = events.map((item) => {
      const text = envelope(item.n, item.body, item.mutate === "pr" ? PR + 1 : PR);
      const verdictPath = join(root, `v${item.n}.txt`);
      if (item.mutate !== "unreadable") writeFileSync(verdictPath, text, "utf8");
      const verdictDigest = createHash("sha256")
        .update(item.mutate === "digest" ? `${text}x` : text)
        .digest("hex");
      return JSON.stringify({
        kind: "attempt_completed",
        requestDigest: digest(item.n),
        attempt: item.attempt ?? 1,
        exactHead: HEAD,
        verdictPath,
        recordedAt: item.recordedAt,
        provider: "claude",
        model: "m",
        exitCode: 0,
        receiptFileDigest: digest(item.n).replace(/^./u, "f"),
        verdictDigest,
      });
    });
    writeFileSync(reviewCustodyAuditPath(root), `${lines.join("\n")}\n`, "utf8");
    return root;
  }
  const texts = (root: string) =>
    readPolicyCustody(root, PR, HEAD).map((r) =>
      r.verdictText.includes("VIOLATION") ? "V" : r.verdictText === "" ? "X" : "P",
    );

  it("JSONL追記順を保持し、古い recordedAt の後続違反が最新として拒否される", () => {
    const root = setup([
      { n: 1, recordedAt: "2026-12-15T03:00:00.000Z", body: "POLICY: PASS" },
      { n: 2, recordedAt: "2026-12-15T01:00:00.000Z", body: "POLICY: VIOLATION HP-001" },
    ]);
    try {
      const custody = readPolicyCustody(root, PR, HEAD);
      expect(texts(root)).toEqual(["P", "V"]);
      expect(gate(custody).reasons).toEqual(["policy_violation"]);
    } finally {
      removeTestTree(root);
    }
  });

  it("同じ recordedAt でも attempt / digest による再順序付けをしない", () => {
    const at = "2026-12-15T01:00:00.000Z";
    const root = setup([
      { n: 1, recordedAt: at, attempt: 2, body: "POLICY: VIOLATION HP-001" },
      { n: 2, recordedAt: at, attempt: 2, body: "POLICY: PASS" },
      { n: 3, recordedAt: at, attempt: 1, body: "POLICY: PASS" },
    ]);
    try {
      expect(texts(root)).toEqual(["V", "P", "P"]);
    } finally {
      removeTestTree(root);
    }
  });

  it("最新の記録が読めない・digest 不一致なら、読み飛ばして古い PASS に戻らない (fail-close)", () => {
    for (const mutate of ["unreadable", "digest"] as const) {
      const root = setup([
        { n: 1, recordedAt: "2026-12-15T01:00:00.000Z", body: "POLICY: PASS" },
        { n: 2, recordedAt: "2026-12-15T02:00:00.000Z", body: "POLICY: PASS", mutate },
      ]);
      try {
        expect(texts(root)).toEqual(["P", "X"]);
        expect(gate(readPolicyCustody(root, PR, HEAD)).reasons).toEqual([
          "policy_judgement_missing",
        ]);
      } finally {
        removeTestTree(root);
      }
    }
  });

  it("時刻不明の完了記録はfail-closeし、別 PR の記録は除く", () => {
    const root = setup([
      { n: 1, recordedAt: "2026-12-15T01:00:00.000Z", body: "POLICY: PASS" },
      { n: 2, recordedAt: "not-a-time", body: "POLICY: PASS" },
      {
        n: 3,
        recordedAt: "2026-12-15T09:00:00.000Z",
        body: "POLICY: VIOLATION HP-001",
        mutate: "pr",
      },
    ]);
    try {
      expect(readPolicyCustody(root, PR, HEAD)).toHaveLength(2);
      expect(texts(root)).toEqual(["P", "X"]);
      expect(gate(readPolicyCustody(root, PR, HEAD)).reasons).toEqual(["policy_judgement_missing"]);
    } finally {
      removeTestTree(root);
    }
  });
});
