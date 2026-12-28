/**
 * hook を登録どおりの timeout で起動する決定的な実行器 (FR-085 / AC-101 (b))。
 * 契約: dev/docs/design/harness/L6-function-design/human-free-acceptance.md §6、§9 (I3、I4、I8)
 *
 * `.claude/settings.json` から対象 hook の command・`timeout` (秒)・`onFailure` を読み、host と同じ条件で
 * process を起動する。時間切れのときは process tree ごと終了させる。判定は `onFailure` から導く。
 * 実行器は host の kill の模型であり、host と同じ挙動かは実 CLI との突き合わせ (L7 017) が要る。
 * settings と hook の script は読むだけで、書き換えない。
 */
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

export type HookHostVerdict = "block" | "allow_on_failure" | "allow";

export interface HookHostOptions {
  settingsPath: string;
  event: string;
  matcher: string;
  cwd: string;
}

export interface HookHostResult {
  verdict: HookHostVerdict;
  timedOut: boolean;
  elapsedMs: number;
  exitCode: number | null;
}

interface RegisteredHook {
  command: string;
  timeoutMs: number;
  onFailure: string | undefined;
}

interface SettingsHook {
  command?: unknown;
  timeout?: unknown;
  onFailure?: unknown;
}
interface SettingsEntry {
  matcher?: unknown;
  hooks?: SettingsHook[];
}

function registeredHook(options: HookHostOptions): RegisteredHook {
  const settings = JSON.parse(readFileSync(options.settingsPath, "utf8")) as {
    hooks?: Record<string, SettingsEntry[]>;
  };
  const entries = settings.hooks?.[options.event] ?? [];
  const entry = entries.find((candidate) => candidate.matcher === options.matcher);
  const hook = entry?.hooks?.[0];
  if (!hook || typeof hook.command !== "string") {
    throw new Error(`no hook registered for ${options.event} / ${options.matcher}`);
  }
  if (typeof hook.timeout !== "number" || !(hook.timeout > 0)) {
    throw new Error(`hook for ${options.event} / ${options.matcher} has no registered timeout`);
  }
  return {
    command: hook.command,
    timeoutMs: hook.timeout * 1000,
    onFailure: typeof hook.onFailure === "string" ? hook.onFailure : undefined,
  };
}

/**
 * Windows の taskkill /T /F を待つ上限。負荷時の Windows では tree の列挙と終了に 2.5〜3.5 秒かかった
 * (#2177 r1 の実測: 打ち切りの run の所要 5568〜6535ms、外側の上限 3000ms)。上限が無いと後始末が無制限に延びる。
 */
export const TASKKILL_TIMEOUT_MS = 5000;

/** process tree ごと終了させる。Windows は taskkill、POSIX は process group。 */
export function killProcessTree(pid: number): void {
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
      windowsHide: true,
      timeout: TASKKILL_TIMEOUT_MS,
    });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // 既に終了している。
    }
  }
}

/**
 * 一覧の取得元の準備 (PowerShell の起動と CIM の最初の応答) を `list()` が待つ上限と、準備後の一覧 1 回の上限。
 * 準備は負荷時の Windows CI で、一覧と合わせて 20 秒を超えることがある (#3066)。どちらの超過も reject する。
 */
export const PROCESS_LIST_LIMITS = { prepareMs: 30000, listMs: 20000 };
/** 回収を繰り返す回数の上限、回収した process の消滅を待つ上限。 */
const REAP_MAX_ROUNDS = 20;
const REAP_GONE_TIMEOUT_MS = 5000;
// stdin に `list` が来るたびに、Win32_Process の一覧 (pid,親 pid,起動時刻の epoch ms) と END を書く。
// 起動時に CIM を一度呼んで温めておき、その前後に STARTED と READY を書く。CIM の失敗は終了 (非 0) になり、呼び出し側は失敗として扱う。
const LISTER_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "[Console]::Out.WriteLine('STARTED'); [Console]::Out.Flush()",
  "$null = Get-CimInstance Win32_Process -Filter 'ProcessId = 0'",
  "[Console]::Out.WriteLine('READY'); [Console]::Out.Flush()",
  "while ([Console]::In.ReadLine() -eq 'list') { foreach ($p in Get-CimInstance Win32_Process) { if ($p.CreationDate) { [Console]::Out.WriteLine(('{0},{1},{2}' -f $p.ProcessId, $p.ParentProcessId, ([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds())) } }; [Console]::Out.WriteLine('END'); [Console]::Out.Flush() }",
].join("; ");

export interface ProcessRow {
  pid: number;
  ppid: number;
  createdMs: number;
}

const PROCESS_ROW = /^(\d+),(\d+),(\d+)$/;

