import type { SpawnSyncReturns } from "node:child_process";
import { win32 } from "node:path";

type SpawnSyncLike = (
  file: string,
  args: string[],
  options: { timeout?: number },
) => SpawnSyncReturns<string>;

/** 呼び出し順の記録。1 件 1 行で、終了の種類・error.code・所要時間を区別できる (#2787 / #2321)。 */
export const spawnSyncTrace: string[] = [];

function stdoutKind(stdout: unknown): string {
  const text = String(stdout ?? "").trim();
  if (text === "") return "empty";
  return /^(?:TOKEN|NONE|FAIL|CIM)\b/.exec(text)?.[0] ?? "other";
}

/** 引数・options・戻り値・例外を変えずに通し、結果だけを記録する。生の出力は残さない。 */
export function traceSpawnSync<T extends (...args: never[]) => unknown>(original: T): T {
  const traced: SpawnSyncLike = (file, args, options) => {
    const start = performance.now();
    const result = (original as unknown as SpawnSyncLike)(file, args, options);
    const code = (result.error as NodeJS.ErrnoException | undefined)?.code ?? "none";
    spawnSyncTrace.push(
      `${win32.basename(file)} status=${String(result.status)} signal=${String(result.signal)} ` +
        `code=${code} stdout=${stdoutKind(result.stdout)} ` +
        `elapsed=${Math.round(performance.now() - start)}ms limit=${String(options?.timeout)}ms`,
    );
    return result;
  };
  return traced as unknown as T;
}
