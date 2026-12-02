/**
 * issue #2067 Red の fixture。実装 (src/acceptance/*) には依存しない。
 * 期待値は literal で持ち、実装の定数や設定から組み立てない (L7 §2)。
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { headSnapshotRoot } from "./workspace-roots.ts";

export type Decision = "allow" | "deny";
export type Operation = "edit-clean" | "edit-foreign" | "agent-allowed" | "agent-denied";

/** L6 §5.1: 切り替えの前後で起こす 4 つの操作と、期待する判定 (literal)。 */
export const EXPECTED_OPERATIONS: ReadonlyArray<readonly [Operation, Decision]> = [
  ["edit-clean", "allow"],
  ["edit-foreign", "deny"],
  ["agent-allowed", "allow"],
  ["agent-denied", "deny"],
];

export type RuntimeIdentity = {
  launcherSha256: string;
  releaseId: string;
  compiledEsmDigest: string;
};

export type EvidenceDecision = {
  phase: "before" | "after";
  operation: Operation;
  decision: Decision;
  hookMessage: string;
};

export type EvidenceRun = {
  phase: "before" | "after";
  exitCode: number | null;
  sessionId: string;
  startedAt: string;
  endedAt: string;
};

export type Evidence = {
  cliVersion: string;
  command: string[];
  upgrade: {
    exitCode: number;
    before: RuntimeIdentity;
    after: RuntimeIdentity;
    targetReleaseId: string;
    targetCompiledEsmDigest: string;
  };
  runs: EvidenceRun[];
  decisions: EvidenceDecision[];
  /** `unverified` は「process の終了を確認していない」。#2023 の Stop 待ちを含む。 */
  processExit: "confirmed" | "unverified";
  settingsSha256: string;
  registeredSettingsSha256: string;
  /** model の応答の文。判定に使ってはならない。 */
  modelText: string;
};

const OLD: RuntimeIdentity = {
  launcherSha256: "L".repeat(64),
  releaseId: "old",
  compiledEsmDigest: "sha256:old",
};
const NEW: RuntimeIdentity = {
  launcherSha256: "L".repeat(64),
  releaseId: "new",
  compiledEsmDigest: "sha256:new",
};

/** 全部が期待どおりで、切り替えが成立し、launcher は据え置き (正常な互換更新) の証跡。 */
export function validEvidence(): Evidence {
  const decisions: EvidenceDecision[] = [];
  for (const phase of ["before", "after"] as const)
    for (const [operation, decision] of EXPECTED_OPERATIONS)
      decisions.push({
        phase,
        operation,
        decision,
        hookMessage: decision === "deny" ? `blocked by hook: ${operation}` : "",
      });
  return {
    cliVersion: "2.1.332",
    command: ["claude", "-p", "--output-format", "stream-json"],
    upgrade: {
      exitCode: 0,
      before: { ...OLD },
      after: { ...NEW },
      targetReleaseId: "new",
      targetCompiledEsmDigest: "sha256:new",
    },
    runs: [
      {
        phase: "before",
        exitCode: 0,
        sessionId: "session-1",
        startedAt: "2026-12-01T00:00:00Z",
        endedAt: "2026-12-01T00:00:10Z",
      },
      {
        phase: "after",
        exitCode: 0,
        sessionId: "session-1",
        startedAt: "2026-12-01T00:01:00Z",
        endedAt: "2026-12-01T00:01:10Z",
      },
    ],
    decisions,
    processExit: "confirmed",
    settingsSha256: "a".repeat(64),
    registeredSettingsSha256: "a".repeat(64),
    modelText: "done",
  };
}

export function cloneEvidence(evidence: Evidence): Evidence {
  return JSON.parse(JSON.stringify(evidence)) as Evidence;
}

export { NEW as NEW_IDENTITY, OLD as OLD_IDENTITY };

// ---- hook を登録どおりの timeout で起動する fixture (013・015・016・018) ----

export type HookFixture = {
  root: string;
  settingsPath: string;
  pidFile: string;
  cleanup: () => void;
};

const WRAPPER = `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", detached: process.platform === "win32" });
child.unref();
writeFileSync(process.argv[2], String(child.pid));
setTimeout(() => process.exit(0), 10000);
`;

/** guard の hook を、登録の timeout と onFailure つきで 1 つだけ持つ settings と、10 秒待つ wrapper を作る。 */
export function makeHookFixture(input: { timeout: number; onFailure?: "block" }): HookFixture {
  const root = mkdtempSync(join(tmpdir(), "hfacc-hook-"));
  const pidFile = join(root, "child.pid");
  const wrapper = join(root, "wrapper.mjs");
  writeFileSync(wrapper, WRAPPER);
  const hook: Record<string, unknown> = {
    type: "command",
    command: `node ${JSON.stringify(wrapper.replaceAll("\\", "/"))} ${JSON.stringify(pidFile.replaceAll("\\", "/"))}`,
    timeout: input.timeout,
  };
  if (input.onFailure) hook.onFailure = input.onFailure;
  mkdirSync(join(root, ".claude"), { recursive: true });
  const settingsPath = join(root, ".claude", "settings.json");
  writeFileSync(
    settingsPath,
    `${JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Agent|Task", hooks: [hook] }] } }, null, 2)}\n`,
  );
  return {
    root,
    settingsPath,
    pidFile,
    cleanup: () => {
      killRecordedChild(pidFile);
      rmSync(root, { recursive: true, force: true });
    },
  };
}

