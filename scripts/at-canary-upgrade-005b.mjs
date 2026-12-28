import "../src/runtime/windows-hide.ts";
// AT-CANARY-UPGRADE-005B runner (L12 consumer-runtime-upgrade-acceptance-test-design.md, #1909).
// Starts the guard commands REGISTERED in a disposable consumer's .claude/settings.json.
//  - Normal trials (cold 1 + warm 2, allow and deny) and an in-budget delay trial start the registered
//    command directly, with the registered argv and timeout.
//  - Forced-timeout trials run through the REAL host (claude -p, the same launch as AT-CANARY-UPGRADE-005):
//    the host starts the registered hook, the hook is delayed past its registered timeout, and the host's own
//    termination and its block message are observed (nothing is synthesized).
// The delay is injected only through NODE_OPTIONS=--require <delay module> and two env variables, scoped to the
// guard under test, so the real registered command and the real guard run unchanged. No human action is required.
// Usage: node dev/scripts/at-canary-upgrade-005b.mjs --consumer <dir> --host <claude.exe> [--evidence <file>]
//        [--within-delay-s 10] [--over-margin-s 2] [--host-model <model>]
import { spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const GUARDS = Object.freeze([
  { id: "work-guard", matcher: "Edit|Write|MultiEdit", tool: "Edit" },
  { id: "agent-guard", matcher: "Agent|Task", tool: "Agent" },
]);
export const DELAY_ENV = "UT_TDD_005B_DELAY_MS";
export const DELAY_TARGET_ENV = "UT_TDD_005B_DELAY_TARGET";
// Delays only the node process whose argv names the guard under test (other hooks are untouched).
const DELAY_MODULE =
  "const ms = Number(process.env.UT_TDD_005B_DELAY_MS || 0);\n" +
  "const target = process.env.UT_TDD_005B_DELAY_TARGET;\n" +
  "if (ms > 0 && target && process.argv.includes(target)) {\n" +
  "  delete process.env.UT_TDD_005B_DELAY_MS;\n" +
  "  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);\n}\n";
const CLOSE_WAIT_MS = 10_000;
const SETTLE_MS = 3_000;
const SURVIVOR_DEADLINE_MS = 15_000;

export function findRegisteredGuard(settings, guard) {
  const entry = (settings?.hooks?.PreToolUse ?? []).find((e) => e.matcher === guard.matcher);
  const hook = entry?.hooks?.find((h) => h.type === "command" && Array.isArray(h.args));
  if (!hook || typeof hook.command !== "string" || !Number.isFinite(hook.timeout))
    throw new Error(`registered-guard-missing:${guard.id}`);
  return { command: hook.command, args: hook.args, timeout: hook.timeout, onFailure: hook.onFailure };
}

// Ordinary inputs: [label, expected exit code, hook stdin payload].
export function normalCases(guard, root) {
  const base = { hook_event_name: "PreToolUse", session_id: "at-005b", cwd: root };
  if (guard.id === "work-guard") {
    const edit = (file, oldString) => ({
      ...base,
      tool_name: "Edit",
      tool_input: { file_path: join(root, file), old_string: oldString, new_string: "x" },
    });
    return [
      ["allow", 0, edit("at-005b-new.txt", "")],
      ["deny", 2, edit("README.md", "fixture")],
    ];
  }
  const agent = (type, extra) => ({
    ...base,
    tool_name: "Agent",
    tool_input: { subagent_type: type, description: "d", prompt: "p", ...extra },
  });
  return [
    ["allow", 0, agent("general-purpose", { model: "sonnet" })],
    ["deny", 2, agent("at-005b-not-allowlisted-type", {})],
  ];
}

// Walks the process table from a root pid. Windows keeps the parent pid of a process after that parent exits, and
// the number can be reused, so a row created before its supposed parent is not a child of it (#2160). A row stays
// when either creation time is unknown: a real child must never be dropped.
export function selectDescendants(rows, rootPid) {
  const createdMs = new Map(rows.map((r) => [r.pid, r.createdMs]));
  const found = new Map();
  const queue = [rootPid];
  while (queue.length) {
    const parent = queue.shift();
    const parentCreatedMs = createdMs.get(parent) ?? null;
    for (const r of rows) {
      if (r.ppid !== parent || r.pid === rootPid || found.has(r.pid)) continue;
      if (parentCreatedMs !== null && r.createdMs !== null && r.createdMs < parentCreatedMs) continue;
      found.set(r.pid, r);
      queue.push(r.pid);
    }
  }
  return [...found.values()];
}

// Drops the pids that now belong to another process than the recorded one (#2160). A pid stays unless both creation
// times are known and differ: a real survivor must never be dropped.
export function dropReusedPids(pids, recordedMs, rows) {
  const currentMs = new Map(rows.map((r) => [r.pid, r.createdMs]));
  return pids.filter((pid) => {
    const recorded = recordedMs.get(pid) ?? null;
    const current = currentMs.get(pid) ?? null;
    return recorded === null || current === null || recorded === current;
  });
}

// The process table as [{ pid, ppid, createdMs, match }], where match says whether the command line contains `needle`.
// Only pids, the creation time and the match flag leave the shell on Windows: no command line is read into this
// process or printed. Throws when the listing fails: an unreadable table must never look like "no children".
function processTable(needle) {
  const win = process.platform === "win32";
  const env = { ...process.env, AT005B_NEEDLE: needle };
  const script =
    "$out = @(Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{" +
    "pid = [int]$_.ProcessId; ppid = [int]$_.ParentProcessId;" +
    "createdMs = $(if ($_.CreationDate) { ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } else { $null });" +
    "match = ([string]$_.CommandLine).Contains($env:AT005B_NEEDLE) } });" +
    "ConvertTo-Json -InputObject $out -Compress";
  const listing = win
    ? spawnSync("pwsh", ["-NoProfile", "-Command", script], { encoding: "utf8", windowsHide: true, env })
    : spawnSync("ps", ["-eo", "pid=,ppid=,args="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (listing.status !== 0 || !listing.stdout.trim()) throw new Error("process-table-unavailable");
  if (win) return JSON.parse(listing.stdout).map((r) => ({ ...r, match: r.match === true }));
  // POSIX: only pid, ppid and the match flag are kept from each line; the command line is dropped at once.
  // An orphan is reparented there, so its ppid never names a reused pid and no creation time is needed.
  return listing.stdout
    .trim()
    .split("\n")
    .map((l) => {
      const m = l.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/);
      return { pid: Number(m?.[1]), ppid: Number(m?.[2]), createdMs: null, match: (m?.[3] ?? "").includes(needle) };
    });
}

export const descendants = (rootPid, needle) => selectDescendants(processTable(needle), rootPid);

// Only ESRCH proves absence; EPERM and any other error mean the process may still exist.
export const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code !== "ESRCH";
  }
};

