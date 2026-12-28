import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { GitChange } from "../src/github/git-diff.ts";
import {
  type BaselineSnapshot,
  checkPolicyStageA,
  type PoLedgerEvidence,
  type PolicyGuardConfig,
  type PolicyStageAInput,
  type ProvenancePort,
} from "../src/github/policy-guard.ts";

/**
 * Harness Policy Guard 段 A (issue #2556)。L7: docs/test-design/harness/L7-harness-policy-guard-test-design.md §3。
 * oracle: CANDIDATE-U-HPG-001〜010。純粋関数なので network・LLM・実 git を使わない。
 */
const DEFAULT: PolicyGuardConfig = {
  policyPath: "docs/governance/harness-policy.md",
  idPrefix: "HP",
};
const PRODUCT: PolicyGuardConfig = {
  policyPath: "docs/policy/product-policy.md",
  idPrefix: "PP",
};

const modified = (path: string): GitChange => ({ kind: "modified", path });
const acceptingPort: ProvenancePort = { verify: () => ({ ok: true }) };
const evidence = (): PoLedgerEvidence => ({ ledgerText: "[]", policyHeadDigest: "0".repeat(64) });
const input = (overrides: Partial<PolicyStageAInput> = {}): PolicyStageAInput => ({
  config: DEFAULT,
  changes: [],
  prNumber: 7,
  ledger: null,
  provenance: acceptingPort,
  baselines: [],
  ...overrides,
});
const baseline = (path: string, base: unknown, head: unknown): BaselineSnapshot => ({
  path,
  base: base === null ? null : JSON.stringify(base),
  head: head === null ? null : JSON.stringify(head),
});
const ids = (result: ReturnType<typeof checkPolicyStageA>) => result.findings.map((f) => f.id);

describe("段 A: ポリシー文書の改変 (HP-008)", () => {
  it("CANDIDATE-U-HPG-001: 台帳の証拠が取得できないポリシー文書の変更は failure", () => {
    const result = checkPolicyStageA(input({ changes: [modified(DEFAULT.policyPath)] }));
    expect(result.state).toBe("failure");
    expect(ids(result)).toEqual(["HP-008"]);
    expect(result.findings[0]?.code).toBe("po_record_missing");
  });

  it("CANDIDATE-U-HPG-002: port が台帳の行を受理すれば通る", () => {
    const result = checkPolicyStageA(
      input({ changes: [modified(DEFAULT.policyPath)], ledger: evidence() }),
    );
    expect(ids(result)).toEqual([]);
    expect(result.state).toBe("pending");
  });

  it("CANDIDATE-U-HPG-004: port が行を受理しなければ拒否 (自己申告だけを信用しない)", () => {
    const rejecting: ProvenancePort = { verify: () => ({ ok: false, reason: "forged" }) };
    const result = checkPolicyStageA(
      input({
        changes: [modified(DEFAULT.policyPath)],
        ledger: evidence(),
        provenance: rejecting,
      }),
    );
    expect(result.findings[0]?.code).toBe("provenance_rejected");
  });

  it("CANDIDATE-U-HPG-009: 出どころ検査の port が無い・例外のときは record があっても fail-close", () => {
    const throwing: ProvenancePort = {
      verify: () => {
        throw new Error("boom");
      },
    };
    for (const [provenance, code] of [
      [null, "provenance_port_unavailable"],
      [throwing, "provenance_port_error"],
    ] as const) {
      const result = checkPolicyStageA(
        input({ changes: [modified(DEFAULT.policyPath)], ledger: evidence(), provenance }),
      );
      expect(result.state).toBe("failure");
      expect(result.findings[0]?.code).toBe(code);
    }
  });

  it("CANDIDATE-U-HPG-009: 名前の変更・削除でもポリシー文書の変更として扱う (迂回の拒否)", () => {
    const renamedAway: GitChange = { kind: "renamed", from: DEFAULT.policyPath, path: "x.md" };
    const deleted: GitChange = { kind: "deleted", path: DEFAULT.policyPath };
    for (const change of [renamedAway, deleted]) {
      expect(checkPolicyStageA(input({ changes: [change] })).findings[0]?.id).toBe("HP-008");
    }
  });
});

