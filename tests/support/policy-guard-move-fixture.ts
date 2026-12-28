import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RestructureMovePin } from "../../src/github/design-protection-restructure-move.ts";
import { SystemGitCommandPort } from "../../src/github/git-diff.ts";
import { runPolicyStageACommand } from "../../src/github/policy-guard-cli.ts";
import { sha256Hex } from "../../src/shared/decision-ledger.ts";
import {
  commit,
  fixtureMoveDesign,
  fixturePinSource,
  fixtureRepositoryPlacement,
  writeRepoFile,
} from "./design-protection-restructure-fixture.ts";
import { gitTextRaw as git } from "./git.ts";

/**
 * 再編の移動 PR の段 A・段 B (CANDIDATE-U-HPG-042〜052) の fixture。一時の git repo に、merge-base
 * (移動表・pin・RP の行・許可した pin の一覧を持つ) と、移動後の head を作る。
 */
export const PR = 4242;
export const POLICY = "docs/governance/harness-policy.md";
export const LEDGER = "docs/governance/candidates/v4-decision-ledger.json";
export const RULES = "docs/governance/rules.md";
export const STILL = "docs/governance/still.md";
export const SIZE_BASELINE = "docs/governance/fixture-size-baseline.json";
export const OWNER_BASELINE = "docs/governance/fixture-owner-baseline.json";
export const MOVED_TEST = "tests/a.test.ts";
export const DIR_TEST = "tests/unit/b.test.ts";
export const UNMOVED = "src/c.ts";

const MIGRATION = "docs/governance/candidates/v4-roadmap/migration";
const TABLE = `${MIGRATION}/issue9999-move-table-fixture.json`;
const HAND_EDITS = `${MIGRATION}/issue9999-move-hand-edits-fixture.json`;
const RP = "docs/design/harness/L4-basic-design/repository-placement.md";
const MOVE_DESIGN = "docs/design/harness/L6-function-design/design-protection-restructure-move.md";
const PIN_SOURCE = "src/github/design-protection.ts";

export const moved = (path: string): string => `dev/${path}`;
const FILE_MOVES = [OWNER_BASELINE, SIZE_BASELINE, POLICY, RULES, MOVED_TEST];
/** 移動表の行。from の UTF-8 bytes の昇順。`tests/unit` は dir の行。 */
const MOVES = [
  ...FILE_MOVES.map((from) => ({ from, to: moved(from), kind: "file" })),
  { from: "tests/unit", to: "dev/tests/unit", kind: "dir" },
].toSorted((left, right) => Buffer.compare(Buffer.from(left.from), Buffer.from(right.from)));

export const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;
export const POLICY_BASE = "# policy\n### HP-001 a\n### HP-002 b\n### HP-008 c\n参照: docs/x\n";
export const POLICY_HEAD = POLICY_BASE.replace("docs/x", "dev/docs/x");
export const UNCHANGED_LINE = "移動でも変わらない行";
export const RULES_BASE = `# rules\n${UNCHANGED_LINE}\n参照: docs/y\n別の行\n参照: docs/z\n`;
export const RULES_HEAD = RULES_BASE.replaceAll("docs/", "dev/docs/");

export const sizeBaseline = (entries: Record<string, number>): string =>
  json({ schemaVersion: 1, files: entries });
export const ownerBaseline = (paths: readonly string[]): string => json({ allowed: paths });

export const TARGET_PATHS = [
  ...[OWNER_BASELINE, SIZE_BASELINE, POLICY, RULES].flatMap((path) => [path, moved(path)]),
  "CLAUDE.md",
];

export const policyRow = (
  paths: readonly string[] = TARGET_PATHS,
  overrides: Record<string, unknown> = {},
  pr = PR,
): Record<string, unknown> => ({
  decision_id: "V4D-900",
  status: "active",
  verified: true,
  source: { kind: "issue", issue: 1 },
  policy_changes: paths.map((path) => ({ path, pr, target_digest: sha256Hex(POLICY_HEAD) })),
  ...overrides,
});

export interface MoveScenario {
  /** merge-base の本文の差し替え。null は file を置かない。 */
  base?: Record<string, string | null>;
  /** 移動後の head の本文の差し替え。null は削除。 */
  head?: Record<string, string | null>;
  ledger?: readonly Record<string, unknown>[];
}

export interface MoveRepo {
  root: string;
  base: string;
  head: string;
  pin: RestructureMovePin;
  dispose(): void;
}

