import { execFile } from "node:child_process";

/** GitHub CLI に終了を要求するまでの待機時間。 */
export const GH_COMMAND_TIMEOUT_MS = 30_000;

/** 呼び出し元の環境を維持し、GitHub CLI の対話プロンプトを抑止する。 */
export function ghCommandEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...env, GH_PROMPT_DISABLED: "1" };
}

/** gh を非同期で実行して stdout を返す。失敗は reject。`input` は stdin へ渡す。 */
export function runGh(args: readonly string[], input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "gh",
      [...args],
      {
        encoding: "utf8",
        windowsHide: true,
        timeout: GH_COMMAND_TIMEOUT_MS,
        env: ghCommandEnv(process.env),
        maxBuffer: 16 * 1024 * 1024,
      },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
    child.stdin?.end(input ?? "");
  });
}