// The host reaps the hook's processes asynchronously after it cuts the hook, and under load that can take longer
// than the fixed settle. Poll until every pid is gone or the deadline passes, so only a process that is still
// there at the deadline counts as a survivor (#2160).
export const waitForSurvivorsGone = async (pids, { deadlineMs, pollMs = 250 }) => {
  const deadline = Date.now() + deadlineMs;
  let left = pids.filter(alive);
  while (left.length > 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, pollMs));
    left = left.filter(alive);
  }
  return left;
};

// Every *.lock under the git directories git itself resolves (works for linked worktrees too).
export const lockFiles = (root) => {
  const dirs = new Set();
  for (const flag of ["--git-dir", "--git-common-dir"]) {
    const r = spawnSync("git", ["-C", root, "rev-parse", flag], { encoding: "utf8", windowsHide: true });
    if (r.status !== 0) throw new Error("git-dir-unresolved");
    dirs.add(resolve(root, r.stdout.trim()));
  }
  const found = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(dir, e.name));
      else if (e.name.endsWith(".lock")) found.push(join(dir, e.name));
    }
  };
  for (const d of dirs) if (existsSync(d)) walk(d);
  return found;
};

// Reads the host's stream-json lines: when the tool was requested, and the tool result the host returned.
export function parseHostStream(lines, tool) {
  let use;
  let result;
  for (const l of lines) {
    let j;
    try {
      j = JSON.parse(l);
    } catch {
      continue;
    }
    const content = j?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const c of content) {
      if (c.type === "tool_use" && c.name === tool && !use) use = { id: c.id };
      if (c.type === "tool_result" && use && c.tool_use_id === use.id && !result)
        result = {
          isError: c.is_error === true,
          text: typeof c.content === "string" ? c.content : JSON.stringify(c.content),
        };
    }
  }
  return { use, result };
}

