import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { logicalName } from "../shared/logical-scan.ts";
import { collectNodeBanFindings, loadNodeBanDocuments } from "./bun-permanent-ban.ts";

export type BunRetirementReason = "reachable_bun_surface" | "indeterminate_bun_surface";

export class BunRetirementError extends Error {
  readonly reason: BunRetirementReason;
  constructor(reason: BunRetirementReason) {
    super(reason);
    this.name = "BunRetirementError";
    this.reason = reason;
  }
}

export interface BunRetirementSurface {
  readonly path: string;
  readonly symbol: string;
  readonly classification:
    | "reachable_production"
    | "ban_enforcement_guard"
    | "retained_fixture"
    | "retained_compatibility_vocabulary"
    | "non_applicable_false_positive"
    | "indeterminate";
}

const FINAL_GUARD_PATHS = new Set([
  "src/lint/runtime-portability.ts",
  "src/lint/bun-permanent-ban.ts",
  "src/lint/rule-drift.ts",
  "src/lint/toolchain-pin.ts",
  "src/lint/github-ci-policy.ts",
  "src/state-db/stop-refresh.ts",
  "src/runtime/runtime-image-observer.ts",
  "src/lint/bun-final-retirement.ts",
  "src/doctor/test-repository-isolation.ts",
  "src/doctor/setup-smoke.ts",
  "src/doctor/rule-quality.ts",
]);

const INSTRUCTION_PATHS = new Set([
  "AGENTS.md",
  "CLAUDE.md",
  ".claude/CLAUDE.md",
  "README.md",
  "src/lint/write-encoding-guard.ts",
]);

// These are the document roots that the clean Pack actually ships. Other
// tracked documentation remains in the raw inventory, but is not a runtime or
// AI-instruction surface in the Pack and cannot hide a reachable command. This
// mirrors the distribution boundary rather than a list of individual "clean"
// Bun entries.
const PACK_DOCUMENT_PREFIXES = [
  "dev/docs/process/",
  "docs/reference/",
  "docs/skills/",
  "docs/templates/adapter/",
  "product/parts/templates/github/",
].map(logicalName);

// 分類は論理名で行う。本体の移動後の path も、定数の書き換え後の値も同じ名前にそろえる。
const TESTS = logicalName("dev/tests/");
const SCRIPTS = logicalName("dev/scripts/");
const SKILLS = logicalName("product/parts/skills/");
const EXCLUDED_HISTORY_PREFIXES = [
  "docs/plans/",
  "docs/design/",
  "docs/handover/",
  "docs/archive/",
  "docs/governance/",
].map(logicalName);

const COMPATIBILITY_PATHS = new Set([
  "src/runtime/verb-classify.ts",
  "src/runtime/agent-slots.ts",
  "src/runtime/node-slice-admission.ts",
  "src/lint/design-language.ts",
  "src/lint/erasable-syntax.ts",
  "src/lint/verification-profile.ts",
  "src/lint/verification-profile-types.ts",
  "src/lint/verification-profile-catalog.ts",
  "src/lint/verification-profile-safety.ts",
]);

const BUN_TOKEN = /\b(?:bun|bunx)\b/iu;
const BUN_TOKEN_FALLBACK = "bun";
const BUN_PATH_TOKEN = /(?:^|[./_-])bunx?(?:$|[./_-](?!debt-allowlist))|(?:^|[./_-])bun\.lockb?$/iu;
const ACTIVE_INSTRUCTION =
  /\b(?:use|run|install|build|execute|exec|command|filesystem|script|setup|launch|invoke|start)\b/iu;
const RETIRED_POLICY =
  /\b(?:retired|ban|banned|forbidden|prohibited|legacy|migration|detector|guard|audit|deny|refuse|fallback)\b/iu;
