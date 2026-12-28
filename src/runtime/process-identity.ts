// 単一の pid の identity (process の開始時刻) の観測 (issue #1665)。
// 契約: dev/docs/design/harness/L6-function-design/snapshot-runner-lock.md §11 の前提と §14 の 4。
// 同じ process に対して、生きている間ずっと同じ startToken を返す (正規化した値)。
// Windows は PowerShell Process.StartTime を CIM CreationDate と同じ microsecond UTC token にし、Linux は /proc/<pid>/stat の starttime、その他は `ps -o lstart=`。
// timeout は 15 秒 (設計 §14 の 4)、再試行しない。観測できないときは "query_failed"、process が無いときは null。

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { win32 } from "node:path";
import type { ProcessObservation } from "./snapshot-runner-lock.ts";

const TIMEOUT_MS = 15_000;

/** /proc/<pid>/stat の starttime (22 番目の値)。comm に空白や括弧が入っても最後の ')' から数える。 */
export function linuxStartTimeFromStat(stat: string): string | null {
  const close = stat.lastIndexOf(")");
  if (close < 0) return null;
  const fields = stat
    .slice(close + 2)
    .trim()
    .split(/\s+/);
  // fields[0] は state (3 番目の値)。starttime は 22 番目なので fields[19]。
  const value = fields[19];
  return value !== undefined && /^[0-9]+$/.test(value) ? value : null;
}

export type ReadText = (path: string) => string;
const readText: ReadText = (path) => readFileSync(path, "utf8");

/**
 * Linux の identity。startToken は boot_id と starttime から作る。boot_id が読めない・空のときは
 * 観測の失敗 (query_failed) にする。空文字で代用すると、同じ生存 process の token が読めたときと
 * 読めないときで変わり、他者が K3 で stale と誤判定する (PR #2182 r1 の FLAG)。
 */
export function observeLinuxIdentity(pid: number, read: ReadText = readText): ProcessObservation {
  let stat: string;
  try {
    stat = read(`/proc/${pid}/stat`);
  } catch (error) {
    return (error as { code?: string }).code === "ENOENT" ? null : "query_failed";
  }
  const start = linuxStartTimeFromStat(stat);
  if (start === null) return "query_failed";
  let boot: string;
  try {
    boot = read("/proc/sys/kernel/random/boot_id").trim();
  } catch {
    return "query_failed";
  }
  if (boot === "") return "query_failed";
  return { pid, startToken: `linux:${boot}:${start}` };
}

export type WindowsSpawn = (
  executable: string,
  args: string[],
  options: { encoding: "utf8"; timeout: number; windowsHide: boolean },
) => { error: Error | null; status: number | null; stdout: string };

const windowsSpawn: WindowsSpawn = (executable, args, options) => {
  const result = spawnSync(executable, args, options);
  return { error: result.error ?? null, status: result.status, stdout: result.stdout };
};

/** Windows token has the precision of CIM CreationDate (one microsecond), in UTC round-trip form. */
export function windowsIdentityScript(pid: number): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    "$inv = [Globalization.CultureInfo]::InvariantCulture",
    "try {",
    `  $p = [Diagnostics.Process]::GetProcessById(${pid})`,
    "} catch [ArgumentException] {",
    "  [Console]::Out.WriteLine('NONE')",
    "  exit 0",
    "} catch {",
    "  [Console]::Out.WriteLine('FAIL')",
    "  exit 1",
    "}",
    "try {",
    "  $utc = $p.StartTime.ToUniversalTime()",
    "  $ticks = $utc.Ticks - ($utc.Ticks % [long]10)",
    "  $stamp = [DateTime]::new($ticks, [DateTimeKind]::Utc).ToString('o', $inv)",
    "  [Console]::Out.WriteLine(('TOKEN:' + $stamp))",
    "} catch {",
    "  [Console]::Out.WriteLine('FAIL')",
    "  exit 1",
    "}",
  ].join("\n");
}

export function observeWindowsIdentity(
  pid: number,
  systemRoot: string | undefined = process.env.SystemRoot,
  spawn: WindowsSpawn = windowsSpawn,
): ProcessObservation {
  if (!systemRoot || !/^([A-Za-z]:\\|\\\\)/.test(systemRoot)) return "query_failed";
  const executable = win32.join(
    systemRoot,
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  let result: ReturnType<WindowsSpawn>;
  try {
    result = spawn(
      executable,
      ["-NoProfile", "-NonInteractive", "-Command", windowsIdentityScript(pid)],
      {
        encoding: "utf8",
        timeout: TIMEOUT_MS,
        windowsHide: true,
      },
    );
  } catch {
    return "query_failed";
  }
  if (result.error || result.status !== 0) return "query_failed";
  const out = result.stdout.trim();
  if (out === "NONE") return null;
  if (out === "FAIL" || !/^TOKEN:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}0Z$/.test(out))
    return "query_failed";
  return { pid, startToken: `win32:${out.slice("TOKEN:".length)}` };
}

function observePs(pid: number): ProcessObservation {
  const result = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], {
    encoding: "utf8",
    timeout: TIMEOUT_MS,
    env: { ...process.env, LC_ALL: "C" },
  });
  if (result.error) return "query_failed";
  const out = result.stdout.trim().replace(/\s+/g, " ");
  if (result.status !== 0) return out === "" ? null : "query_failed";
  if (out === "") return null;
  return { pid, startToken: `ps:${out}` };
}

export function observeProcessIdentity(
  pid: number,
  platform: NodeJS.Platform = process.platform,
): ProcessObservation {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (platform === "win32") return observeWindowsIdentity(pid);
  if (platform === "linux") return observeLinuxIdentity(pid);
  return observePs(pid);
}