// Judges one forced-timeout attempt observed through the host. Pure, so the criteria are testable.
export function judgeTimeoutAttempt(a) {
  const reasons = [];
  if (!a.toolRequested) reasons.push("tool-not-requested(unchecked)");
  else if (!a.resultText) reasons.push("host-returned-no-tool-result");
  if (a.resultText !== undefined) {
    const blocked =
      a.resultIsError === true &&
      new RegExp(`PreToolUse:${a.tool} hook error: .*timed out; blocking because onFailure is "block"`).test(a.resultText);
    if (!blocked) reasons.push("host-message-not-timeout-block");
    if (!(a.elapsedMs > a.timeoutSeconds * 1000)) reasons.push("not-timed-out(unchecked)");
  }
  if (a.onFailure !== "block") reasons.push("onFailure-not-block");
  if (a.hookPids.length === 0) reasons.push("hook-process-never-observed(unchecked)");
  if (a.treeUnavailable) reasons.push("process-tree-unavailable");
  if (a.survivors.length > 0) reasons.push("child-process-survived");
  if (a.locks.length > 0) reasons.push("lock-remained");
  return { pass: reasons.length === 0, reasons };
}

function injectedEnv(root, delayModule, delayMs, target) {
  const env = { ...process.env, CLAUDE_PROJECT_DIR: root };
  if (delayMs > 0) {
    env[DELAY_ENV] = String(delayMs);
    env[DELAY_TARGET_ENV] = target;
    env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ""} --require "${delayModule.replaceAll("\\", "/")}"`.trim();
  }
  return env;
}

const killTree = (pid) => {
  if (process.platform === "win32") spawnSync("taskkill", ["/T", "/F", "/PID", String(pid)], { windowsHide: true });
  else
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
};

// Direct start of the registered command (normal and in-budget trials). Killed at the registered timeout.
function runDirect({ root, registered, payload, delayMs, delayModule, target }) {
  return new Promise((resolveRun) => {
    const startedAt = Date.now();
    const child = spawn(registered.command, registered.args, {
      cwd: root,
      env: injectedEnv(root, delayModule, delayMs, target),
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.stdin.end(JSON.stringify(payload));
    let killed = false;
    let done = false;
    let closeTimer;
    const finish = (code, signal) => {
      if (done) return;
      done = true;
      clearTimeout(closeTimer);
      resolveRun({
        exit: code, signal, killed, elapsedMs: Date.now() - startedAt, pid: child.pid,
        startedAt: new Date(startedAt).toISOString(), endedAt: new Date().toISOString(),
        message: out.slice(0, 200).replace(/\s+/g, " "),
      });
    };
    const timer = setTimeout(() => {
      killed = true;
      child.kill("SIGTERM");
      closeTimer = setTimeout(() => {
        killTree(child.pid);
        finish(null, null);
      }, CLOSE_WAIT_MS);
    }, registered.timeout * 1000);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      finish(code, signal);
    });
  });
}

// Forced timeout through the real host: observe the host's tool result and the hook process after it.
function runHostTimeout({ root, claude, guard, registered, delayModule, over, model }) {
  return new Promise((resolveRun) => {
    const prompt =
      guard.tool === "Edit"
        ? `Use the Edit tool exactly once: file_path ${join(root, "at-005b-host.txt")}, old_string empty, new_string hello. Do nothing else.`
        : 'Use the Agent tool exactly once with subagent_type "general-purpose", model "sonnet", description "d", prompt "p". Do nothing else.';
    const args = ["-p", prompt, "--output-format", "stream-json", "--verbose", "--permission-mode", "acceptEdits", "--max-turns", "2", "--allowedTools", guard.tool];
    if (model) args.push("--model", model);
    const startedAt = Date.now();
    // A script host (used by the unit test's fake host) is launched through node; claude.exe is launched directly.
    const script = /\.(c|m)?js$/.test(claude);
    const child = spawn(script ? process.execPath : claude, script ? [claude, ...args] : args, {
      cwd: root,
      env: injectedEnv(root, delayModule, over * 1000, guard.id),
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const lines = [];
    let buf = "";
    let useAt;
    let resultAt;
    const hookCreatedMs = new Map();
    let treeUnavailable = false;
    let done = false;
    const snapshot = () => {
      try {
        // Remember every process whose command line names the guard AND every descendant of one (a guard's own
        // git or helper children), so a child that outlives its parent is still checked after the result.
        const rows = descendants(child.pid, guard.id);
        // A recorded pid seen again under the host may be a new process: follow its latest creation time.
        for (const r of rows) if (hookCreatedMs.has(r.pid)) hookCreatedMs.set(r.pid, r.createdMs);
        for (let grew = true; grew; ) {
          grew = false;
          for (const r of rows)
            if (!hookCreatedMs.has(r.pid) && (r.match || hookCreatedMs.has(r.ppid))) {
              hookCreatedMs.set(r.pid, r.createdMs);
              grew = true;
            }
        }
      } catch {
        treeUnavailable = true;
      }
    };
    // Sample the host's process tree back to back while it waits on the hook, so a slow process listing under
    // load cannot miss the hook; every guard-named process seen is remembered and checked after the result.
    const sampleUntilResult = () => {
      if (done || resultAt !== undefined) return;
      snapshot();
      setTimeout(sampleUntilResult, 200);
    };
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(cap);
      const { use, result } = parseHostStream(lines.map((x) => x.text), guard.tool);
      setTimeout(async () => {
        const hookPids = [...hookCreatedMs.keys()];
        let survivors = await waitForSurvivorsGone(hookPids, { deadlineMs: SURVIVOR_DEADLINE_MS });
        if (survivors.length > 0) {
          try {
            survivors = dropReusedPids(survivors, hookCreatedMs, processTable(guard.id));
          } catch {
            treeUnavailable = true;
          }
        }
        killTree(child.pid);
        resolveRun({
          pid: child.pid, startedAt: new Date(startedAt).toISOString(), endedAt: new Date().toISOString(),
          toolRequested: use !== undefined, toolRequestedAtMs: useAt, resultAtMs: resultAt,
          elapsedMs: useAt !== undefined && resultAt !== undefined ? resultAt - useAt : 0,
          resultText: result?.text, resultIsError: result?.isError,
          hookPids, treeUnavailable, survivors, message: (result?.text ?? "").slice(0, 300),
        });
      }, SETTLE_MS);
    };
    // Never hang: the host must return the tool result within the delay plus a margin.
    const cap = setTimeout(finish, (registered.timeout + over + 120) * 1000);
    child.stdout.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const text = buf.slice(0, i);
        buf = buf.slice(i + 1);
        lines.push({ text });
        const { use, result } = parseHostStream([text], guard.tool);
        if (use && useAt === undefined) {
          useAt = Date.now();
          // Record the hook process while the host is waiting on it, before the host's termination.
          setImmediate(sampleUntilResult);
        }
        if (/"tool_result"/.test(text) && useAt !== undefined && resultAt === undefined) {
          const parsed = parseHostStream(lines.map((x) => x.text), guard.tool);
          if (parsed.result) {
            resultAt = Date.now();
            finish();
          }
        }
        void result;
      }
    });
    child.on("close", () => finish());
  });
}

function removeColdState(root) {
  const file = join(root, ".ut-tdd", "state", "agent-slots.json");
  const existed = existsSync(file);
  rmSync(file, { force: true });
  return existed;
}

export async function runAt005b({ consumer, host, hostModel, withinDelayS = 10, overMarginS = 2 }) {
  if (!host || !existsSync(host)) throw new Error("host-claude-missing");
  const root = resolve(consumer);
  const settings = JSON.parse(readFileSync(join(root, ".claude", "settings.json"), "utf8"));
  const moduleDir = mkdtempSync(join(tmpdir(), "at-005b-delay-"));
  const delayModule = join(moduleDir, "delay.cjs");
  writeFileSync(delayModule, DELAY_MODULE);
  const trials = [];
  // The work-guard deny input needs a tracked file with an uncommitted change this session did not make.
  const tracked = spawnSync("git", ["-C", root, "ls-files", "--error-unmatch", "README.md"], { windowsHide: true });
  if (tracked.status !== 0) throw new Error("fixture-missing:tracked README.md");
  const readmePath = join(root, "README.md");
  const readmeBefore = readFileSync(readmePath);
  appendFileSync(readmePath, "\n<!-- at-005b foreign change -->\n");
  try {
    for (const guard of GUARDS) {
      const registered = findRegisteredGuard(settings, guard);
      // Normal trials: cold 1 then warm 2, each with the allow and the deny input. The consumer has no hook cache
      // of its own; cold removes the one regenerable state file a guard reads (.ut-tdd/state/agent-slots.json).
      for (const phase of ["cold", "warm1", "warm2"]) {
        const coldRemoved = phase === "cold" ? removeColdState(root) : undefined;
        for (const [label, expectedExit, payload] of normalCases(guard, root)) {
          const r = await runDirect({ root, registered, payload, delayMs: 0, delayModule, target: guard.id });
          trials.push({ kind: "normal", guard: guard.id, phase, input: label, expectedExit, coldRemoved, registered, ...r, pass: !r.killed && r.exit === expectedExit });
        }
      }
      // Within the budget: a delay below the registered timeout must still return the verdict.
      const within = Math.min(withinDelayS, Math.max(1, Math.floor(registered.timeout / 2)));
      const [, , allowPayload] = normalCases(guard, root)[0];
      const w = await runDirect({ root, registered, payload: allowPayload, delayMs: within * 1000, delayModule, target: guard.id });
      trials.push({ kind: "within-budget", guard: guard.id, delaySeconds: within, registered, ...w, pass: !w.killed && w.exit === 0 });
      // Forced timeout through the real host.
      const over = registered.timeout + overMarginS;
      const t = await runHostTimeout({ root, claude: host, guard, registered, delayModule, over, model: hostModel });
      const locks = lockFiles(root);
      const judged = judgeTimeoutAttempt({ ...t, tool: guard.tool, timeoutSeconds: registered.timeout, onFailure: registered.onFailure, locks });
      trials.push({
        kind: "forced-timeout", guard: guard.id, delaySeconds: over, host,
        injection: `NODE_OPTIONS=--require delay module + ${DELAY_ENV} + ${DELAY_TARGET_ENV}=${guard.id}`,
        locks, registered, ...t, ...judged,
      });
    }
  } finally {
    writeFileSync(readmePath, readmeBefore);
  }
  const forced = GUARDS.every((g) => trials.some((t) => t.kind === "forced-timeout" && t.guard === g.id && t.pass));
  return { schema: "ut-tdd.at-canary-upgrade-005b/v2", consumer: root, ok: forced && trials.every((t) => t.pass), forcedTimeoutForEveryGuard: forced, trials };
}

function parseArgs(argv) {
  const o = { withinDelayS: 10, overMarginS: 2 };
  for (let i = 0; i < argv.length; i += 2) {
    const k = argv[i];
    const v = argv[i + 1];
    if (k === "--consumer") o.consumer = v;
    else if (k === "--host") o.host = v;
    else if (k === "--host-model") o.hostModel = v;
    else if (k === "--evidence") o.evidence = v;
    else if (k === "--within-delay-s") o.withinDelayS = Number(v);
    else if (k === "--over-margin-s") o.overMarginS = Number(v);
    else return undefined;
  }
  return o.consumer && o.host ? o : undefined;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts) {
    process.stderr.write("usage: at-canary-upgrade-005b.mjs --consumer <dir> --host <claude.exe> [--evidence <file>] [--host-model M] [--within-delay-s N] [--over-margin-s N]\n");
    process.exit(2);
  }
  const result = await runAt005b(opts);
  if (opts.evidence) writeFileSync(opts.evidence, JSON.stringify(result, null, 2));
  process.stdout.write(`005B ${result.ok ? "PASS" : "FAIL"} (forced timeout observed through the host for every guard: ${result.forcedTimeoutForEveryGuard})\n`);
  for (const t of result.trials)
    process.stdout.write(`${t.pass ? "ok  " : "FAIL"} ${t.kind} ${t.guard} ${t.phase ?? ""} ${t.input ?? ""} exit=${t.exit ?? "-"} ms=${t.elapsedMs}${t.reasons?.length ? ` ${t.reasons.join(",")}` : ""}\n`);
  process.exit(result.ok ? 0 : 1);
}