describe("段 A: baseline の引き上げ (HP-002)", () => {
  const path = "docs/governance/code-size-baseline.json";

  it("CANDIDATE-U-HPG-005: 数値の上限が増える変更は failure", () => {
    const result = checkPolicyStageA(
      input({
        changes: [modified(path)],
        baselines: [baseline(path, { "src/a.ts": { lines: 500 } }, { "src/a.ts": { lines: 501 } })],
      }),
    );
    expect(result.state).toBe("failure");
    expect(ids(result)).toEqual(["HP-002"]);
  });

  it("CANDIDATE-U-HPG-005: 上限なし (null) だった値に数値を入れる変更も引き上げ", () => {
    const result = checkPolicyStageA(
      input({
        changes: [modified(path)],
        baselines: [baseline(path, { "src/a.ts": { lines: null } }, { "src/a.ts": { lines: 9 } })],
      }),
    );
    expect(ids(result)).toEqual(["HP-002"]);
  });

  it("CANDIDATE-U-HPG-006: 許容 entry (配列要素・新しい key) が増える変更は failure", () => {
    const array = checkPolicyStageA(
      input({
        changes: [modified("docs/governance/oracle-test-trace-baseline.json")],
        baselines: [
          baseline(
            "docs/governance/oracle-test-trace-baseline.json",
            { legacy: ["A"] },
            { legacy: ["A", "B"] },
          ),
        ],
      }),
    );
    const key = checkPolicyStageA(
      input({
        changes: [modified(path)],
        baselines: [
          baseline(
            path,
            { "src/a.ts": { lines: 1 } },
            { "src/a.ts": { lines: 1 }, "src/b.ts": { lines: 9 } },
          ),
        ],
      }),
    );
    expect(ids(array)).toEqual(["HP-002"]);
    expect(ids(key)).toEqual(["HP-002"]);
  });

  it("CANDIDATE-U-HPG-006: 1 件消して別の 1 件を足す (件数は同じ) 変更も、集合差で検出する", () => {
    const result = checkPolicyStageA(
      input({
        changes: [modified("docs/governance/oracle-test-trace-baseline.json")],
        baselines: [
          baseline(
            "docs/governance/oracle-test-trace-baseline.json",
            { legacy: ["A", "B"] },
            { legacy: ["A", "C"] },
          ),
        ],
      }),
    );
    expect(ids(result)).toEqual(["HP-002"]);
  });

  it("CANDIDATE-U-HPG-006: 新しい baseline file は空でなければ許容の新設、名前の変更でも同じ", () => {
    const fresh = checkPolicyStageA(
      input({
        changes: [{ kind: "renamed", from: path, path: "docs/governance/renamed-baseline.json" }],
        baselines: [
          baseline(path, { "src/a.ts": { lines: 1 } }, null),
          baseline("docs/governance/renamed-baseline.json", null, { "src/a.ts": { lines: 1 } }),
        ],
      }),
    );
    expect(ids(fresh)).toEqual(["HP-002"]);
  });

  it("CANDIDATE-U-HPG-027: 既存 key の false -> true や文字列の変更は許容の有効化として拒否する", () => {
    const flag = checkPolicyStageA(
      input({
        changes: [modified(path)],
        baselines: [baseline(path, { allow: { A: false } }, { allow: { A: true } })],
      }),
    );
    expect(ids(flag)).toEqual(["HP-002"]);
    const text = checkPolicyStageA(
      input({
        changes: [modified(path)],
        baselines: [baseline(path, { allow: { A: "x" } }, { allow: { A: "y" } })],
      }),
    );
    expect(ids(text)).toEqual(["HP-002"]);
  });

  it("CANDIDATE-U-HPG-007: 数値と許容 entry が減る変更、版数・注釈の変更は通る (pending)", () => {
    const result = checkPolicyStageA(
      input({
        changes: [modified(path), modified("docs/governance/oracle-test-trace-baseline.json")],
        baselines: [
          baseline(
            path,
            { "src/a.ts": { lines: 500 }, "src/b.ts": { lines: 9 } },
            { "src/a.ts": { lines: 400 } },
          ),
          baseline(
            "docs/governance/oracle-test-trace-baseline.json",
            { schemaVersion: 2, _comment: "a", legacy: ["A", "B"] },
            { schemaVersion: 3, _comment: "b", legacy: ["A"] },
          ),
        ],
      }),
    );
    expect(ids(result)).toEqual([]);
    expect(result.state).toBe("pending");
  });

  it("CANDIDATE-U-HPG-005: 読めない・JSON でない・内容が渡されない baseline は fail-close", () => {
    const broken: BaselineSnapshot = { path, base: "{}", head: "{not json" };
    const brokenBase: BaselineSnapshot = { path, base: "{not json", head: "{}" };
    for (const baselines of [[broken], [brokenBase], []]) {
      const result = checkPolicyStageA(input({ changes: [modified(path)], baselines }));
      expect(result.state).toBe("failure");
      expect(ids(result)).toEqual(["HP-002"]);
    }
  });
});

