import { execFileSync } from "node:child_process";

export interface GitCommandPort {
  run(args: readonly string[]): Uint8Array;
}

export interface SystemCommandOptions {
  env?: NodeJS.ProcessEnv;
  input?: Uint8Array;
  timeout?: number;
}

/** Low-level Git access for domain-neutral repository IO. */
export class SystemGitCommandPort {
  private readonly repoRoot: string;

  constructor(repoRoot: string) {
    this.repoRoot = repoRoot;
  }

  run(args: readonly string[], options: SystemCommandOptions = {}): Uint8Array {
    return execFileSync("git", ["-C", this.repoRoot, ...args], {
      encoding: "buffer",
      maxBuffer: 64 * 1024 * 1024,
      stdio: options.input ? ["pipe", "pipe", "pipe"] : ["ignore", "pipe", "pipe"],
      windowsHide: true,
      ...(options.env ? { env: options.env } : {}),
      ...(options.input ? { input: options.input } : {}),
      ...(options.timeout ? { timeout: options.timeout } : {}),
    });
  }
}
