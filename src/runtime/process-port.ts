/**
 * プロセス表の取得と、照合した 1 プロセスの停止の OS 別実装 (issue #1459)。
 * 契約: dev/docs/design/harness/L6-function-design/process-reap.md §4、§6.3。
 * 外部コマンドの出力文面は解析しない。PowerShell は自分で組んだ JSON と終了コードだけを返す (I8)。
 */
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import type { ProcessIdentity, ProcessRecord, ProcessTable } from "./process-reap.ts";
import type { TerminateResult } from "./process-reap-apply.ts";

const TABLE_TIMEOUT_MS = 10_000;
const TERMINATE_TIMEOUT_MS = 15_000;
/** FILETIME の起点 (1601) から Unix 起点 (1970) までのマイクロ秒。startOrder を安全な整数に収める。 */
const FILETIME_UNIX_OFFSET_US = 11_644_473_600_000_000n;

function runPowerShell(script: string, timeoutMs: number) {
  return spawnSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-EncodedCommand",
      Buffer.from(script, "utf16le").toString("base64"),
    ],
    { encoding: "utf8", timeout: timeoutMs, windowsHide: true, maxBuffer: 64 * 1024 * 1024 },
  );
}

// startToken = 作成時刻の FILETIME を 10 で割って切り捨てた値 (マイクロ秒) の 10 進文字列 (§4)。
const WIN_TABLE_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$inv = [System.Globalization.CultureInfo]::InvariantCulture
$rows = @(Get-CimInstance Win32_Process | ForEach-Object {
  $t = $null
  if ($_.CreationDate) { $f = [decimal]$_.CreationDate.ToFileTimeUtc(); $t = (($f - ($f % 10)) / 10).ToString('0', $inv) }
  [pscustomobject]@{ p = [int]$_.ProcessId; q = [int]$_.ParentProcessId; n = [string]$_.Name; t = $t; l = $_.CommandLine }
})
ConvertTo-Json -InputObject $rows -Compress -Depth 2
`;

interface WinRow {
  p: number;
  q: number;
  n: string;
  t: string | null;
  l: string | null;
}

function startOrderFromToken(token: string | null): number | null {
  if (token === null || !/^\d+$/.test(token)) return null;
  const value = BigInt(token) - FILETIME_UNIX_OFFSET_US;
  return value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null;
}

function observeWindows(): ProcessTable {
  let lastReason = "unknown";
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = runPowerShell(WIN_TABLE_SCRIPT, TABLE_TIMEOUT_MS);
    if (result.error || result.status !== 0) {
      lastReason = result.error ? "spawn_failed_or_timeout" : `exit_${result.status}`;
      continue;
    }
    try {
      const rows = JSON.parse(result.stdout) as WinRow[];
      if (!Array.isArray(rows)) throw new Error("not array");
      return {
        kind: "ok",
        processes: rows.map(
          (row): ProcessRecord => ({
            pid: row.p,
            ppid: row.q,
            image: row.n,
            startToken: typeof row.t === "string" && row.t.length > 0 ? row.t : null,
            startOrder: startOrderFromToken(typeof row.t === "string" ? row.t : null),
            commandLine: typeof row.l === "string" ? row.l : null,
          }),
        ),
      };
    } catch {
      lastReason = "malformed_output";
    }
  }
  return { kind: "query_failed", reason: lastReason };
}

function observeLinux(): ProcessTable {
  let names: string[];
  try {
    names = readdirSync("/proc").filter((n) => /^\d+$/.test(n));
  } catch {
    return { kind: "query_failed", reason: "proc_unreadable" };
  }
  const processes: ProcessRecord[] = [];
  for (const name of names) {
    try {
      const stat = readFileSync(`/proc/${name}/stat`, "utf8");
      const close = stat.lastIndexOf(")");
      const comm = stat.slice(stat.indexOf("(") + 1, close);
      const fields = stat.slice(close + 2).split(" ");
      // fields[0] は state (stat の 3 番目)。ppid は 4 番目、starttime は 22 番目。
      const ppid = Number(fields[1]);
      const start = fields[19] ?? null;
      let commandLine: string | null = null;
      try {
        commandLine = readFileSync(`/proc/${name}/cmdline`, "utf8").split("\0").join(" ").trim();
      } catch {
        commandLine = null;
      }
      processes.push({
        pid: Number(name),
        ppid,
        image: comm,
        startToken: start,
        startOrder: start !== null && /^\d+$/.test(start) ? Number(start) : null,
        commandLine,
      });
    } catch {
      // 列挙中に終わったプロセスは表に載せない (不在として扱われる)
    }
  }
  return { kind: "ok", processes };
}

function observePs(): ProcessTable {
  const result = spawnSync("ps", ["-A", "-o", "pid=,ppid=,lstart=,args="], {
    encoding: "utf8",
    timeout: TABLE_TIMEOUT_MS,
    env: { ...process.env, LC_ALL: "C" },
  });
  if (result.error || result.status !== 0) return { kind: "query_failed", reason: "ps_failed" };
  const processes: ProcessRecord[] = [];
  for (const line of result.stdout.split("\n")) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 8) continue;
    const [pid, ppid, ...rest] = parts;
    const lstart = rest.slice(0, 5).join(" ");
    const args = rest.slice(5).join(" ");
    processes.push({
      pid: Number(pid),
      ppid: Number(ppid),
      image: basename(rest[5] ?? ""),
      startToken: lstart,
      startOrder: null,
      commandLine: args,
    });
  }
  return { kind: "ok", processes };
}

/** プロセス表を 1 回取る (§4)。失敗は query_failed で返し、投げない。 */
export function observeProcessTable(platform: NodeJS.Platform = process.platform): ProcessTable {
  try {
    if (platform === "win32") return observeWindows();
    if (platform === "linux") return observeLinux();
    return observePs();
  } catch {
    return { kind: "query_failed", reason: "observe_threw" };
  }
}

function psQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

const TERMINATE_EXIT: Record<number, TerminateResult> = {
  0: "terminated",
  10: "absent",
  12: "identity_mismatch",
  13: "protected",
};

/**
 * 照合した 1 プロセスだけを止める (§6.3)。handle を保持してから startToken と image を照合し、
 * 同じ handle で止める。Windows 以外は止めない ("failed")。
 */
export function terminateIfIdentity(
  target: ProcessIdentity,
  hostImages: string[],
  platform: NodeJS.Platform = process.platform,
): TerminateResult {
  if (platform !== "win32") return "failed";
  if (!Number.isInteger(target.pid) || target.pid <= 0 || !target.startToken) return "failed";
  if (!/^\d+$/.test(target.startToken)) return "identity_mismatch";
  const names = hostImages.map((n) => psQuote(n.toLowerCase().replace(/\.exe$/, ""))).join(",");
  const script = `
$ErrorActionPreference = 'Stop'
$inv = [System.Globalization.CultureInfo]::InvariantCulture
try { $p = [System.Diagnostics.Process]::GetProcessById(${target.pid}) } catch { exit 10 }
try { $null = $p.Handle } catch { exit 11 }
try { $f = [decimal]$p.StartTime.ToFileTimeUtc() } catch { exit 11 }
$t = (($f - ($f % 10)) / 10).ToString('0', $inv)
if ($t -ne ${psQuote(target.startToken)}) { exit 12 }
$hosts = @(${names})
if ($hosts -contains $p.ProcessName.ToLowerInvariant()) { exit 13 }
try { $p.Kill(); if (-not $p.WaitForExit(5000)) { exit 14 } } catch { exit 14 }
exit 0
`;
  try {
    const result = runPowerShell(script, TERMINATE_TIMEOUT_MS);
    if (result.error || typeof result.status !== "number") return "failed";
    return TERMINATE_EXIT[result.status] ?? "failed";
  } catch {
    return "failed";
  }
}