function put(root: string, files: Record<string, string | null>): void {
  for (const [path, text] of Object.entries(files))
    if (text === null) rmSync(join(root, path), { force: true });
    else writeRepoFile(root, path, text);
}

export function makePolicyMoveRepo(scenario: MoveScenario = {}): MoveRepo {
  const root = mkdtempSync(join(tmpdir(), "ut-hpg-move-"));
  git(root, "init", "--quiet");
  git(root, "config", "user.email", "t@example.com");
  git(root, "config", "user.name", "t");
  git(root, "config", "core.autocrlf", "false");
  put(root, {
    [POLICY]: POLICY_BASE,
    [RULES]: RULES_BASE,
    [STILL]: "# still\n",
    "CLAUDE.md": "docs/governance\n",
    [LEDGER]: json(scenario.ledger ?? [policyRow()]),
    [SIZE_BASELINE]: sizeBaseline({ [MOVED_TEST]: 10, [DIR_TEST]: 20, [UNMOVED]: 30 }),
    [OWNER_BASELINE]: ownerBaseline([RULES, UNMOVED]),
    [MOVED_TEST]: "a\n",
    [DIR_TEST]: "b\n",
    [UNMOVED]: "c\n",
    [RP]: fixtureRepositoryPlacement(null),
    [MOVE_DESIGN]: fixtureMoveDesign(null),
    [PIN_SOURCE]: fixturePinSource(null),
  });
  const t0 = commit(root, "T0");

  const table = json({ schema_version: 1, base_commit: t0, moves: MOVES });
  const handEdits = json({ schema_version: 1, move_table_sha256: sha256Hex(table), files: [] });
  const pin: RestructureMovePin = {
    moveTablePath: TABLE,
    moveTableSha256: sha256Hex(table),
    handEditsPath: HAND_EDITS,
    handEditsSha256: sha256Hex(handEdits),
    codemodEntryPath: "scripts/fixture-codemod.mjs",
    resolutionsSha256: null,
  };
  const pinned = {
    [TABLE]: table,
    [HAND_EDITS]: handEdits,
    [RP]: fixtureRepositoryPlacement({ path: TABLE, digest: pin.moveTableSha256, baseCommit: t0 }),
    [MOVE_DESIGN]: fixtureMoveDesign(pin),
    [PIN_SOURCE]: fixturePinSource(pin),
  };
  put(root, { ...pinned, ...scenario.base });
  const base = commit(root, "merge-base");
  git(root, "update-ref", "refs/remotes/origin/main", base);

  for (const path of [...FILE_MOVES, DIR_TEST]) rmSync(join(root, path), { force: true });
  put(root, {
    ...pinned,
    [moved(POLICY)]: POLICY_HEAD,
    [moved(RULES)]: RULES_HEAD,
    "CLAUDE.md": "dev/docs/governance\n",
    [moved(SIZE_BASELINE)]: sizeBaseline({
      [moved(MOVED_TEST)]: 10,
      [moved(DIR_TEST)]: 20,
      [UNMOVED]: 30,
    }),
    [moved(OWNER_BASELINE)]: ownerBaseline([moved(RULES), UNMOVED]),
    [moved(MOVED_TEST)]: "a\n",
    [moved(DIR_TEST)]: "b\n",
    ...scenario.head,
  });
  const head = commit(root, "move");
  return { root, base, head, pin, dispose: () => rmSync(root, { recursive: true, force: true }) };
}

export interface StageAOutcome {
  code: number;
  ids: string[];
  findings: { id: string; code: string; detail: string; path?: string }[];
}

/** 実装の入口から段 A を実行する。`pin` を省くと fixture の pin を使う。 */
export async function stageA(
  repo: MoveRepo,
  pin: RestructureMovePin | null = repo.pin,
): Promise<StageAOutcome> {
  const lines: string[] = [];
  const code = await runPolicyStageACommand(
    [
      "--base",
      repo.base,
      "--head",
      repo.head,
      "--pr",
      String(PR),
      "--pr-head-sha",
      repo.head,
      "--json",
    ],
    {
      git: new SystemGitCommandPort(repo.root),
      write: (line) => lines.push(line),
      status: null,
      pin,
    },
  );
  const { findings } = JSON.parse(lines[0] ?? "") as Pick<StageAOutcome, "findings">;
  return { code, findings, ids: [...new Set(findings.map((finding) => finding.id))].sort() };
}
