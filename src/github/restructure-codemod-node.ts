import { execFileSync } from "node:child_process";

export interface RestructureCodemodNodeOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeout: number;
}

/** Run the pinned restructure codemod with this process's Node executable. */
export function runRestructureCodemodNode(
  args: readonly string[],
  options: RestructureCodemodNodeOptions,
): Buffer {
  return execFileSync(process.execPath, [...args], {
    cwd: options.cwd,
    env: options.env,
    encoding: "buffer",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
    timeout: options.timeout,
  });
}
