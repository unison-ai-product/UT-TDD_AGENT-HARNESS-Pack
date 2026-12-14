import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

/** repo が tracked の git hook を置く場所 (FR-084)。`core.hooksPath` はここを指す。 */
export const TRACKED_HOOKS_PATH = "scripts/git-hooks";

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

/** 設定値が repo の tracked hook directory を指すか。相対 (`scripts/git-hooks`) と、同じ場所を指す絶対 path を受理する。 */
export function pointsAtTrackedHooks(configured: string | null, repoRoot: string): boolean {
  if (configured === null) return false;
  if (normalize(configured) === TRACKED_HOOKS_PATH) return true;
  if (!isAbsolute(configured)) return false;
  return normalize(relative(resolve(repoRoot), resolve(configured))) === TRACKED_HOOKS_PATH;
}

export interface EnsureHooksPathResult {
  status: "set" | "already" | "skipped";
  reason?: string;
}

const TRACKED_HOOK_PROBE = `${TRACKED_HOOKS_PATH}/pre-push`;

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

/** harness 自身の checkout の印: package.json の utTdd.artifactProfile が "source"。 */
export function isHarnessSourceCheckout(repoRoot: string): boolean {
  try {
    const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as {
      utTdd?: { artifactProfile?: unknown };
    };
    return pkg.utTdd?.artifactProfile === "source";
  } catch {
    return false;
  }
}

/** 信頼済みの harness checkout か (tracked の hook directory を持ち、git の toplevel が root と一致する)。 */
function untrustedReason(repoRoot: string): string | null {
  const hooksDir = join(repoRoot, TRACKED_HOOKS_PATH);
  if (!existsSync(hooksDir) || !statSync(hooksDir).isDirectory()) {
    return `${TRACKED_HOOKS_PATH} がディレクトリではありません`;
  }
  if (gitOutput(repoRoot, ["ls-files", "--error-unmatch", TRACKED_HOOK_PROBE]) === null) {
    return `${TRACKED_HOOKS_PATH} が git に追跡されていません`;
  }
  const toplevel = gitOutput(repoRoot, ["rev-parse", "--show-toplevel"]);
  if (toplevel === null || !sameDirectory(toplevel, repoRoot)) {
    return "git の toplevel が setup 対象の root と一致しません";
  }
  return null;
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
  const untrusted = untrustedReason(repoRoot);
  if (untrusted !== null) return { status: "skipped", reason: untrusted };
  const configured = read(repoRoot);
  if (pointsAtTrackedHooks(configured, repoRoot)) return { status: "already" };
  if (configured !== null) {
    return {
      status: "skipped",
      reason: `既存の core.hooksPath=${configured} を保持しました (上書きしません)`,
    };
  }
  try {
    execFileSync("git", ["config", "--local", "core.hooksPath", TRACKED_HOOKS_PATH], {
      cwd: repoRoot,
      stdio: ["ignore", "ignore", "ignore"],
    });
  } catch {
    return { status: "skipped", reason: "git config の書き込みに失敗しました" };
  }
  return { status: "set" };
}
