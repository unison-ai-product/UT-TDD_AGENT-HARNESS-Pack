import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { readRegularFileSync } from "../shared/fs.ts";

type Guard = "work-guard" | "agent-guard";
type FinishReceipt = (input: unknown, exitCode: number, guardMessage?: string) => void;

const E4_PHASES = new Set(["before", "cold", "warm1", "warm2"]);

function isDirectDirectoryPath(path: string): boolean {
  if (relative(path, realpathSync(path)) !== "") return false;
  for (let current = path; ; current = dirname(current)) {
    if (!lstatSync(current).isDirectory()) return false;
    if (current === dirname(current)) return true;
  }
}

function readReservation(evidenceDir: string, env: NodeJS.ProcessEnv) {
  const { UT_TDD_E4_RUN_ID: runId, UT_TDD_E4_OS: os, UT_TDD_E4_PHASE: phase } = env;
  if (
    !runId ||
    os !== process.platform ||
    !phase ||
    !E4_PHASES.has(phase) ||
    !isAbsolute(evidenceDir) ||
    resolve(evidenceDir) !== evidenceDir ||
    basename(evidenceDir) !== "hooks" ||
    evidenceDir.split(sep).some((part) => part.toLowerCase() === ".ut-tdd") ||
    !isDirectDirectoryPath(evidenceDir)
  ) {
    return undefined;
  }
  const manifestPath = join(dirname(evidenceDir), "e4-run.json");
  const manifestFile = readRegularFileSync(manifestPath, { rejectSymlink: true });
  if (manifestFile.kind !== "file") return undefined;
  const manifest = JSON.parse(manifestFile.bytes.toString("utf8"));
  const expected = { runId, os, phase, evidenceDir };
  if (!manifest || !Object.entries(expected).every(([key, value]) => manifest[key] === value)) {
    return undefined;
  }
  return expected;
}

export const E4_DENIAL_MESSAGE = {
  "work-guard": "BLOCK: uncommitted file",
  "agent-guard": "BLOCK: not an allowed generic type",
} as const;

function receiptMessage(guard: Guard, exitCode: number, message?: string): string {
  if (exitCode === 0) return "";
  if (guard === "work-guard" && message?.includes("uncommitted")) return E4_DENIAL_MESSAGE[guard];
  if (guard === "agent-guard" && message?.includes("is not an allowed generic type.")) {
    return E4_DENIAL_MESSAGE[guard];
  }
  return "BLOCK";
}

export function beginE4GuardReceipt(
  guard: Guard,
  env: NodeJS.ProcessEnv = process.env,
): FinishReceipt | undefined {
  const evidenceDir = env.UT_TDD_E4_HOOK_EVIDENCE_DIR;
  if (!evidenceDir) return undefined;
  const startedAt = Date.now();
  return (input, exitCode, guardMessage) => {
    const toolUseId = (input as { tool_use_id?: unknown } | null)?.tool_use_id;
    const endedAt = Date.now();
    if (typeof toolUseId !== "string" || !toolUseId || (exitCode !== 0 && exitCode !== 2)) return;
    try {
      const reservation = readReservation(evidenceDir, env);
      if (!reservation || endedAt < startedAt) return;
      writeFileSync(
        join(evidenceDir, `guard-${randomUUID()}.json`),
        JSON.stringify({
          runId: reservation.runId,
          os: reservation.os,
          phase: reservation.phase,
          guard,
          toolUseId,
          startedAt,
          endedAt,
          elapsedMs: endedAt - startedAt,
          decision: exitCode === 0 ? "allow" : "deny",
          exitCode,
          message: receiptMessage(guard, exitCode, guardMessage),
        }),
        { flag: "wx" },
      );
    } catch {
      // A missing observation must not change the guard's actual decision or output.
    }
  };
}
