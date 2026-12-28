import { readSync, writeSync } from "node:fs";
import { activateClaudeWakeGeneration } from "../../src/runtime/claude-wake-generation-upgrade.ts";

// 登録を指定の位置で止め、止まったことを親へ知らせる。holdMs の後に続きを進める。
const [root, workspaceId, sessionId, holdStep, holdMs, source = "startup"] = process.argv.slice(2);
const report = (entry) => writeSync(1, `${JSON.stringify(entry)}\n`);
const result = activateClaudeWakeGeneration({
  root,
  sessionId,
  source,
  initiator: "session-start",
  workspaceId,
  generation: `${process.pid}:child`,
  runtimeSourceRevision: "a".repeat(40),
  leaseToken: "child-lease",
  beforeStep: (step) => {
    if (step !== holdStep) return;
    report({ kind: "held" });
    if (holdMs === "manual") {
      const release = Buffer.alloc(1);
      readSync(0, release, 0, 1, null);
    } else {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(holdMs));
    }
  },
});
report({ kind: "done", ok: result.ok });