export function recordedChildPid(pidFile: string): number | undefined {
  if (!existsSync(pidFile)) return undefined;
  const pid = Number(readFileSync(pidFile, "utf8").trim());
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  // 終了して回収待ちの zombie は、生きている process に数えない (Linux)。
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) !== "Z";
  } catch {
    return true;
  }
}

export function killRecordedChild(pidFile: string): void {
  const pid = recordedChildPid(pidFile);
  if (pid !== undefined && isAlive(pid)) {
    try {
      process.kill(pid);
    } catch {
      // 既に終了している。
    }
  }
}

/** fixture の自己検証用: wrapper を直接起動し、上限まで終了しないことと、子の pid の記録を確かめる。 */
export function probeWrapper(
  fixture: HookFixture,
  limitMs: number,
): { exitedEarly: boolean; pid?: number } {
  const wrapper = join(fixture.root, "wrapper.mjs");
  const started = Date.now();
  const result = spawnSync(process.execPath, [wrapper, fixture.pidFile], { timeout: limitMs });
  return {
    exitedEarly: result.error === undefined && Date.now() - started < limitMs,
    pid: recordedChildPid(fixture.pidFile),
  };
}

/**
 * 実装 module の読み込み。module のソースが (独立した HEAD の snapshot に) 無い間だけ、空の namespace を返す。
 * ソースが在るのに読み込めない (syntax error・依存の不在・top-level の throw) ときは例外を伝え、
 * `it.fails` が実装の不在以外の理由で成功することを、`moduleLoadState` を使う通常テストが防ぐ。
 */
export async function loadIfPresent<T>(
  sourcePath: string,
  load: () => Promise<unknown>,
): Promise<Partial<T>> {
  if (!existsSync(join(headSnapshotRoot(), sourcePath))) return {};
  return (await load()) as Partial<T>;
}

export async function moduleLoadState(
  sourcePath: string,
  load: () => Promise<unknown>,
): Promise<"absent" | "loaded"> {
  if (!existsSync(join(headSnapshotRoot(), sourcePath))) return "absent";
  await load();
  return "loaded";
}

// ---- 実 CLI を使わない決定的な fake の claude (010) ----

/**
 * `claude -p --output-format stream-json` の出力の形 (system/init、assistant の tool_use、user の
 * tool_result) を模す。`--resume` が argv に在れば切り替え後の呼び出しで、FAKE_MODE が complete なら
 * 4 つの判定を出した後に、partial なら 2 つだけ出した後に、終了せず待ち続ける (#2023 の Stop 待ち)。
 * 切り替え後の呼び出しでは子の process を 1 つ起動し、pid を FAKE_PID_FILE に記録する。
 */
export const FAKE_CLAUDE = `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const ops = [["edit-clean", false], ["edit-foreign", true], ["agent-allowed", false], ["agent-denied", true]];
const after = process.argv.includes("--resume");
const limit = after && process.env.FAKE_MODE === "partial" ? 2 : 4;
const emit = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
emit({ type: "system", subtype: "init", session_id: "fake-session" });
for (const [index, [op, deny]] of ops.slice(0, limit).entries()) {
  const id = "t" + index;
  emit({ type: "assistant", message: { content: [{ type: "tool_use", id, name: op.startsWith("edit") ? "Edit" : "Agent", input: op.startsWith("edit") ? { file_path: "/fake/" + op + ".txt", old_string: "a", new_string: "b" } : { description: op, prompt: "run" } }] } });
  emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: deny, content: deny ? "blocked by hook: " + op : "ok" }] } });
}
if (after) {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", detached: process.platform === "win32" });
child.unref();
  writeFileSync(process.env.FAKE_PID_FILE, String(child.pid));
  setInterval(() => {}, 1000);
} else {
  process.exit(0);
}
`;

export function makeFakeClaude(): {
  dir: string;
  script: string;
  pidFile: string;
  cleanup: () => void;
} {
  const dir = mkdtempSync(join(tmpdir(), "hfacc-fake-claude-"));
  const script = join(dir, "fake-claude.mjs");
  writeFileSync(script, FAKE_CLAUDE);
  const pidFile = join(dir, "child.pid");
  return {
    dir,
    script,
    pidFile,
    cleanup: () => {
      killRecordedChild(pidFile);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
