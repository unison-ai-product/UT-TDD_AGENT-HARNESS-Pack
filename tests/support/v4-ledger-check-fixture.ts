import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";
import { headSnapshotRoot } from "./workspace-roots.ts";

/**
 * 決定台帳の検査 script (CANDIDATE-U-HPG-055〜057) の fixture。最小の台帳・要求・要件・受入と script を、
 * 一時の repo の旧・新どちらかの配置に置く。repo の path は全体の path で書き、file 名はそこから取る。
 */
const SCRIPT = "dev/docs/governance/candidates/v4-ledger-check.mjs";
export const LEDGER = "docs/governance/candidates/v4-decision-ledger.json";
const REQUESTS = "docs/governance/candidates/ut-tdd-concept-v4-requests.md";
const REQUIREMENTS = "docs/governance/candidates/ut-tdd-concept-v4-requirements.md";
const ACCEPTANCE = "docs/governance/candidates/ut-tdd-concept-v4-acceptance.md";
const DEFAULTS = [LEDGER, REQUESTS, REQUIREMENTS, ACCEPTANCE] as const;

export const OLD_DIR = ["docs", "governance", "candidates"].join("/");
export const NEW_DIR = `dev/${OLD_DIR}`;

export interface PolicyChangeRow {
  path: string;
  pr: number;
  target_digest: string;
}

export const ledgerRow = (
  decision_id: string,
  policy_changes: readonly PolicyChangeRow[],
  overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
  decision_id,
  source: { kind: "issue", issue: 1 },
  date: "2026-12-22",
  summary_ja: "fixture の決定",
  status: "active",
  superseded_by: null,
  high_impact: false,
  verified: true,
  maps_to: [],
  out_of_scope_reason: "fixture",
  ...(policy_changes.length > 0 ? { policy_changes } : {}),
  ...overrides,
});

const VALID_LEDGER = [
  ledgerRow("V4D-001", [], { maps_to: ["UTV4-BR-001"], out_of_scope_reason: undefined }),
];

const DOCUMENTS: Record<string, string> = {
  [REQUESTS]: "# 要求\n\n## L1 要求候補\n\n| UTV4-BR-001 | 要求 | V4D-001 |\n",
  [REQUIREMENTS]: "# 要件\n\n## 要件候補\n\n| UTV4-FR-001 | 要件 | UTV4-BR-001 | V4D-001 |\n",
  [ACCEPTANCE]:
    "# 受入\n\n## 受入候補\n\n| UTV4-AC-001 | UTV4-FR-001 | 確認 | 手段 | 合格 | yes | 区分 |\n",
};

const ROADMAP: Record<string, string> = {
  "README.md": [
    "- **0.3.0:** FR-001",
    "- **0.4.0:** なし",
    "- **0.5.0:** なし",
    "- **1.0.0:** なし",
    "- **2.0.0:** なし",
    "- **先送り (0 件):** なし",
    "- **撤回 (0 件):** なし",
    "",
  ].join("\n"),
  "trace/REQUIREMENT_COVERAGE.md": "| UTV4-FR-001 | 0.3.0 | 残す |\n",
  "trace/AC_COVERAGE.md": "| UTV4-AC-001 | UTV4-FR-001 | 確認 | yes | 0.3.0 |\n",
};

/** 変換器が script の既定 path に行う書き換え (移動元の path 全体を移動先へ)。 */
export const rewriteDefaults = (source: string): string =>
  DEFAULTS.reduce(
    (text, path) => text.replaceAll(`"${path}"`, `"${NEW_DIR}/${posix.basename(path)}"`),
    source,
  );

export const checkScriptSource = (): string =>
  readFileSync(join(headSnapshotRoot(), SCRIPT), "utf8");

export function placeLedgerCheck(input: {
  root: string;
  dir: string;
  script?: string;
  ledger?: string;
}): void {
  const put = (path: string, text: string) => {
    mkdirSync(join(input.root, path, ".."), { recursive: true });
    writeFileSync(join(input.root, path), text, "utf8");
  };
  const here = (path: string) => `${input.dir}/${posix.basename(path)}`;
  put(here(SCRIPT), input.script ?? checkScriptSource());
  put(here(LEDGER), input.ledger ?? JSON.stringify(VALID_LEDGER));
  for (const [path, text] of Object.entries(DOCUMENTS)) put(here(path), text);
  for (const [path, text] of Object.entries(ROADMAP)) put(`${input.dir}/v4-roadmap/${path}`, text);
}

export interface CheckRun {
  status: number | null;
  output: string;
}

export function runLedgerCheck(input: {
  root: string;
  dir: string;
  args?: readonly string[];
  cwd?: string;
}): CheckRun {
  const run = spawnSync(
    process.execPath,
    [join(input.root, input.dir, posix.basename(SCRIPT)), ...(input.args ?? [])],
    { cwd: input.cwd ?? input.root, encoding: "utf8" },
  );
  return { status: run.status, output: `${run.stdout}${run.stderr}` };
}

/** 引数なし・repo root からの相対・絶対の 3 経路。 */
export const routeArgs = (root: string, dir: string): Record<string, string[]> => {
  const relative = DEFAULTS.map((path) => `${dir}/${posix.basename(path)}`);
  return { none: [], relative, absolute: relative.map((path) => join(root, path)) };
};

export function gitIn(root: string, ...args: string[]): string {
  return execFileSync(
    "git",
    [
      "-C",
      root,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "-c",
      "core.autocrlf=false",
      ...args,
    ],
    { encoding: "utf8" },
  ).trim();
}
