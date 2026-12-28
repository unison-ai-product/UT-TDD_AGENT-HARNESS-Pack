import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, heavyIt, it } from "./support/hook-bounds.ts";
import { removeTestTree } from "./support/temp-tree.ts";

// AT-CANARY-UPGRADE-005B runner (L12 §3, #1909). The stub guard and the fake host below stand in only for the
// guard body and for claude.exe; the runner itself starts the command registered in .claude/settings.json.
interface Runner {
  GUARDS: readonly { id: string; matcher: string; tool: string }[];
  findRegisteredGuard(
    settings: unknown,
    guard: { id: string; matcher: string },
  ): { command: string; args: string[]; timeout: number; onFailure?: string };
  parseHostStream(
    lines: string[],
    tool: string,
  ): { use?: { id: string }; result?: { isError: boolean; text: string } };
  judgeTimeoutAttempt(a: Record<string, unknown>): { pass: boolean; reasons: string[] };
  selectDescendants(
    rows: { pid: number; ppid: number; createdMs: number | null; match: boolean }[],
    rootPid: number,
  ): { pid: number; ppid: number; match: boolean }[];
  dropReusedPids(
    pids: number[],
    recordedMs: Map<number, number | null>,
    rows: { pid: number; createdMs: number | null }[],
  ): number[];
  waitForSurvivorsGone(
    pids: number[],
    o: { deadlineMs: number; pollMs?: number },
  ): Promise<number[]>;
  runAt005b(o: {
    consumer: string;
    host: string;
    withinDelayS?: number;
    overMarginS?: number;
  }): Promise<{
    ok: boolean;
    forcedTimeoutForEveryGuard: boolean;
    trials: { kind: string; guard: string; pass: boolean; reasons?: string[] }[];
  }>;
}

const load = async (): Promise<Runner> =>
  (await import(
    pathToFileURL(join(process.cwd(), "dev/scripts", "at-canary-upgrade-005b.mjs")).href
  )) as Runner;

const MSG =
  'PreToolUse:Edit hook error: [node guard.cjs]: timed out; blocking because onFailure is "block"';
const attempt = {
  tool: "Edit",
  toolRequested: true,
  resultText: MSG,
  resultIsError: true,
  elapsedMs: 3500,
  timeoutSeconds: 3,
  onFailure: "block",
  hookPids: [4242],
  treeUnavailable: false,
  survivors: [] as number[],
  locks: [] as string[],
};

// Stub guard: exit 2 for the deny inputs, otherwise exit 0.
const STUB = `let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const p=JSON.parse(d);const t=p.tool_input||{};
const deny=(t.file_path||"").endsWith("README.md")||t.subagent_type==="at-005b-not-allowlisted-type";
if(deny){process.stderr.write("BLOCK stub");process.exit(2)}process.exit(0)});`;

// Fake host: emits the tool_use, starts the registered hook with the inherited env, kills it at the registered
// timeout, then emits the tool_result the way the host does for a timed-out blocking hook.
const FAKE_HOST = `const {spawn}=require("node:child_process");const fs=require("node:fs");
const prompt=process.argv[process.argv.indexOf("-p")+1];const tool=prompt.includes("Edit tool")?"Edit":"Agent";
const s=JSON.parse(fs.readFileSync(".claude/settings.json","utf8"));
const h=s.hooks.PreToolUse.find(e=>e.matcher.split("|").includes(tool)).hooks[0];
console.log(JSON.stringify({type:"assistant",message:{content:[{type:"tool_use",id:"t1",name:tool,input:{}}]}}));
const c=spawn(h.command,h.args,{env:process.env,stdio:["pipe","ignore","ignore"]});c.stdin.end("{}");
const k=setTimeout(()=>{c.kill();console.log(JSON.stringify({type:"user",message:{content:[{type:"tool_result",tool_use_id:"t1",is_error:true,
content:"PreToolUse:"+tool+" hook error: [node guard.cjs]: timed out; blocking because onFailure is \\"block\\""}]}}));},h.timeout*1000);
c.on("close",()=>{});setInterval(()=>{},1000);`;

