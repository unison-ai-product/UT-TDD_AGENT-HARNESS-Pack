import { randomUUID } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  GATE_RUN_EVIDENCE_ROOT,
  GATE_RUN_EVIDENCE_SCHEMA_ID,
  GATE_RUN_EVIDENCE_SCHEMA_REVISION,
  GATE_RUN_TMP_PREFIX,
} from "./run-evidence-envelope.ts";

/** envelope 導入前の writer が必ず書いていた key (L6 record-schema-update-gate.md §13)。 */
export const GATE_RUN_LEGACY_REQUIRED_KEYS = ["gate_run_id", "gate_id", "checked_at"] as const;

/** consumer root から root までの各段が、リンクでない通常の directory か (lstat の失敗は呼び出し側で扱う)。 */
function rootIsPlainDirectoryChain(consumerRoot: string): boolean {
  let ancestor = consumerRoot;
  for (const segment of GATE_RUN_EVIDENCE_ROOT.split("/")) {
    ancestor = join(ancestor, segment);
    const stat = lstatSync(ancestor);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
  }
  return true;
}

/** 書く直前の再確認用。entry の path から consumer root を逆算し、root までの各段が通常の directory かを見る (lstat の失敗は false)。 */
function entryChainIsPlain(entryPath: string): boolean {
  const up = GATE_RUN_EVIDENCE_ROOT.split("/").map(() => "..");
  try {
    return rootIsPlainDirectoryChain(resolve(dirname(entryPath), ...up));
  } catch {
    return false;
  }
}

/** リンクでない通常の file か。lstat できなければ false。 */
function isPlainFile(path: string): boolean {
  try {
    const stat = lstatSync(path);
    return !stat.isSymbolicLink() && stat.isFile();
  } catch {
    return false;
  }
}

/** backfill の 1 件。`path` は解決済みの絶対 path、`before` は読んだ時の内容、`after` は envelope を加えた内容。 */
export interface GateRunEnvelopeBackfill {
  readonly path: string;
  readonly relativePath: string;
  readonly before: string;
  readonly after: string;
}

/**
 * envelope の無い過去の gate 実行の証跡に加える envelope を、disk を変えずに計画する (CANDIDATE-U-RSUPG-021)。
 * 対象は root 直下の `.json` で、`schema_id` と `schema_revision` の両方が無く、`schema_version === 1` で、
 * 必須 key の全部が string で、のものだけ。root・その祖先 (consumer root より下)・各 entry のリンクはたどらず、
 * root までの各段が通常の directory で entry が通常の file のものだけを選ぶ (列挙が拒否する配置は選ばない)。
 * 記録の内容では過去かどうかを識別しない。計画を書くかどうかは呼び出し側が FROM の状態と検査の結果で決める (L6 §13)。
 */
export function planGateRunEnvelopeBackfill(consumerRoot: string): GateRunEnvelopeBackfill[] {
  const dir = resolve(consumerRoot, GATE_RUN_EVIDENCE_ROOT);
  let names: string[];
  try {
    if (!rootIsPlainDirectoryChain(consumerRoot)) return [];
    names = readdirSync(dir).filter((n) => n.endsWith(".json"));
  } catch {
    return [];
  }
  const plan: GateRunEnvelopeBackfill[] = [];
  for (const name of names) {
    const path = join(dir, name);
    if (!isPlainFile(path)) continue;
    let before: string;
    let value: unknown;
    try {
      before = readFileSync(path, "utf8");
      value = JSON.parse(before);
    } catch {
      continue;
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
    const record = value as Record<string, unknown>;
    if (
      record.schema_id !== undefined ||
      record.schema_revision !== undefined ||
      record.schema_version !== 1 ||
      !GATE_RUN_LEGACY_REQUIRED_KEYS.every((key) => typeof record[key] === "string")
    )
      continue;
    const next = {
      schema_id: GATE_RUN_EVIDENCE_SCHEMA_ID,
      schema_revision: GATE_RUN_EVIDENCE_SCHEMA_REVISION,
      ...record,
    };
    plan.push({
      path,
      relativePath: `${GATE_RUN_EVIDENCE_ROOT}/${name}`,
      before,
      after: `${JSON.stringify(next, null, 2)}\n`,
    });
  }
  return plan;
}

/**
 * 計画を atomic に書く (一時ファイル + rename)。書く直前に、root までの各段が通常の directory のままで、entry が通常の file のままで内容が計画時と同じかを
 * 確かめ、違えば書かない (計画の後に変わった記録を上書きしない)。書き換えた file の相対 path を返す。
 */
export function applyGateRunEnvelopeBackfill(plan: readonly GateRunEnvelopeBackfill[]): string[] {
  const changed: string[] = [];
  for (const entry of plan) {
    if (
      !entryChainIsPlain(entry.path) ||
      !isPlainFile(entry.path) ||
      readFileSync(entry.path, "utf8") !== entry.before
    )
      continue;
    const temporary = join(dirname(entry.path), `${GATE_RUN_TMP_PREFIX}${randomUUID()}`);
    writeFileSync(temporary, entry.after, { encoding: "utf8", flag: "wx" });
    try {
      renameSync(temporary, entry.path);
    } catch (error) {
      rmSync(temporary, { force: true });
      throw error;
    }
    changed.push(entry.relativePath);
  }
  return changed;
}

/** 計画してすぐ書く (idempotent)。検査を伴わない直接の呼び出し用。 */
export function backfillGateRunEnvelopes(consumerRoot: string): string[] {
  return applyGateRunEnvelopeBackfill(planGateRunEnvelopeBackfill(consumerRoot));
}
