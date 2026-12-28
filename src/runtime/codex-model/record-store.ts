/**
 * 最後の解決結果の保存 (Issue #2939)。
 * 契約: dev/docs/design/harness/L6-function-design/codex-model-series-resolution.md §4.4
 *
 * 置き場は git common dir の下で、全 worktree が共有する。系列ごとに別の file にして、
 * 並行した更新が他の系列の記録を消さないようにする。
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runHookReadOnlyGit } from "../../git/hook-read-only-git.ts";
import { type CodexModelSeries, parseCodexModelId } from "../../shared/codex-model-series.ts";
import { acquireDoctorLock } from "../../shared/singleton-lock.ts";
import type { CodexModelRecord } from "./resolution.ts";

export type CodexModelRoute = "gui" | "cli";

const GIT_TIMEOUT_MS = 5_000;

export interface CodexModelRecordStore {
  readonly read: (series: CodexModelSeries) => CodexModelRecord | undefined;
  readonly write: (series: CodexModelSeries, record: CodexModelRecord) => void;
}

/** `<git common dir>/ut-tdd-runtime/codex-models`。git repository でなければ undefined。 */
export function codexModelRecordRoot(repoRoot: string): string | undefined {
  try {
    const common = runHookReadOnlyGit(["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: GIT_TIMEOUT_MS,
      windowsHide: true,
    }).trim();
    return common ? join(common, "ut-tdd-runtime", "codex-models") : undefined;
  } catch {
    return undefined;
  }
}

const isTime = (value: unknown): value is string =>
  typeof value === "string" && !Number.isNaN(Date.parse(value));

/** 形が不正なら undefined (記録なしとして扱う)。 */
export function parseCodexModelRecord(
  text: string,
  series: CodexModelSeries,
): CodexModelRecord | undefined {
  let value: Record<string, unknown> | null;
  try {
    value = JSON.parse(text) as Record<string, unknown> | null;
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null) return undefined;
  const { model, retirementAt, fetchedAt, resolvedAt } = value;
  if (!isTime(fetchedAt) || !isTime(resolvedAt)) return undefined;
  if (retirementAt !== null && !isTime(retirementAt)) return undefined;
  if (model === null) return { model, retirementAt, fetchedAt, resolvedAt };
  if (typeof model !== "string" || parseCodexModelId(model)?.series !== series) return undefined;
  return { model, retirementAt, fetchedAt, resolvedAt };
}

const LOCK_ATTEMPTS = 100;
const LOCK_RETRY_MS = 10;
const sleep = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

/** root が undefined なら、読み取りは記録なし、書き込みは何もしない。 */
export function createCodexModelRecordStore(
  root: string | undefined,
  route: CodexModelRoute,
  deps: { readonly rename: (from: string, to: string) => void } = { rename: renameSync },
): CodexModelRecordStore {
  const pathOf = (series: CodexModelSeries) => join(root ?? "", route, `${series}.json`);
  const read = (series: CodexModelSeries): CodexModelRecord | undefined => {
    if (root === undefined) return undefined;
    try {
      return parseCodexModelRecord(readFileSync(pathOf(series), "utf8"), series);
    } catch {
      return undefined;
    }
  };
  const replaceIfNotOlder = (series: CodexModelSeries, record: CodexModelRecord): void => {
    const stored = read(series);
    if (stored && Date.parse(stored.fetchedAt) > Date.parse(record.fetchedAt)) return;
    const temporary = `${pathOf(series)}.${process.pid}-${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, `${JSON.stringify(record)}\n`, { encoding: "utf8", flag: "wx" });
      deps.rename(temporary, pathOf(series));
    } finally {
      rmSync(temporary, { force: true });
    }
  };
  // 比較と rename を系列ごとに排他する (L6 §4.4 の単調性)。既存の doctor の claim lock を使う。
  const write = (series: CodexModelSeries, record: CodexModelRecord): void => {
    if (root === undefined) return;
    mkdirSync(join(root, route), { recursive: true });
    for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt++) {
      const lock = acquireDoctorLock(`${pathOf(series)}.lock`);
      if (!lock.acquired) {
        sleep(LOCK_RETRY_MS + Math.random() * LOCK_RETRY_MS);
        continue;
      }
      // lock の I/O が壊れているときは書かない (古い記録で上書きするより、更新を見送る)。
      try {
        if (!("degraded" in lock)) replaceIfNotOlder(series, record);
      } finally {
        lock.release();
      }
      return;
    }
  };
  return { read, write };
}
