import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { evaluateStaticGate } from "../gate/static.ts";
import {
  type HMoveDoctorInputRequest,
  isHMoveCommitCheckedOut,
  verifyHMoveContractInput,
} from "../restructure/hmove-contract-input.ts";
import { nodeDoctorDeps, runDoctor } from "./index.ts";
import type { DoctorResult } from "./result.ts";
import { acquireDoctorLock, doctorLockBlockedMessage } from "./singleton-lock.ts";

/**
 * 独立検査 4 の H_move 専用の入口 (layer-gate-transition「中間検査4の実経路と通常経路の分離」)。
 * 照合済みの入力は process を越えないので、H_move の隔離 checkout の中で実物から照合し直す。
 * 出力は `ut-tdd doctor --json --timing` と同じ形。公開 CLI には載せない。
 */
export function runHMoveDoctor(
  checkoutPath: string,
  request: HMoveDoctorInputRequest,
): DoctorResult {
  const repoRoot = realpathSync(checkoutPath);
  const verified = verifyHMoveContractInput({
    ...request,
    repoRoot,
    sourceBytes: readFileSync(resolve(repoRoot, request.contractPath)),
  });
  if (!verified.ok) throw new Error(`h_move_input_rejected: ${verified.code}`);
  if (!isHMoveCommitCheckedOut(repoRoot, request.hMoveCommit))
    throw new Error("h_move_input_rejected: h_move_commit_not_checked_out");
  const { hMoveCheck, hMoveContext } = verified;
  for (const gate of ["G8", "G9", "G10"]) {
    const result = evaluateStaticGate({ gate, repoRoot, hMoveCheck, hMoveContext });
    if (!result.passed)
      throw new Error(`h_move_gate_failed: ${gate}: ${result.messages.join("; ")}`);
  }
  return runDoctor(nodeDoctorDeps(repoRoot), {
    timing: true,
    hMove: { hMoveCheck, hMoveContext, delivered: new Set() },
  });
}

function main(): void {
  const lock = acquireDoctorLock(process.cwd());
  if (!lock.acquired) {
    process.stderr.write(`${doctorLockBlockedMessage(lock.holder)}\n`);
    process.exitCode = 2;
    return;
  }
  try {
    const result = runHMoveDoctor(process.cwd(), JSON.parse(process.argv[2] ?? ""));
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    process.exitCode = result.ok ? 0 : 1;
  } finally {
    lock.release();
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) main();
