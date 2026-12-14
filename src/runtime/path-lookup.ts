// 実行ファイルの PATH 探索 (issue #1694)。
import { accessSync, constants, statSync } from "node:fs";
import { posix, win32 } from "node:path";

export interface PathFs {
  isFile(path: string): boolean;
  canExecute(path: string): boolean;
}

export interface FindOnPathInput {
  command: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  fs?: PathFs;
}

const WINDOWS_EXTENSIONS = [".exe", ".com", ".cmd", ".bat"];
const DEFAULT_PATHEXT = ".COM;.EXE;.BAT;.CMD";

const realFs: PathFs = {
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
};

// Windows の env は大小無視で引く。
function envValue(env: NodeJS.ProcessEnv, name: string, windows: boolean): string | undefined {
  if (!windows) return env[name];
  const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : env[key];
}

function isAbsoluteEntry(entry: string, windows: boolean): boolean {
  return windows ? /^(?:[A-Za-z]:[\\/]|\\\\)/.test(entry) : posix.isAbsolute(entry);
}

/**
 * L6 provider-command-resolution §2 / claude-version-probe §3: PATH を自分で走査し、
 * 最初の候補の絶対 path を 1 つ返す。外部 process を起動せず、cwd と process.env を読まない。
 */
export function findOnPath(input: FindOnPathInput): string | null {
  const { command, env, platform } = input;
  const fs = input.fs ?? realFs;
  const windows = platform === "win32";
  try {
    const pathValue = envValue(env, "PATH", windows) ?? envValue(env, "Path", windows) ?? "";
    const entries = pathValue
      .split(windows ? ";" : ":")
      .filter((entry) => entry !== "" && isAbsoluteEntry(entry, windows));
    if (!windows) {
      for (const dir of entries) {
        const file = posix.join(dir, command);
        if (fs.isFile(file) && fs.canExecute(file)) return file;
      }
      return null;
    }
    const pathExt = (envValue(env, "PATHEXT", windows) ?? DEFAULT_PATHEXT)
      .split(";")
      .map((ext) => ext.toLowerCase())
      .filter((ext) => WINDOWS_EXTENSIONS.includes(ext));
    for (const dir of entries) {
      for (const ext of pathExt) {
        const file = win32.join(dir, `${command}${ext}`);
        if (fs.isFile(file)) return file;
      }
    }
    return null;
  } catch {
    return null;
  }
}
