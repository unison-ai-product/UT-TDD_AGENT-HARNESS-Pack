/**
 * optional adapter の検出 (Issue #2276、L6 `status-optional-adapters.md`)。
 *
 * file の存在確認だけで判定する。外部 process を起動せず、network を使わず、file の内容を読まず、
 * cwd を見ない。失敗はすべてその項目の false にして例外を投げない (fail-soft)。
 */
import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import { findOnPath, type PathFs } from "./path-lookup.ts";

export interface OptionalAdapterFs extends PathFs {
  isDirectory(path: string): boolean;
}

export interface OptionalAdapterDeps {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
  fs?: OptionalAdapterFs;
}

export interface OptionalAdapterDetection {
  detected: boolean;
  configured: boolean;
}

const realFs: OptionalAdapterFs = {
  isFile: (path) => {
    try {
      return statSync(path).isFile();
    } catch {
      return false;
    }
  },
  canExecute: (path) => {
    try {
      accessSync(path, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  },
  isDirectory: (path) => {
    try {
      return statSync(path).isDirectory();
    } catch {
      return false;
    }
  },
};

function resolveHome(
  deps: OptionalAdapterDeps,
  env: NodeJS.ProcessEnv,
  windows: boolean,
): string | null {
  const isAbs = windows ? win32.isAbsolute : posix.isAbsolute;
  const candidates =
    deps.homeDir !== undefined ? [deps.homeDir] : [windows ? env.USERPROFILE : env.HOME];
  if (deps.homeDir === undefined) {
    try {
      candidates.push(homedir());
    } catch {
      // home が引けないときは置き場の確認を行わない。
    }
  }
  for (const candidate of candidates) {
    if (candidate !== undefined && candidate !== "" && isAbs(candidate)) return candidate;
  }
  return null;
}

function attempt(check: () => boolean): boolean {
  try {
    return check();
  } catch {
    return false;
  }
}

export function detectAntigravity(deps: OptionalAdapterDeps = {}): OptionalAdapterDetection {
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const fs = deps.fs ?? realFs;
  const windows = platform === "win32";
  const pathApi = windows ? win32 : posix;

  const onPath = attempt(() => findOnPath({ command: "agy", env, platform, fs }) !== null);
  const home = resolveHome(deps, env, windows);
  const knownBin =
    home !== null &&
    attempt(() => fs.isFile(pathApi.join(home, ".gemini", "bin", windows ? "agy.exe" : "agy")));
  const configured =
    home !== null && attempt(() => fs.isDirectory(pathApi.join(home, ".gemini", "antigravity")));
  return { detected: onPath || knownBin, configured };
}

export function detectOptionalAdapters(deps: OptionalAdapterDeps = {}): {
  antigravity: OptionalAdapterDetection;
} {
  return { antigravity: detectAntigravity(deps) };
}