/**
 * 一覧の 1 行 `pid,親 pid,起動時刻の epoch ms` を読む。形式の検証は値の真偽に依らない
 * (CIM は System Idle Process を `0,0,<起動時刻>` で返す。PID 0 は正当な行)。形式に合わない行は undefined。
 */
export function parseProcessRow(line: string): ProcessRow | undefined {
  const match = PROCESS_ROW.exec(line.trim());
  if (!match) return undefined;
  return { pid: Number(match[1]), ppid: Number(match[2]), createdMs: Number(match[3]) };
}

/** Windows の process 一覧を、起動済みの 1 つの PowerShell から取る。列挙の失敗は reject (空一覧と区別する)。 */
export interface ProcessLister {
  list(): Promise<ProcessRow[]>;
  close(): void;
}

interface PendingList {
  rows: ProcessRow[];
  resolve: (rows: ProcessRow[]) => void;
  reject: (error: Error) => void;
}

/** 一覧 1 回の待ち時間。`start` から数え、準備が終わった時点で一覧の上限に数え直す。timer は常に 1 つ。 */
export interface ListingDeadline {
  start(): void;
  stop(): void;
  /** 準備中の行を読む。準備が終わる前の行なら true (一覧の行ではない)。 */
  readPreparation(line: string): boolean;
}

/** 取得元の段階を追い、上限を超えたら段階を示した Error を `onTimeout` に渡す。 */
export function createListingDeadline(
  limits: typeof PROCESS_LIST_LIMITS,
  onTimeout: (error: Error) => void,
): ListingDeadline {
  const startedAt = Date.now();
  let phase: "shell start" | "first CIM query" | "listing" = "shell start";
  let timer: NodeJS.Timeout | undefined;
  const stop = (): void => {
    clearTimeout(timer);
    timer = undefined;
  };
  const start = (): void => {
    stop();
    const limitMs = phase === "listing" ? limits.listMs : limits.prepareMs;
    timer = setTimeout(() => {
      const detail = `phase: ${phase}, limit ${limitMs}ms, ${Date.now() - startedAt}ms since start`;
      onTimeout(new Error(`process listing timed out (${detail})`));
    }, limitMs);
  };
  return {
    start,
    stop,
    readPreparation: (line) => {
      if (phase === "listing") return false;
      if (line.trim() === "STARTED") phase = "first CIM query";
      if (line.trim() === "READY") {
        phase = "listing";
        // 準備を待っていた一覧は、ここから一覧の上限で数え直す。
        if (timer) start();
      }
      return true;
    },
  };
}

/** hook の起動と同時に起動し、時間切れの時点で PowerShell の起動を待たずに列挙できるようにする。 */
export function startProcessLister(
  shell = "powershell.exe",
  limits = PROCESS_LIST_LIMITS,
): ProcessLister {
  const ps = spawn(shell, ["-NoProfile", "-NonInteractive", "-Command", LISTER_SCRIPT], {
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true,
  });
  let failure: Error | undefined;
  let pending: PendingList | undefined;
  let buffer = "";
  const settle = (error?: Error): void => {
    const current = pending;
    if (!current) return;
    pending = undefined;
    deadline.stop();
    if (error) current.reject(error);
    else if (current.rows.length === 0) current.reject(new Error("process listing was empty"));
    else current.resolve(current.rows);
  };
  const fail = (error: Error): void => {
    failure ??= error;
    settle(failure);
  };
  const deadline = createListingDeadline(limits, fail);
  ps.on("error", fail);
  ps.stdin?.on("error", () => undefined);
  ps.on("exit", (code) => fail(new Error(`process lister exited (code ${code})`)));
  ps.stdout?.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (deadline.readPreparation(line) || !pending) continue;
      if (line.trim() === "END") {
        settle();
        continue;
      }
      const row = parseProcessRow(line);
      if (!row) settle(new Error(`unparsable process listing line: ${line}`));
      // PID 0 (System Idle Process) は hook の子孫になりえないので、一覧に入れない。
      else if (row.pid !== 0) pending.rows.push(row);
    }
  });
  return {
    list: () =>
      new Promise((resolve, reject) => {
        if (failure) return reject(failure);
        pending = { rows: [], resolve, reject };
        deadline.start();
        ps.stdin?.write("list\n");
      }),
    close: () => {
      failure ??= new Error("process lister closed");
      ps.stdin?.end();
      ps.kill();
    },
  };
}

/**
 * process 一覧から、`known` (root と回収済みの pid) の子孫で、まだ `known` に無いものを返す。
 * ParentProcessId を root からたどれる process だけを含め、root の親や兄弟は含めない。
 * 起動が `sinceMs` (hook の起動) より前の process は、pid の再利用とみなして除き、その子もたどらない。
 */
