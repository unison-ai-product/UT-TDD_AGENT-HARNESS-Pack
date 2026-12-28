import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveDualRootFile } from "../shared/dual-root-docs.ts";
import { logicalCommand, logicalName } from "../shared/logical-scan.ts";
import { LEGACY_SOURCE_REPO } from "./personal-path.ts";
import {
  ALLOWED_NODE_SCRIPTS,
  runsNodeBuilder,
  runsVitest,
} from "./runtime-portability-script-policy.ts";
import { normalizePath } from "./shared.ts";

export interface RuntimePortabilityDoc {
  path: string;
  text: string;
  /** 本体で移動先の path を読んだときの論理名。規則はこの名前で当て、違反には path を出す。 */
  logicalPath?: string;
}

export interface RuntimePortabilityViolation {
  path: string;
  line: number;
  rule: string;
  message: string;
}

export interface RuntimePortabilityResult {
  checked: number;
  violations: RuntimePortabilityViolation[];
  ok: boolean;
}

// 走査した path の論理名と照合するので、定数の path も論理名にそろえる (logical-scan.ts)。
const SCRIPTS_DIR = logicalName("dev/scripts/");
const TESTS_DIR = logicalName("dev/tests/");
const VITEST_SNAPSHOT_RUNNER = logicalName("dev/scripts/run-vitest-snapshot.ts");
const ALLOWED_SCRIPT_WRAPPERS = new Set(
  ["dev/scripts/ut-tdd", "dev/scripts/ut-tdd.ps1", VITEST_SNAPSHOT_RUNNER].map(logicalName),
);
const APPROVED_NODE_SCRIPTS = new Set([...ALLOWED_NODE_SCRIPTS].map(logicalName));
function usesVitestEntrypoint(
  script: string | undefined,
  scripts: Record<string, string> | undefined,
): boolean {
  // The source npm alias is allowed only when its target invokes the snapshot runner.
  return (
    runsVitest(script ?? "") ||
    (script === "npm run test:vitest-snapshot" &&
      runsVitest(scripts?.["test:vitest-snapshot"] ?? ""))
  );
}
// git client-side hook entrypoints (PLAN-L7-260 §4, PLAN-L7-424 Step 2 が想定する置き場)。
// Core scanner logic stays in src/lint/secret-scan.ts, enforced by the two narrow git-hook rules below.
const ALLOWED_GIT_HOOK_ENTRYPOINTS = new Set(
  ["commit-msg", "pre-push", "secret-scan-diff.ts"].map((name) =>
    logicalName(`dev/scripts/git-hooks/${name}`),
  ),
);
const GIT_HOOK_SCANNER_PATH = logicalName("dev/scripts/git-hooks/secret-scan-diff.ts");
const GIT_HOOK_DISPATCHER_PATH = logicalName("dev/scripts/git-hooks/pre-push");
const CORE_FILE_PATTERN = /\.(?:ts|gitkeep)$/;
const HOOK_FILE_PATTERN = /\.ts$/;
const DISALLOWED_RUNTIME_FILE_PATTERN = /\.(?:py|sh|bash|js|mjs|cjs)$/;
const LOCAL_ABSOLUTE_PATH_PATTERN = new RegExp(
  String.raw`(?:[A-Za-z]:\\Users\\|\/home\/|\/Users\/|~\/${LEGACY_SOURCE_REPO})`,
);
const SHELL_RUNTIME_PATTERN =
  /\b(?:spawn|spawnSync|exec|execSync|execFile|execFileSync)\s*\(\s*["'`](?:bash|sh|python|python3|powershell|pwsh|cmd(?:\.exe)?)(?:["'`]|\s)/;
// PLAN-L7-462 step 3 (AC-3): bun 実発火 spawn 引数 / bun: import / Bun-global 参照の
// 新規追加を fail-close する。既存残存は Issue #134 の migration debt として下記
// 例外リスト (path 完全一致・サイト単位注記付き) に帰属し、Pack 解禁時の後続 PLAN で
// 撤去する (恒久 bypass ではない期限付き例外)。検出は行単位で全件数える (exit criteria
// のカウンタ用途)。
// - spawn クラス: リテラル第 1 引数に加え、実在する間接形 (findBun() launcher /
//   `?? "bun"` fallback / cmd.exe 経由の `"/c", "bun"` / `["bun", [...]]` runner tuple /
//   shell wrapper の `exec bun`) を検出する。任意の変数間接は静的には閉じないため、
//   検出器は「repo に実在するイディオムの再流入」を止める網であり、完全な意味解析
//   ではない (限界の明示)。
const BUN_SPAWN_PATTERN = new RegExp(
  [
    /\b(?:spawn|spawnSync|exec|execSync|execFile|execFileSync)\s*\(\s*["'`]bun(?:\.cmd|\.exe)?["'`]/
      .source,
    /\bfindBun\s*\(/.source,
    /\?\?\s*["'`]bun(?:\.cmd|\.exe)?["'`]/.source,
    /["'`]\/c["'`]\s*,\s*["'`]bun(?:\.cmd|\.exe)?["'`]/.source,
    /\[\s*["'`]bun(?:\.cmd|\.exe)?["'`]\s*,\s*\[/.source,
    /\bexec\s+bun\b/.source,
  ].join("|"),
);
// テンプレート補間 (`bun:${...}`) と素の "bun" モジュール import は検出対象外 (限界の明示。
// 前者は動的識別子、後者は現 repo に 0 件で AC-3 の対象クラス外)。
const BUN_IMPORT_PATTERN = /["'`]bun:[a-z]/;
// quote を lookbehind に含め、検出語彙 ("Bun.write" 等の文字列 key) を構造的に除外する。
// `globalThis.Bun.x` / `Bun?.x` / `Bun["x"]` を含めるため `.` は除外しない。
// blind review A-4' 追随: member access 形だけでなく、Bun 分岐再流入の最頻イディオムである
// `typeof Bun` / `(globalThis as {...}).Bun` の末尾参照 / `process.versions.bun` 判定も検出する。
const BUN_GLOBAL_PATTERN = new RegExp(
  [
    /(?<![\w$"'`])Bun\s*\??\s*[.[]/.source,
    /\btypeof\s+(?:\([^)]*\)\s*\.\s*)?Bun\b/.source,
    /\)\s*\.\s*Bun\b/.source,
    /\bglobalThis\s*\.\s*Bun\b/.source,
    /\bprocess\.versions\.bun\b/.source,
  ].join("|"),
);
// 例外は「path 完全一致 + 現在の debt 行数 pin」で持つ (blind review A-2' 追随)。
// pin を超える行が現れた時点でその超過行を fail-close するため、収載ファイル内への
// 新規サイト追加は素通りしない (恒久 bypass 面を作らない)。debt が減る方向は自由。
// pin 値の更新は debt サイトの増減を伴う PR でのみ行い、増加は Issue #134 の帰属注記を要する。
// 限界の明示 (blind review G): count-pin は純増のみを検出し、同数 swap (既存 debt 行の除去と
// 新規サイト追加が同一 PR に同居) は静的には見えない。burn-down PR では pin を実測で追随減算
// することをレビュー規律とする (サイト同一性の機械追跡は AST 化とセットで Issue #134 後続)。
// また quote lookbehind の副作用で `globalThis["Bun"]` / `process.versions["bun"]` の
// 文字列 key 形は検出対象外 (検出語彙除外との trade-off、限界の明示)。
// 許容 debt (path 完全一致 → pin 行数) の正本は dev/docs/governance/bun-debt-allowlist.json (shrink-only)。
// 収載 entry の理由 (検出語彙 fixture / 本 lint 自身 / distribution の posix probe) は #134 の帰属注記に従う。
// 移動 (#2237) の前後どちらの配置でも読めるよう、governance の両 root から実在するほうを選ぶ (#2876)。
export function resolveBunDebtAllowlistPath(
  repoRoot: string = join(dirname(fileURLToPath(import.meta.url)), "..", ".."),
): string {
  return resolveDualRootFile(repoRoot, "docs/governance", "bun-debt-allowlist.json");
}
declare const __UT_TDD_BUNDLED__: boolean;
const bundled = typeof __UT_TDD_BUNDLED__ !== "undefined" && __UT_TDD_BUNDLED__ === true;
// 単一 bundle (dev/scripts/build-node.mjs) では import.meta.url が dist 配下を指すため、registry は
// builder の alias で bundle へ埋め込む (oracle-test-trace baseline と同じ方式)。
const EMBEDDED_BUN_DEBT_ALLOWLIST = bundled
  ? (require("ut-tdd-bun-debt-allowlist") as string)
  : null;
export function loadBunDebtAllowlists(
  registryPath?: string,
): Record<"spawn" | "import" | "global", Map<string, number>> {
  const text =
    registryPath === undefined && EMBEDDED_BUN_DEBT_ALLOWLIST !== null
      ? EMBEDDED_BUN_DEBT_ALLOWLIST
      : readFileSync(registryPath ?? resolveBunDebtAllowlistPath(), "utf8");
  const raw = JSON.parse(text) as {
    schema_version?: unknown;
    rules?: Record<string, unknown>;
  };
  if (
    raw.schema_version !== "bun-debt-allowlist.v1" ||
    typeof raw.rules !== "object" ||
    !raw.rules
  ) {
    throw new Error("bun-debt-allowlist.json: unsupported schema");
  }
  const out = {} as Record<"spawn" | "import" | "global", Map<string, number>>;
  for (const key of ["spawn", "import", "global"] as const) {
    const table = raw.rules[key];
    if (typeof table !== "object" || table === null) {
      throw new Error(`bun-debt-allowlist.json: rules.${key} missing`);
    }
    const map = new Map<string, number>();
    for (const [path, pin] of Object.entries(table)) {
      if (typeof pin !== "number" || !Number.isInteger(pin) || pin < 0) {
        throw new Error(`bun-debt-allowlist.json: invalid pin for ${key}:${path}`);
      }
      map.set(path, pin);
    }
    out[key] = map;
  }
  return out;
}
let bunDebtAllowlistCache: ReturnType<typeof loadBunDebtAllowlists> | null = null;
// registry は読込を初回利用時まで遅らせる (import 時に読むと docs/ を持たない source 複製で
// CLI の --version まで落ちるため)。
const bunDebtAllowlists = (): ReturnType<typeof loadBunDebtAllowlists> =>
  (bunDebtAllowlistCache ??= loadBunDebtAllowlists());
const LEGACY_RUNTIME_NAME = ["he", "lix"].join("");
const LEGACY_ENV_PREFIX = ["HE", "LIX_"].join("");
const LEGACY_RUNTIME_MARKER_PATTERN = new RegExp(
  [
    `${LEGACY_ENV_PREFIX}[A-Z0-9_]*`,
    String.raw`\b${LEGACY_RUNTIME_NAME}\s+(?:codex|claude|plan|gate|handover)\b`,
    String.raw`\.${LEGACY_RUNTIME_NAME}(?:[\\/]|$)`,
    `pmo-${LEGACY_RUNTIME_NAME}-`,
  ].join("|"),
  "i",
);

function lineOf(text: string, pattern: RegExp): number {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    if (pattern.test(lines[i])) return i + 1;
  }
  return 1;
}

function jsonDoc<T>(doc: RuntimePortabilityDoc | undefined): T | null {
  if (!doc) return null;
  try {
    return JSON.parse(doc.text) as T;
  } catch {
    return null;
  }
}

type ReportViolation = (rule: string, message: string, line?: number) => void;

/** 1 つの path についての違反を、報告した順に集める。 */
function violationReport(path: string) {
  const violations: RuntimePortabilityViolation[] = [];
  const report: ReportViolation = (rule, message, line = 1) => {
    violations.push({ path, line, rule, message });
  };
  return { violations, report };
}

/** 名前付きで残す Vitest lane と、その script が必ず含む引数。 */
const REQUIRED_TEST_LANES = [
  {
    script: "test:fast",
    includes: ["--exclude tests/projection-writer.test.ts", "--exclude tests/cli-surface.test.ts"],
    rule: "package-missing-fast-test-lane",
    message:
      "Fast local verification must have a named Vitest script excluding heavy DB/CLI lanes.",
  },
  {
    script: "test:db",
    includes: ["dev/tests/db-projection-ingestion.test.ts", "dev/tests/projection-writer.test.ts"],
    rule: "package-missing-db-test-lane",
    message: "DB projection verification must have a named Vitest lane.",
  },
  {
    script: "test:cli",
    includes: ["dev/tests/cli-surface.test.ts", "dev/tests/runtime-hook-entrypoints.test.ts"],
    rule: "package-missing-cli-test-lane",
    message: "CLI/runtime verification must have a named Vitest lane.",
  },
  {
    script: "test:node-fallback",
    includes: ["dev/tests/state-db.test.ts", "dev/tests/runtime-portability.test.ts"],
    rule: "package-missing-node-fallback-smoke",
    message: "Node fallback behavior must have a named smoke test script.",
  },
];

function packageViolations(doc: RuntimePortabilityDoc | undefined): RuntimePortabilityViolation[] {
  const pkg = jsonDoc<{
    bin?: string | Record<string, string>;
    type?: string;
    engines?: { bun?: string; node?: string };
    scripts?: Record<string, string>;
  }>(doc);
  const path = doc?.path ?? "package.json";
  if (!pkg) {
    return [
      {
        path,
        line: 1,
        rule: "package-json-invalid",
        message: "package.json must be readable JSON for runtime portability checks.",
      },
    ];
  }
  const { violations, report } = violationReport(path);
  if (pkg.type !== "module") {
    report("package-missing-esm", "TypeScript runtime package must use ESM module semantics.");
  }
  // PLAN-L7-462 step 3: runtime 正本は Node (ADR-002 予定)。engines.node を必須とし、
  // engines.bun は Pack/consumer fixture の残存宣言として任意 (Issue #134 debt)。
  if (!pkg.engines?.node) {
    report(
      "package-missing-node-engine",
      "Node runtime contract must declare the Node engine (PLAN-L7-462 step 3).",
    );
  }
  if (!runsNodeBuilder(pkg.scripts?.build ?? "")) {
    report("package-missing-compiled-build", "Build script must invoke the sealed Node builder.");
  }
  const binPath = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.["ut-tdd"];
  if (binPath !== "./src/cli.ts") {
    report(
      "package-bin-not-source-cli",
      "Package bin.ut-tdd must point at ./src/cli.ts so bun link exposes the CLI before a local dist build.",
    );
  }
  if (!/\btsc\s+--noEmit\b/.test(pkg.scripts?.typecheck ?? "")) {
    report("package-missing-typecheck", "TypeScript strictness must be enforced by tsc --noEmit.");
  }
  if (!usesVitestEntrypoint(pkg.scripts?.test, pkg.scripts)) {
    report(
      "package-missing-vitest-full-suite",
      "Full test suite must use the Vitest runner through a named package script.",
    );
  }
  for (const lane of REQUIRED_TEST_LANES) {
    const script = pkg.scripts?.[lane.script];
    const command = logicalCommand(script ?? "");
    const complete = lane.includes.every((argument) => command.includes(logicalCommand(argument)));
    if (!usesVitestEntrypoint(script, pkg.scripts) || !complete) report(lane.rule, lane.message);
  }
  return violations;
}

function tsconfigViolations(doc: RuntimePortabilityDoc | undefined): RuntimePortabilityViolation[] {
  const tsconfig = jsonDoc<{ compilerOptions?: { strict?: boolean; types?: string[] } }>(doc);
  const path = doc?.path ?? "tsconfig.json";
  if (!tsconfig) {
    return [
      {
        path,
        line: 1,
        rule: "tsconfig-invalid",
        message: "tsconfig.json must be readable JSON for runtime portability checks.",
      },
    ];
  }
  const { violations, report } = violationReport(path);
  if (tsconfig.compilerOptions?.strict !== true) {
    report("tsconfig-not-strict", "TypeScript must remain strict.");
  }
  if (!tsconfig.compilerOptions?.types?.includes("node")) {
    report(
      "tsconfig-missing-node-types",
      "Node standard-library types must remain explicit for cross-platform TS code.",
    );
  }
  return violations;
}

function scriptNonCommentLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
}

function reportGitHookEntrypoint(path: string, text: string, report: ReportViolation): void {
  if (path === GIT_HOOK_DISPATCHER_PATH) {
    if (/\bpython(?:3)?\b/.test(text)) {
      report(
        "git-hook-entrypoint-python",
        "git-hooks entrypoints must not reintroduce Python runtime dispatch.",
        lineOf(text, /\bpython(?:3)?\b/),
      );
    }
    // PLAN-L7-462 step 3: dispatcher は node 起動へ swap (bun 残置は fail-close 対象)。
    if (!/\bnode\b/.test(text) || !text.includes("secret-scan-diff.ts")) {
      report(
        "git-hook-entrypoint-not-thin",
        `${GIT_HOOK_DISPATCHER_PATH} must stay a thin node dispatcher to ${GIT_HOOK_SCANNER_PATH}, not reimplement scan logic.`,
      );
    }
  }
  if (path === GIT_HOOK_SCANNER_PATH && !/src[\\/]lint[\\/]secret-scan/.test(text)) {
    report(
      "git-hook-scanner-not-reusing-core",
      `${GIT_HOOK_SCANNER_PATH} must reuse src/lint/secret-scan.ts detection logic, not reimplement it.`,
    );
  }
}

function reportBunUsage(doc: RuntimePortabilityDoc, path: string, report: ReportViolation): void {
  // 行単位で全件数える (exit criteria のカウンタ用途、B-4)。scope は shell wrapper
  // (dev/scripts/ut-tdd 等の非 .ts) と dev/tests/ を含む — tests 側 launcher の bun 再流入も
  // fail-close する (freeze の fixture 例外は上の allowlist に path 完全一致で帰属)。
  const bunRules: readonly [RegExp, Map<string, number>, string, string][] = [
    [
      BUN_SPAWN_PATTERN,
      bunDebtAllowlists().spawn,
      "bun-runtime-spawn",
      "New bun child-process launches are fail-closed; Node is the runtime authority (PLAN-L7-462 step 3, Issue #134).",
    ],
    [
      BUN_IMPORT_PATTERN,
      bunDebtAllowlists().import,
      "bun-module-import",
      "New bun: module imports are fail-closed; Node is the runtime authority (PLAN-L7-462 step 3, Issue #134).",
    ],
    [
      BUN_GLOBAL_PATTERN,
      bunDebtAllowlists().global,
      "bun-global-reference",
      "New Bun global API references are fail-closed; Node is the runtime authority (PLAN-L7-462 step 3, Issue #134).",
    ],
  ];
  const lines = doc.text.split(/\r?\n/);
  for (const [pattern, allowlist, rule, message] of bunRules) {
    // pin (許容 debt 行数) を超えた行だけを違反にする。非収載 path は pin=0 で全行 fail-close。
    // 許容の表は再編の変換で path が変わりうるので、実際の path と論理名の両方で引く。
    const pinned = allowlist.get(normalizePath(doc.path)) ?? allowlist.get(path) ?? 0;
    let seen = 0;
    for (let i = 0; i < lines.length; i += 1) {
      if (pattern.test(lines[i])) {
        seen += 1;
        if (seen > pinned) {
          report(rule, message, i + 1);
        }
      }
    }
  }
}

function analyzeRuntimeDoc(doc: RuntimePortabilityDoc): RuntimePortabilityViolation[] {
  const path = doc.logicalPath ?? normalizePath(doc.path);
  const { violations, report } = violationReport(normalizePath(doc.path));
  if (path.startsWith("src/") && !CORE_FILE_PATTERN.test(path)) {
    report(
      "core-non-typescript-file",
      "Runtime core must stay TypeScript; non-TS files belong outside src/.",
    );
  }
  if (path.startsWith(".claude/hooks/") && !HOOK_FILE_PATTERN.test(path)) {
    report("hook-non-typescript-file", "Claude hook runtime code must stay TypeScript.");
  }
  if (
    (path.startsWith("src/") || path.startsWith(".claude/hooks/")) &&
    DISALLOWED_RUNTIME_FILE_PATTERN.test(path)
  ) {
    report(
      "disallowed-runtime-language",
      "Python/Bash/JS runtime files are not allowed in current core surfaces.",
    );
  }
  if (
    path.startsWith(SCRIPTS_DIR) &&
    !ALLOWED_SCRIPT_WRAPPERS.has(path) &&
    !APPROVED_NODE_SCRIPTS.has(path) &&
    !ALLOWED_GIT_HOOK_ENTRYPOINTS.has(path)
  ) {
    report(
      "script-wrapper-unapproved",
      "Only approved Node build/CI and Pack acceptance scripts, thin ut-tdd POSIX/PowerShell wrappers, and tracked git-hooks entrypoints are allowed under dev/scripts/.",
    );
  }
  reportGitHookEntrypoint(path, doc.text, report);
  if (ALLOWED_SCRIPT_WRAPPERS.has(path) && path !== VITEST_SNAPSHOT_RUNNER) {
    const lines = scriptNonCommentLines(doc.text);
    if (
      lines.length > 12 ||
      !/src[\\/]cli\.ts/.test(doc.text) ||
      !/dist[\\/]+ut-tdd/.test(doc.text)
    ) {
      report(
        "script-wrapper-not-thin",
        "Script wrappers must only dispatch to dist/ut-tdd or src/cli.ts.",
      );
    }
    if (/\bpython(?:3)?\b/.test(doc.text)) {
      report(
        "script-wrapper-python",
        "Script wrappers must not reintroduce Python runtime dispatch.",
        lineOf(doc.text, /\bpython(?:3)?\b/),
      );
    }
  }
  if (
    path.startsWith("src/") &&
    SHELL_RUNTIME_PATTERN.test(doc.text) &&
    !path.startsWith("src/runtime/")
  ) {
    report(
      "source-shell-runtime",
      "Source modules must not dispatch through shell-specific runtimes.",
      lineOf(doc.text, SHELL_RUNTIME_PATTERN),
    );
  }
  if (
    path.startsWith("src/") ||
    path.startsWith(".claude/hooks/") ||
    path.startsWith(SCRIPTS_DIR) ||
    path.startsWith(TESTS_DIR)
  ) {
    reportBunUsage(doc, path, report);
  }
  if (!path.startsWith(TESTS_DIR) && LOCAL_ABSOLUTE_PATH_PATTERN.test(doc.text)) {
    report(
      "local-absolute-path",
      "Current runtime surfaces must not embed user-local absolute paths.",
      lineOf(doc.text, LOCAL_ABSOLUTE_PATH_PATTERN),
    );
  }
  if (
    (path.startsWith("src/") ||
      path.startsWith(".claude/hooks/") ||
      path.startsWith(SCRIPTS_DIR)) &&
    LEGACY_RUNTIME_MARKER_PATTERN.test(doc.text)
  ) {
    report(
      "legacy-runtime-marker",
      "Current runtime surfaces must not reintroduce legacy runtime env, state, command, or agent markers.",
      lineOf(doc.text, LEGACY_RUNTIME_MARKER_PATTERN),
    );
  }
  return violations;
}

function sqliteFallbackViolations(docs: RuntimePortabilityDoc[]): RuntimePortabilityViolation[] {
  const stateDb = docs.find((doc) => normalizePath(doc.path) === "src/state-db/index.ts");
  if (!stateDb) return [];
  // PLAN-L7-462 step 3 (反転): node:sqlite が主ドライバとして必須。bun:sqlite は
  // 残存 debt として任意 (撤去は Issue #134 の段階撤去に従う)。
  if (stateDb.text.includes("node:sqlite")) return [];
  return [
    {
      path: stateDb.path,
      line: 1,
      rule: "sqlite-driver-fallback-missing",
      message: "SQLite adapter must keep the node:sqlite primary driver visible.",
    },
  ];
}

export function analyzeRuntimePortability(docs: RuntimePortabilityDoc[]): RuntimePortabilityResult {
  const byPath = new Map(docs.map((doc) => [normalizePath(doc.path), doc]));
  const violations = [
    ...packageViolations(byPath.get("package.json")),
    ...tsconfigViolations(byPath.get("tsconfig.json")),
    ...docs.flatMap(analyzeRuntimeDoc),
    ...sqliteFallbackViolations(docs),
  ];
  return { checked: docs.length, violations, ok: violations.length === 0 };
}

export { loadRuntimePortabilityDocs } from "./load-runtime-portability-docs.ts";