function makeConsumer(onFailure: string): { root: string; host: string } {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ut-at005b-")));
  const git = (...args: string[]) => spawnSync("git", ["-C", root, ...args], { windowsHide: true });
  git("init", "-q");
  writeFileSync(join(root, "README.md"), "# fixture\n");
  git("add", "README.md");
  git("-c", "user.name=fx", "-c", "user.email=fx@example.com", "commit", "-q", "-m", "fixture");
  writeFileSync(join(root, "guard.cjs"), STUB);
  const hook = (id: string) => ({
    type: "command",
    command: "node",
    args: ["guard.cjs", id],
    timeout: 20,
    onFailure,
  });
  mkdirSync(join(root, ".claude"));
  writeFileSync(
    join(root, ".claude", "settings.json"),
    JSON.stringify({
      hooks: {
        PreToolUse: [
          { matcher: "Agent|Task", hooks: [hook("agent-guard")] },
          { matcher: "Edit|Write|MultiEdit", hooks: [hook("work-guard")] },
        ],
      },
    }),
  );
  const host = join(root, "fake-host.cjs");
  writeFileSync(host, `#!/usr/bin/env node\n${FAKE_HOST}`);
  return { root, host };
}

describe("AT-CANARY-UPGRADE-005B runner", () => {
  it("passes a host-observed timeout attempt only when every L12 condition holds", async () => {
    const { judgeTimeoutAttempt } = await load();
    expect(judgeTimeoutAttempt(attempt)).toEqual({ pass: true, reasons: [] });
    const reasons = (patch: Record<string, unknown>) =>
      judgeTimeoutAttempt({ ...attempt, ...patch }).reasons;
    expect(reasons({ elapsedMs: 2900 })).toContain("not-timed-out(unchecked)");
    expect(reasons({ onFailure: "allow" })).toContain("onFailure-not-block");
    expect(reasons({ toolRequested: false })).toContain("tool-not-requested(unchecked)");
    expect(reasons({ resultText: undefined })).toContain("host-returned-no-tool-result");
    expect(reasons({ resultIsError: false })).toContain("host-message-not-timeout-block");
    expect(reasons({ resultText: "BLOCK stub" })).toContain("host-message-not-timeout-block");
    expect(reasons({ hookPids: [] })).toContain("hook-process-never-observed(unchecked)");
    expect(reasons({ treeUnavailable: true })).toContain("process-tree-unavailable");
    expect(reasons({ survivors: [1234] })).toContain("child-process-survived");
    expect(reasons({ locks: ["index.lock"] })).toContain("lock-remained");
  });

  it("waits a bounded time for a slow-exiting hook process before calling it a survivor (#2160)", async () => {
    const { waitForSurvivorsGone } = await load();
    const spawnNode = (code: string) =>
      spawn(process.execPath, ["-e", code], { stdio: "ignore", windowsHide: true });
    const slow = spawnNode("setTimeout(()=>{},700)");
    const stuck = spawnNode("setTimeout(()=>{},60000)");
    try {
      const slowPid = slow.pid as number;
      const stuckPid = stuck.pid as number;
      expect(await waitForSurvivorsGone([slowPid], { deadlineMs: 8000, pollMs: 50 })).toEqual([]);
      expect(await waitForSurvivorsGone([stuckPid], { deadlineMs: 300, pollMs: 50 })).toEqual([
        stuckPid,
      ]);
    } finally {
      slow.kill();
      stuck.kill();
    }
  });

  it("does not count processes older than a reused parent pid as descendants (#2160)", async () => {
    const { selectDescendants } = await load();
    const row = (pid: number, ppid: number, createdMs: number | null, match = false) => ({
      pid,
      ppid,
      createdMs,
      match,
    });
    const pids = (rows: ReturnType<typeof row>[]) => selectDescendants(rows, 100).map((r) => r.pid);
    const host = row(100, 1, 5000);
    const guard = row(200, 100, 6000, true);
    // 712 and 724 name a parent pid that exited long ago and was reused by the guard.
    const unrelated = [row(712, 200, 10), row(724, 712, 20)];
    expect(pids([host, guard, ...unrelated])).toEqual([200]);
    // The reused pid can also be the root itself.
    expect(pids([host, row(712, 100, 10), guard])).toEqual([200]);
    // Real children stay: later, created in the same millisecond, or with an unreadable creation time.
    const real = [
      row(300, 200, 7000),
      row(301, 200, 6000),
      row(302, 200, null),
      row(400, 302, 7500),
    ];
    expect(pids([host, guard, ...unrelated, ...real]).sort()).toEqual([200, 300, 301, 302, 400]);
    // A root that is missing from the table gives no time to compare, so its children stay.
    expect(pids([guard, row(300, 200, 7000)])).toEqual([200, 300]);
  });

  it("does not call an unrelated process that reused a hook pid a survivor (#2160)", async () => {
    const { dropReusedPids } = await load();
    const recorded = new Map([
      [200, 6000],
      [300, 7000],
      [301, null],
      [302, 7000],
      [303, 7000],
    ]);
    const rows = [
      { pid: 200, createdMs: 9000 }, // the pid now belongs to another process
      { pid: 300, createdMs: 7000 }, // the recorded process itself
      { pid: 301, createdMs: 9000 }, // no recorded time
      { pid: 302, createdMs: null }, // no current time
    ];
    // Only a proven change of identity removes a pid; 303 is missing from the table and stays.
    expect(dropReusedPids([200, 300, 301, 302, 303], recorded, rows)).toEqual([300, 301, 302, 303]);
  });

  it("reads the host stream for the tool request and its result", async () => {
    const { parseHostStream } = await load();
    const lines = [
      JSON.stringify({ message: { content: [{ type: "tool_use", id: "a", name: "Edit" }] } }),
      JSON.stringify({
        message: {
          content: [{ type: "tool_result", tool_use_id: "a", is_error: true, content: "m" }],
        },
      }),
    ];
    expect(parseHostStream(lines, "Edit")).toEqual({
      use: { id: "a" },
      result: { isError: true, text: "m" },
    });
    expect(parseHostStream(lines, "Agent")).toEqual({});
  });

  it("rejects a settings file without the registered guards", async () => {
    const { findRegisteredGuard, GUARDS } = await load();
    expect(() => findRegisteredGuard({ hooks: { PreToolUse: [] } }, GUARDS[0])).toThrow(
      "registered-guard-missing:work-guard",
    );
  });

  heavyIt("runs normal, in-budget and host-observed forced-timeout trials", "pack", async () => {
    const { root, host } = makeConsumer("block");
    try {
      const { runAt005b } = await load();
      const result = await runAt005b({ consumer: root, host, withinDelayS: 1, overMarginS: 1 });
      expect(result.trials.filter((t) => !t.pass)).toEqual([]);
      expect(result.forcedTimeoutForEveryGuard).toBe(true);
      expect(result.ok).toBe(true);
    } finally {
      removeTestTree(root);
    }
  });

  heavyIt("fails when the registration does not block on timeout", "pack", async () => {
    const { root, host } = makeConsumer("allow");
    try {
      const { runAt005b } = await load();
      const result = await runAt005b({ consumer: root, host, withinDelayS: 1, overMarginS: 1 });
      expect(result.ok).toBe(false);
      expect(result.trials.filter((t) => t.kind === "forced-timeout").every((t) => !t.pass)).toBe(
        true,
      );
    } finally {
      removeTestTree(root);
    }
  });
});
