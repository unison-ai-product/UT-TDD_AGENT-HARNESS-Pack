/**
 * 本体は src/shared に置く (runtime の記録の排他でも使うため、#2939)。
 * プロセスの開始時刻の観測 (#1460) は src/runtime を使うので、ここで差し込む
 * (src/shared から src/runtime を import すると module が循環する)。
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { observeProcessIdentity, observeWindowsIdentity } from "../runtime/process-identity.ts";
import {
  acquireDoctorLock as acquireSharedDoctorLock,
  type DoctorLockAcquisition,
  type DoctorLockDeps,
  defaultDoctorLockDeps as defaultSharedDoctorLockDeps,
} from "../shared/singleton-lock.ts";

export * from "../shared/singleton-lock.ts";

const WINDOWS_PROBE_TIMEOUT_MS = 10_000;

function observe(pid: number) {
  if (process.platform !== "win32") return observeProcessIdentity(pid);
  return observeWindowsIdentity(pid, process.env.SystemRoot, (executable, args, options) => {
    const result = spawnSync(executable, args, { ...options, timeout: WINDOWS_PROBE_TIMEOUT_MS });
    return { error: result.error ?? null, status: result.status, stdout: result.stdout };
  });
}

function processStartTime(pid: number): string | null {
  try {
    const seen = observe(pid);
    if (seen === null || seen === "query_failed" || !seen.startToken) return null;
    const token = seen.startToken;
    let ms: number;
    if (token.startsWith("linux:")) {
      // linux:<boot_id>:<starttime>。starttime は起動からの tick (USER_HZ = 100)。
      const boot = /^btime (\d+)$/m.exec(readFileSync("/proc/stat", "utf8"))?.[1];
      ms = (Number(boot) + Number(token.slice(token.lastIndexOf(":") + 1)) / 100) * 1000;
    } else {
      // win32:<ISO 8601> / ps:<lstart>
      ms = Date.parse(token.slice(token.indexOf(":") + 1));
    }
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  } catch {
    return null;
  }
}

export function defaultDoctorLockDeps(): DoctorLockDeps {
  return { ...defaultSharedDoctorLockDeps(), processStartTime };
}

export function acquireDoctorLock(
  repoRoot: string,
  pid: number = process.pid,
  deps: DoctorLockDeps = defaultDoctorLockDeps(),
): DoctorLockAcquisition {
  return acquireSharedDoctorLock(repoRoot, pid, deps);
}