const ACTIVE_BUN_EXECUTION =
  /\b(?:spawn|spawnSync|exec|execSync|execFile|execFileSync)\s*\(\s*["'`](?:bun|bunx)(?:\.(?:cmd|exe|bat))?["'`]/iu;
const ACTIVE_BUN_IMPORT = /(?:\bfrom\s*|\bimport\s*)["'`]bun:/iu;

interface GitBunLine {
  readonly path: string;
  readonly line: number;
  readonly text: string;
  /** True when the candidate came from the Git tree path inventory, not text. */
  readonly pathOnly?: boolean;
}

function gitTrackedBunLines(repoRoot: string): GitBunLine[] {
  const lines: GitBunLine[] = [];
  try {
    const output = execFileSync(
      "git",
      ["-C", repoRoot, "grep", "-nIiP", "\\b(bun|bunx)\\b(?!-debt-allowlist)", "HEAD", "--", "."],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    lines.push(
      ...output
        .split(/\r?\n/u)
        .filter(Boolean)
        .flatMap((entry) => {
          const first = entry.indexOf(":");
          const second = entry.indexOf(":", first + 1);
          const third = entry.indexOf(":", second + 1);
          if (first < 0 || second < 0 || third < 0) return [];
          const path = entry.slice(first + 1, second).replaceAll("\\", "/");
          const line = Number(entry.slice(second + 1, third));
          if (!path || !Number.isInteger(line) || line < 1) return [];
          return [{ path, line, text: entry.slice(third + 1) }];
        }),
    );
  } catch (error) {
    if (!(typeof error === "object" && error !== null && "status" in error && error.status === 1))
      throw new BunRetirementError("indeterminate_bun_surface");
  }
  let paths: string;
  try {
    paths = execFileSync(
      "git",
      ["-C", repoRoot, "ls-tree", "-r", "--name-only", "HEAD", "--", "."],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
  } catch {
    throw new BunRetirementError("indeterminate_bun_surface");
  }
  const textPaths = new Set(lines.map((entry) => entry.path));
  for (const path of paths.split(/\r?\n/u).filter(Boolean)) {
    if (!BUN_PATH_TOKEN.test(path) || textPaths.has(path)) continue;
    lines.push({ path: path.replaceAll("\\", "/"), line: 0, text: "", pathOnly: true });
  }
  return lines;
}

const NON_EXECUTABLE_ARTIFACT = /\.(?:diff|log|md|mdx|json|ya?ml|txt)$/iu;
const TEST_ORACLE_EVIDENCE =
  /(?:\b(?:assert|describe|expect|fixture|forbidden|it|mock|mutation|negative|oracle|sample|synthetic|test)\b|["'`])/iu;

function hasRetainedFixtureEvidence(path: string, line: string): boolean {
  if (!line.trim()) return false;
  if (path.startsWith(".ut-tdd/") || path.startsWith("docs/"))
    return NON_EXECUTABLE_ARTIFACT.test(path);
  if (path.startsWith("vendor/") || path.includes("/fixtures/") || path.includes("/fixture/"))
    return NON_EXECUTABLE_ARTIFACT.test(path) || TEST_ORACLE_EVIDENCE.test(line);
  if (path.startsWith(TESTS) && /\.(?:test|spec)\.[cm]?[jt]sx?$/iu.test(path))
    return line.trim().length > 0 && (TEST_ORACLE_EVIDENCE.test(line) || /\bBun\b/iu.test(line));
  if (path.startsWith(`${TESTS}support/`)) return line.trim().length > 0;
  return false;
}

/** Returns, for every column of `line`, whether that column is executable
 * code: outside string/backtick literals (a `${...}` interpolation inside a
 * template literal is code again) and outside a line or block comment.
 * Comments and quoted data (test oracle strings, markdown inline code) are not
 * launches the runtime can reach. */
function codeColumns(line: string): boolean[] {
  const code = new Array<boolean>(line.length).fill(false);
  // Stack of open delimiters: a quote char, or "{" for a template interpolation.
  const open: string[] = [];
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    const top = open[open.length - 1];
    if (top === '"' || top === "'" || top === "`") {
      if (ch === "\\") i++;
      else if (ch === top) open.pop();
      else if (top === "`" && ch === "$" && line[i + 1] === "{") {
        open.push("{");
        i++;
      }
      continue;
    }
    // Code context (top-level or inside a template interpolation).
    if (ch === "/" && line[i + 1] === "/") break;
    if (ch === "/" && line[i + 1] === "*") {
      const close = line.indexOf("*/", i + 2);
      if (close < 0) break;
      i = close + 1;
      continue;
    }
    code[i] = true;
    if (ch === '"' || ch === "'" || ch === "`") open.push(ch);
    else if (ch === "{" && top === "{") open.push("{");
    else if (ch === "}" && top === "{") open.pop();
  }
  return code;
}

/** True when an ACTIVE_BUN_* match starts in executable code (see codeColumns). */
function hasBunCodeOutsideStringLiteral(line: string): boolean {
  const code = codeColumns(line);
  for (const pattern of [ACTIVE_BUN_EXECUTION, ACTIVE_BUN_IMPORT]) {
    const global = new RegExp(pattern.source, `${pattern.flags}g`);
    for (const match of line.matchAll(global)) if (code[match.index]) return true;
  }
  return false;
}

export function classifyTrackedSurface(
  trackedPath: string,
  line: string,
  pathOnly = false,
): BunRetirementSurface["classification"] {
  const path = logicalName(trackedPath);
  // A binary/path-only candidate has no semantic evidence.  The root lockfile is
  // an explicit production artifact.  Named launchers and executable setup
  // roots are also production surfaces; every other path-only candidate is
  // unknown and must not be silently retained.
  if (pathOnly) {
    if (
      path === "bun.lock" ||
      path === "bun.lockb" ||
      /(?:^|\/)(?:bun|bunx)(?:\.(?:cmd|exe|bat))?$/iu.test(path) ||
      /^(?:\.github|\.claude\/hooks|bin|src\/setup)\//iu.test(path) ||
      path.startsWith(SCRIPTS)
    )
      return "reachable_production";
    return "indeterminate";
  }
  const fixturePath =
    path.startsWith(TESTS) ||
    path.startsWith("vendor/") ||
    path.startsWith(".ut-tdd/") ||
    path.includes("/fixtures/") ||
    path.includes("/fixture/");
  // A Bun launch or `bun:` import written as code (not inside a string literal)
  // is reachable wherever it lives (PLAN-L7-530 §3: never classify by path name
  // alone), so it is judged before any fixture/test path can retain the line.
  if (hasBunCodeOutsideStringLiteral(line)) return "reachable_production";
  if (fixturePath)
    return hasRetainedFixtureEvidence(path, line) ? "retained_fixture" : "indeterminate";
  if (
    path === "bun.lock" ||
    path === "bun.lockb" ||
    path === "package.json" ||
    path === "package-lock.json"
  )
    return "reachable_production";
  if (path.startsWith("docs/")) {
    if (!PACK_DOCUMENT_PREFIXES.some((prefix) => path.startsWith(prefix)))
      return hasRetainedFixtureEvidence(path, line) ? "retained_fixture" : "indeterminate";
    if (FINAL_GUARD_PATHS.has(path)) return "ban_enforcement_guard";
    // Excluded governance history is retained because the clean Pack does not
    // execute it.  Other documentation is classified from its actual line so
    // a newly added Bun command cannot hide behind a broad docs allowlist.
    const excludedHistory = EXCLUDED_HISTORY_PREFIXES.some((prefix) => path.startsWith(prefix));
    const activeCommand =
      /\b(?:bun|bunx)(?:\.(?:cmd|exe|bat))?\s+(?:run|install|build|exec|x)\b/iu.test(line) ||
      /\b(?:use|run|install|build|execute|launch|invoke)\b[^\n]*(?:bun|bunx)\b/iu.test(line);
    if (activeCommand && !RETIRED_POLICY.test(line) && !excludedHistory)
      return "reachable_production";
    return "retained_fixture";
  }
  if (ACTIVE_BUN_EXECUTION.test(line) || ACTIVE_BUN_IMPORT.test(line))
    return "reachable_production";
  if (FINAL_GUARD_PATHS.has(path)) return "ban_enforcement_guard";
  if (INSTRUCTION_PATHS.has(path)) {
    // Policy statements describing the ban are retained guards.  Only an
    // active instruction which would send a user/runtime through Bun is a
    // reachable production surface.
    return (ACTIVE_INSTRUCTION.test(line) ||
      /(?:bun|bunx)\s*[/.:]\s*(?:fs|filesystem|runtime)/iu.test(line)) &&
      !RETIRED_POLICY.test(line)
      ? "reachable_production"
      : "ban_enforcement_guard";
  }
  if (path.startsWith(SKILLS)) {
    return ACTIVE_INSTRUCTION.test(line) && !RETIRED_POLICY.test(line)
      ? "reachable_production"
      : "retained_fixture";
  }
  if (COMPATIBILITY_PATHS.has(path)) return "retained_compatibility_vocabulary";
  if (path.startsWith("src/lint/") || path.startsWith("src/doctor/"))
    return "ban_enforcement_guard";
  if (path === "src/cli.ts") {
    if (
      /process\.versions\.bun|bun-runtime-refused|bun-(?:permanent-ban|final-retirement)|BunRetirement|audit[^\n]*bun|from ["'][^"']*bun/iu.test(
        line,
      )
    )
      return "ban_enforcement_guard";
    return "retained_compatibility_vocabulary";
  }
  if (/^\s*(?:\/\/|\/\*|\*|\*\/)/u.test(line)) return "retained_compatibility_vocabulary";
  // Source-side detectors and policy adapters are guards; an executable
  // script/workflow or generated setup template is an actual reachable
  // production surface and must be clean after the retirement.
  if (
    path.startsWith(".github/") ||
    path.startsWith(".claude/hooks/") ||
    path.startsWith(SCRIPTS) ||
    path.startsWith("src/setup/")
  )
    return "reachable_production";
  if (path === ".gitignore" || path === ".gitattributes" || path === ".vscode/extensions.json")
    return "ban_enforcement_guard";
  return "indeterminate";
}

/**
 * Build the final surface inventory from the exact tracked HEAD, rather than
 * accepting a caller-maintained list of clean entries or reading an uncommitted
 * working tree.  The supplied list is checked against this inventory by
 * admission, so adding a new instruction cannot silently keep a hard-coded
 * clean oracle green.
 */
export function collectFinalRetirementSurfaceInventory(repoRoot: string): BunRetirementSurface[] {
  const surfaces = gitTrackedBunLines(repoRoot).map(({ path, line, text, pathOnly }) => ({
    path,
    symbol:
      pathOnly === true
        ? `path:${path}`
        : `line:${line}:${text.match(BUN_TOKEN)?.[0]?.toLowerCase() ?? BUN_TOKEN_FALLBACK}`,
    classification: classifyTrackedSurface(path, text, pathOnly),
  }));
  return surfaces.sort((left, right) =>
    `${left.path}\0${left.symbol}\0${left.classification}`.localeCompare(
      `${right.path}\0${right.symbol}\0${right.classification}`,
    ),
  );
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, stableValue(item)]),
    );
  }
  return value;
}

function sha256Value(value: unknown): `sha256:${string}` {
  return `sha256:${createHash("sha256")
    .update(JSON.stringify(stableValue(value)))
    .digest("hex")}`;
}

function verifySurfaces(
  repoRoot: string,
  supplied: readonly BunRetirementSurface[],
): `sha256:${string}` {
  const surfaces = collectFinalRetirementSurfaceInventory(repoRoot);
  const key = (surface: BunRetirementSurface) =>
    `${surface.path}\0${surface.symbol}\0${surface.classification}`;
  const expected = surfaces.map(key).sort();
  const actual = [...supplied].map(key).sort();
  if (expected.length !== actual.length || expected.some((item, index) => item !== actual[index]))
    throw new BunRetirementError("indeterminate_bun_surface");
  if (
    surfaces.length === 0 ||
    surfaces.some((surface) => !surface.path.trim() || !surface.symbol.trim())
  )
    throw new BunRetirementError("indeterminate_bun_surface");
  if (surfaces.some((surface) => surface.classification === "indeterminate"))
    throw new BunRetirementError("indeterminate_bun_surface");
  if (surfaces.some((surface) => surface.classification === "reachable_production"))
    throw new BunRetirementError("reachable_bun_surface");
  return sha256Value(expected);
}

/** Exposed for the independent CAND-NODEBOOT-208 mutation oracle. */
export function verifyFinalRetirementSurfaces(
  repoRoot: string,
  supplied: readonly BunRetirementSurface[],
): `sha256:${string}` {
  return verifySurfaces(repoRoot, supplied);
}
export function collectFinalRetirementFindings(repoRoot: string) {
  return collectNodeBanFindings(loadNodeBanDocuments(repoRoot));
}