describe("段 A: 再編後の配置 (dev/docs/) でも検査対象が減らない (#2868)", () => {
  const relocated = (path: string) => `dev/${path}`;

  it("CANDIDATE-U-HPG-008: 新配置の統制文書・候補・guard 自身の設計も対象、対象外の path は拾わない", () => {
    for (const path of [
      "docs/governance/candidates/v4-roadmap/a.json",
      "docs/governance/operating-rules-general.md",
      "docs/governance/dependency-registry.json",
      "docs/design/harness/L6-function-design/harness-policy-guard.md",
    ]) {
      for (const placed of [path, relocated(path)])
        expect(checkPolicyStageA(input({ changes: [modified(placed)] })).targeted, placed).toBe(
          true,
        );
    }
    // 移動表の keep で旧配置に残る file も対象のまま。
    const kept = "docs/governance/candidates/v4-roadmap/migration/a.json";
    expect(checkPolicyStageA(input({ changes: [modified(kept)] })).targeted).toBe(true);
    for (const path of [
      "dev/docs/design/harness/L6-function-design/x.md",
      "dev/docs/test-design/harness/L7-unit/x.md",
      "dev/CLAUDE.md",
      "dev/dev/docs/governance/x.md",
      "product/docs/governance/x.md",
      "dev/tests/docs/governance/x.md",
    ])
      expect(checkPolicyStageA(input({ changes: [modified(path)] })).targeted, path).toBe(false);
  });

  it("CANDIDATE-U-HPG-009: 新配置のポリシー文書の変更も HP-008 (設定が旧・新どちらの path でも)", () => {
    for (const policyPath of [DEFAULT.policyPath, relocated(DEFAULT.policyPath)])
      for (const path of [DEFAULT.policyPath, relocated(DEFAULT.policyPath)]) {
        const config = { ...DEFAULT, policyPath };
        const result = checkPolicyStageA(input({ config, changes: [modified(path)] }));
        expect(ids(result), `${policyPath} <- ${path}`).toEqual(["HP-008"]);
      }
  });

  it("CANDIDATE-U-HPG-005: 新配置の baseline の引き上げも failure、redteam の台帳は除外のまま", () => {
    const raise = (path: string) =>
      checkPolicyStageA(
        input({ changes: [modified(path)], baselines: [baseline(path, { a: 1 }, { a: 2 })] }),
      );
    expect(ids(raise("dev/docs/governance/code-size-baseline.json"))).toEqual(["HP-002"]);
    for (const path of [
      "docs/governance/redteam-baseline.json",
      "dev/docs/governance/redteam-baseline.json",
    ])
      expect(raise(path), path).toMatchObject({ targeted: true, state: "pending" });
  });
});

describe("段 A: 対象判定と設定", () => {
  it("CANDIDATE-U-HPG-008: src と test-design だけの PR は対象外で success、対象で違反なしは pending", () => {
    const outside = checkPolicyStageA(
      input({
        changes: [
          modified("src/a.ts"),
          modified("docs/test-design/harness/x.md"),
          modified("docs/design/harness/L6-function-design/x.md"),
        ],
      }),
    );
    expect(outside).toMatchObject({ targeted: false, state: "success", description: "対象外" });
    for (const path of [
      "docs/governance/candidates/v4-roadmap/a.json",
      "docs/governance/operating-rules-general.md",
      "CLAUDE.md",
      ".claude/CLAUDE.md",
      "AGENTS.md",
      "docs/design/harness/L6-function-design/harness-policy-guard.md",
    ]) {
      expect(checkPolicyStageA(input({ changes: [modified(path)] })).state).toBe("pending");
    }
  });

  it("CANDIDATE-U-HPG-008: 結果は変更・record・port・baseline だけで決まり、同じ入力は同じ結果 (本文を入力に持たない)", () => {
    const a = input({ changes: [modified(DEFAULT.policyPath)] });
    expect(checkPolicyStageA(a)).toEqual(checkPolicyStageA({ ...a }));
    expect(Object.keys(a).sort()).toEqual(
      ["baselines", "changes", "config", "ledger", "prNumber", "provenance"].sort(),
    );
    const source = readFileSync("src/github/policy-guard.ts", "utf8");
    expect(source).not.toMatch(/prBody|pullRequestBody|approval|approver|label/iu);
  });

  it("CANDIDATE-U-HPG-010: 別 path・別接頭辞の設定では、その path の変更が PP-008 になる", () => {
    const result = checkPolicyStageA(
      input({ config: PRODUCT, changes: [modified(PRODUCT.policyPath)] }),
    );
    expect(result.state).toBe("failure");
    expect(ids(result)).toEqual(["PP-008"]);
    // 既定の path は、この設定では ポリシー文書ではない (HP-008 は出ない)。
    const defaultPath = checkPolicyStageA(
      input({ config: PRODUCT, changes: [modified(DEFAULT.policyPath)] }),
    );
    expect(ids(defaultPath)).toEqual([]);
  });

  it("CANDIDATE-U-HPG-010: 設定が不正なら fail-close し、guard の本体に既定の path と接頭辞を埋め込まない", () => {
    for (const config of [
      { policyPath: "", idPrefix: "HP" },
      { policyPath: "../x.md", idPrefix: "HP" },
      { policyPath: "a.md", idPrefix: "hp-" },
    ]) {
      expect(checkPolicyStageA(input({ config, changes: [] })).state).toBe("failure");
    }
    for (const file of ["src/github/policy-guard.ts", "src/github/policy-guard-baseline.ts"]) {
      const source = readFileSync(file, "utf8");
      expect(source).not.toContain("harness-policy.md");
      expect(source).not.toMatch(/["']HP["']/u);
    }
  });
});