export function newDescendants(
  rows: readonly ProcessRow[],
  known: ReadonlySet<number>,
  sinceMs: number,
): number[] {
  const tree = new Set(known);
  const found: number[] = [];
  for (let grew = true; grew; ) {
    grew = false;
    for (const row of rows) {
      if (tree.has(row.pid) || !tree.has(row.ppid) || row.createdMs < sinceMs) continue;
      tree.add(row.pid);
      found.push(row.pid);
      grew = true;
    }
  }
  return found;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Windows で、時間切れの root と子孫を終了させる (#2752)。taskkill /T は tree を列挙してから終了させるため、
 * 列挙の後に (まだ生きていた) 親が起動した子は残り、親の終了後は /T でたどれない (負荷時の実測で再現)。
 * そこで root を終了させてから、CIM の一覧の ParentProcessId で root から子孫をたどって終了させ、
 * 新しい子孫が出なくなるまで一覧を取り直す。親が終了しても子の ParentProcessId は残るので、終了させた pid を親に持つ子も拾える。
 * 列挙の失敗・回収の未収束・消滅の未確認は reject する (fail-close)。
 */
export async function reapProcessTree(
  root: number,
  sinceMs: number,
  lister: ProcessLister,
): Promise<void> {
  // root を先に終了させる。以後に取る一覧には、終了させた process が生前に起動した子がすべて載る。
  const known = new Set([root]);
  const killed = [root];
  const kill = (pid: number): void => {
    try {
      process.kill(pid);
    } catch {
      // 既に終了している。
    }
  };
  kill(root);
  for (let round = 0; ; round++) {
    const found = newDescendants(await lister.list(), known, sinceMs);
    if (found.length === 0) break;
    if (round >= REAP_MAX_ROUNDS) throw new Error("descendants kept spawning while being reaped");
    for (const pid of found) {
      known.add(pid);
      killed.push(pid);
      kill(pid);
    }
  }
  const deadline = Date.now() + REAP_GONE_TIMEOUT_MS;
  while (killed.some(alive)) {
    if (Date.now() > deadline) throw new Error("reaped processes did not exit");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** POSIX で、process group (detached で起動した子とその孫) が消えるまで短く待つ。Windows は `reapProcessTree` が受け持つ。 */
export async function waitForGroupGone(pid: number | undefined): Promise<void> {
  if (pid === undefined || process.platform === "win32") return;
  for (let i = 0; i < 25; i++) {
    try {
      process.kill(-pid, 0);
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** 試験用の差し替え。Windows の回収で使う一覧の取得元 (既定は `startProcessLister`)。 */
export interface HookHostDeps {
  startLister?: () => ProcessLister;
}

export function runHookUnderHostTimeout(
  options: HookHostOptions,
  deps: HookHostDeps = {},
): Promise<HookHostResult> {
  const hook = registeredHook(options);
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(hook.command, {
      cwd: options.cwd,
      shell: true,
      stdio: "ignore",
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    const lister =
      process.platform === "win32" ? (deps.startLister ?? startProcessLister)() : undefined;
    let timedOut = false;
    let settled = false;
    const finish = (exitCode: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      lister?.close();
      const failed = timedOut || exitCode === null || (exitCode !== 0 && exitCode !== 2);
      const verdict: HookHostVerdict =
        exitCode === 2
          ? "block"
          : failed
            ? hook.onFailure === "block"
              ? "block"
              : "allow_on_failure"
            : "allow";
      resolve({ verdict, timedOut, elapsedMs: Date.now() - started, exitCode });
    };
    const fail = (error: unknown): void => {
      if (settled) return;
      settled = true;
      lister?.close();
      reject(error instanceof Error ? error : new Error(String(error)));
    };
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid === undefined) return finish(null);
      // Windows: tree の回収 (子孫の消滅の確認まで) が終わってから結果を返す。elapsed は回収の時間を含む。
      if (lister) {
        reapProcessTree(child.pid, started, lister).then(() => finish(null), fail);
        return;
      }
      killProcessTree(child.pid);
      // tree の終了後に close が来ない場合の保険。
      setTimeout(() => finish(null), 2000).unref();
    }, hook.timeoutMs);
    child.on("exit", () => {
      // 孫が残らないよう、process group の終了を短く待ってから結果を返す (POSIX)。
      if (timedOut && !lister) void waitForGroupGone(child.pid).then(() => finish(null));
    });
    child.on("error", () => finish(null));
    child.on("close", (code) => {
      if (!timedOut) finish(code);
    });
  });
}
