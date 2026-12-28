import { execFileSync } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { isHarnessSourceCheckout } from "./harness-source-checkout.ts";
import {
  HOOK_COMPAT_PATHS,
  hasHookCompatPair,
  singleLogicalRoot,
} from "./logical-root-placement.ts";

export { isHarnessSourceCheckout } from "./harness-source-checkout.ts";

/** repo が tracked の git hook を置く場所 (FR-084)。`core.hooksPath` はここを指す。 */
export const TRACKED_HOOKS_PATH = "scripts/git-hooks";

/** Resolve the tracked hook directory at the filesystem boundary. */
export function trackedHooksPath(repoRoot: string): string {
  return `${singleLogicalRoot(repoRoot, "scripts")}/git-hooks`;
}

/** `git config --get core.hooksPath` の値。未設定なら null。 */
export type HooksPathReader = (repoRoot: string) => string | null;

export const readCoreHooksPath: HooksPathReader = (repoRoot) => {
  try {
    const value = execFileSync("git", ["config", "--get", "core.hooksPath"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return value === "" ? null : value;
  } catch {
    return null;
  }
};

function normalize(value: string): string {
  return value
    .replaceAll("\\", "/")
    .replace(/^(\.\/)+/, "")
    .replace(/\/+$/, "");
}

/** 設定値を repo root からの相対の形へそろえる (絶対 path は相対にする)。 */
function repoRelative(configured: string, repoRoot: string): string {
  return normalize(
    isAbsolute(configured) ? relative(resolve(repoRoot), resolve(configured)) : configured,
  );
}

/** 設定値が repo の tracked hook directory を指すか。相対 (`dev/scripts/git-hooks`) と、同じ場所を指す絶対 path を受理する。 */
export function pointsAtTrackedHooks(configured: string | null, repoRoot: string): boolean {
  if (configured === null) return false;
  try {
    const expected = trackedHooksPath(repoRoot);
    return repoRelative(configured, repoRoot) === expected;
  } catch {
    return false;
  }
}

/** 設定値が移動前の旧既定値 (`TRACKED_HOOKS_PATH`) を指すか。書き方の違いは `pointsAtTrackedHooks` と同じに扱う。 */
export function pointsAtLegacyHooks(configured: string | null, repoRoot: string): boolean {
  if (configured === null) return false;
  return repoRelative(configured, repoRoot) === TRACKED_HOOKS_PATH;
}

export interface EnsureHooksPathResult {
  status: "set" | "already" | "skipped";
  reason?: string;
}

function gitOutput(repoRoot: string, args: string[]): string | null {
  try {
    return execFileSync("git", args, {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

function sameDirectory(a: string, b: string): boolean {
  try {
    // realpathSync.native は Windows の 8.3 短縮名 (RUNNER~1 等) を展開する。git の toplevel は長い名前で返る。
    return realpathSync.native(a) === realpathSync.native(b);
  } catch {
    return false;
  }
}

/** path がすべて、その名前の file として index にあるか。pathspec は配下の file にも一致するので、返った path と照合する。 */
function trackedInIndex(repoRoot: string, paths: readonly string[]): boolean {
  const listed = new Set(gitOutput(repoRoot, ["ls-files", "-z", "--", ...paths])?.split("\0"));
  return paths.every((path) => listed.has(path));
}

/** 信頼済みの harness checkout か (tracked の hook directory を持ち、git の toplevel が root と一致する)。 */
function untrustedReason(repoRoot: string, hooksPath: string): string | null {
  const hooksDir = join(repoRoot, hooksPath);
  if (!existsSync(hooksDir) || !statSync(hooksDir).isDirectory()) {
    return `${hooksPath} がディレクトリではありません`;
  }
  if (!trackedInIndex(repoRoot, [`${hooksPath}/pre-push`])) {
    return `${hooksPath} が git に追跡されていません`;
  }
  const toplevel = gitOutput(repoRoot, ["rev-parse", "--show-toplevel"]);
  if (toplevel === null || !sameDirectory(toplevel, repoRoot)) {
    return "git の toplevel が setup 対象の root と一致しません";
  }
  return null;
}

/** 互換の入口と転送先の hook が、すべて git に追跡されているか。 */
function hookCompatTracked(repoRoot: string): boolean {
  const moved = trackedHooksPath(repoRoot);
  const targets = HOOK_COMPAT_PATHS.map((path) => path.replace(TRACKED_HOOKS_PATH, moved));
  return trackedInIndex(repoRoot, [...HOOK_COMPAT_PATHS, ...targets]);
}

/** 設定済みの値で hook が動くか。値は worktree 間で共有され、「互換の入口の組」があれば旧既定値も移動の前後で動く (Issue #2868)。 */
function alreadyEnabled(configured: string | null, repoRoot: string, viaCompat: boolean): boolean {
  if (pointsAtTrackedHooks(configured, repoRoot)) return true;
  return viaCompat && pointsAtLegacyHooks(configured, repoRoot);
}

/** 未設定の core.hooksPath に書く値。組があるのに 4 本のどれかが未追跡なら null。 */
function hooksPathToWrite(repoRoot: string, hooksPath: string, viaCompat: boolean): string | null {
  if (!viaCompat) return hooksPath;
  return hookCompatTracked(repoRoot) ? TRACKED_HOOKS_PATH : null;
}

function writeHooksPath(repoRoot: string, value: string): EnsureHooksPathResult {
  try {
    execFileSync("git", ["config", "--local", "core.hooksPath", value], {
      cwd: repoRoot,
      stdio: ["ignore", "ignore", "ignore"],
    });
  } catch {
    return { status: "skipped", reason: "git config の書き込みに失敗しました" };
  }
  return { status: "set" };
}

/**
 * tracked hook を有効にする。明示的な有効化 (`explicit`、setup の --enable-git-hooks) か、harness
 * 自身の checkout の印 (`isHarnessSourceCheckout`) があり、かつ信頼済みの checkout (`untrustedReason`) だけが対象で、
 * 既存の core.hooksPath が別の値なら上書きせず skipped にする (未設定のときだけ設定する)。
 * 設定は local config だけに書く (global には触れない)。
 */
export function ensureTrackedHooksPath(
  repoRoot: string,
  options: { explicit?: boolean; read?: HooksPathReader } = {},
): EnsureHooksPathResult {
  const read = options.read ?? readCoreHooksPath;
  if (options.explicit !== true && !isHarnessSourceCheckout(repoRoot)) {
    return {
      status: "skipped",
      reason:
        "harness source の印 (package.json utTdd.artifactProfile=source) も --enable-git-hooks も無いため設定しません",
    };
  }
  let hooksPath: string;
  try {
    hooksPath = trackedHooksPath(repoRoot);
  } catch (error) {
    return { status: "skipped", reason: String(error) };
  }
  const untrusted = untrustedReason(repoRoot, hooksPath);
  if (untrusted !== null) return { status: "skipped", reason: untrusted };
  const configured = read(repoRoot);
  const viaCompat = isHarnessSourceCheckout(repoRoot) && hasHookCompatPair(repoRoot);
  if (alreadyEnabled(configured, repoRoot, viaCompat)) return { status: "already" };
  if (configured !== null) {
    return {
      status: "skipped",
      reason: `既存の core.hooksPath=${configured} を保持しました (上書きしません)`,
    };
  }
  const value = hooksPathToWrite(repoRoot, hooksPath, viaCompat);
  if (value === null)
    return { status: "skipped", reason: "互換の入口か転送先が git に追跡されていません" };
  return writeHooksPath(repoRoot, value);
}
