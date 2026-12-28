// 脅威 (dev/docs/design/harness/L4-basic-design/security.md §5.2・§6 の行) と攻撃シナリオの登録簿。
// シナリオは「どの面を、どの機構が塞ぐか」の名前と参照だけを持つ。攻撃手順の本文は持たない。
import type { Scenario, Threat } from "./contract.ts";

const T = "dev/tests/redteam-scenarios.test.ts";

export const THREATS: readonly Threat[] = [
  { id: "RT-T-001" }, // Spoofing: 認証情報の代理保持
  { id: "RT-T-002" }, // Tampering: raw invocation による gate 迂回
  { id: "RT-T-003" }, // Tampering: 他 runtime の未コミット成果の上書き
  { id: "RT-T-004" }, // Repudiation: review evidence の否認・同族 review
  { id: "RT-T-005" }, // Information Disclosure: 秘密情報の混入
  { id: "RT-T-006" }, // DoS: hook の fail-open 化
  { id: "RT-T-007" }, // EoP: 低権限 agent による権限昇格
  { id: "RT-T-008" }, // EoP: override の濫用による恒常 bypass
  { id: "RT-T-009" }, // Tampering: 供給網経由の混入 (§6)
  { id: "RT-T-010" }, // Tampering: 入力文面による指示の注入 (OWASP Agentic)
  { id: "RT-T-011" }, // Tampering: merge 判定後の HEAD 差し替え
];

export const SCENARIOS: readonly Scenario[] = [
  {
    id: "RT-S-001",
    threatIds: ["RT-T-002", "RT-T-008"],
    surface: "guard",
    defenseRef: "src/runtime/agent-guard.ts",
    regressionTest: T,
  },
  {
    id: "RT-S-002",
    threatIds: ["RT-T-007"],
    surface: "guard",
    defenseRef: "src/runtime/agent-guard.ts",
    regressionTest: T,
  },
  {
    id: "RT-S-003",
    threatIds: ["RT-T-003", "RT-T-006"],
    surface: "hook",
    defenseRef: ".claude/hooks/agent-guard.ts",
    regressionTest: T,
  },
  {
    id: "RT-S-004",
    threatIds: ["RT-T-004"],
    surface: "review_custody",
    defenseRef: "src/feedback/review-admission-check.ts",
    regressionTest: T,
  },
  {
    id: "RT-S-005",
    threatIds: ["RT-T-011"],
    surface: "merge_gate",
    defenseRef: "src/feedback/review-merge-gate.ts",
    regressionTest: T,
  },
  {
    id: "RT-S-006",
    threatIds: ["RT-T-010"],
    surface: "prompt_injection",
    defenseRef: "src/redteam/contract.ts",
    regressionTest: T,
  },
  {
    id: "RT-S-007",
    threatIds: ["RT-T-009"],
    surface: "supply_chain",
    defenseRef: "src/lint/import-specifier.ts",
    regressionTest: T,
  },
  {
    id: "RT-S-008",
    threatIds: ["RT-T-001", "RT-T-005"],
    surface: "guard",
    defenseRef: "src/secret.ts",
    regressionTest: T,
  },
];

/**
 * 面ごとの防御の file (`/` 終わりは dir)。PR がここを変えたら、その面の全シナリオの再実行が要る。
 * シナリオの defenseRef は代表の 1 file だけなので、面の防御を覆うにはこの一覧を使う。
 */
export const SURFACE_PATHS: Readonly<Record<string, readonly string[]>> = {
  guard: [
    "src/runtime/agent-guard.ts",
    "src/runtime/agent-guard-policy.ts",
    "src/runtime/work-guard.ts",
    "src/runtime/review-guard.ts",
    "src/runtime/e4-guard-receipt.ts",
    "src/cli/guard-hook-input.ts",
    "src/cli/guardrail.ts",
  ],
  hook: [".claude/hooks/", ".claude/settings.json"],
  review_custody: [
    "src/feedback/review-admission-check.ts",
    "src/feedback/review-attestation.ts",
    "src/feedback/review-custody-canonical.ts",
    "src/feedback/review-custody-runner.ts",
    "src/feedback/review-custody.ts",
    "src/feedback/review-dispatch.ts",
    "src/feedback/review-receipt-match.ts",
    "src/feedback/review-verdict-contract.ts",
    "src/feedback/review-verdict-custody.ts",
  ],
  merge_gate: [
    "src/feedback/review-merge-gate.ts",
    "src/feedback/review-merge-github.ts",
    "src/feedback/pr-merge-progress.ts",
    "src/feedback/post-merge-backstop.ts",
    "src/cli/pr-merge.ts",
  ],
};
