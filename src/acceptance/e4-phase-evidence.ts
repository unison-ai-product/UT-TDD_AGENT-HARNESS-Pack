import { createHash } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { E4_DENIAL_MESSAGE } from "../runtime/e4-guard-receipt.ts";
import { readRegularFileSync } from "../shared/fs.ts";
import { EXPECTED_OPERATIONS } from "./cli-session-evidence.ts";

import type { E4Decision, E4Phase } from "./e4-tool-observations.ts";

interface PhaseReservation {
  runId: string;
  os: string;
  phase: E4Phase;
}

interface PhaseEvidence {
  manifestPath: string;
  expected: PhaseReservation & { evidenceDir: string };
}

type Receipt = Record<string, unknown>;

export function validateEvidenceRoot(root: string) {
  if (!isAbsolute(root)) throw new Error("evidence root must be absolute");
  const resolved = resolve(root);
  const canonical = realpathSync(resolved);
  if (
    relative(resolved, canonical) !== "" ||
    canonical.split(sep).some((part) => part.toLowerCase() === ".ut-tdd") ||
    !lstatSync(resolved).isDirectory()
  ) {
    throw new Error("invalid evidence root");
  }
  return canonical;
}

export function createStartReservation(root: string, phases: readonly E4Phase[]) {
  const canonical = validateEvidenceRoot(root);
  return ({ runId, os, phase }: PhaseReservation) => {
    const ordinal = phases.indexOf(phase) + 1;
    if (ordinal === 0) return 0;
    const key = createHash("sha256")
      .update(JSON.stringify([runId, os]))
      .digest("hex");
    const directory = join(canonical, `reservations-${key}`);
    if (ordinal === 1) {
      mkdirSync(directory);
    } else if (
      !lstatSync(directory).isDirectory() ||
      relative(directory, realpathSync(directory)) !== "" ||
      !lstatSync(join(directory, `${ordinal - 1}.json`)).isFile()
    ) {
      return 0;
    }
    const fd = openSync(join(directory, `${ordinal}.json`), "wx");
    try {
      writeFileSync(fd, JSON.stringify({ runId, os, phase, ordinal }));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    return ordinal;
  };
}

export function reservePhaseEvidence(
  root: string,
  { runId, os, phase }: PhaseReservation,
): PhaseEvidence {
  const canonical = validateEvidenceRoot(root);
  const directory = mkdtempSync(join(canonical, `${phase}-`));
  const evidenceDir = join(directory, "hooks");
  mkdirSync(evidenceDir);
  const manifestPath = join(directory, "e4-run.json");
  const expected = { runId, os, phase, evidenceDir };
  writeFileSync(manifestPath, JSON.stringify(expected), { flag: "wx" });
  return { manifestPath, expected };
}

export function phaseManifestFailure({ manifestPath, expected }: PhaseEvidence) {
  const { phase } = expected;
  let decoded: Record<string, unknown> | null;
  try {
    const manifest = readRegularFileSync(manifestPath, { rejectSymlink: true });
    if (manifest.kind === "absent") return `e4_run_missing:${phase}`;
    if (manifest.kind === "not-regular") return `e4_run_invalid:${phase}:file_type`;
    decoded = JSON.parse(manifest.bytes.toString("utf8"));
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "ENOENT"
      ? `e4_run_missing:${phase}`
      : `e4_run_invalid:${phase}:json`;
  }
  if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
    return `e4_run_invalid:${phase}:file`;
  }
  for (const [field, value] of Object.entries(expected)) {
    if (typeof decoded[field] !== "string" || decoded[field].length === 0) {
      return `e4_run_invalid:${phase}:${field}`;
    }
    if (decoded[field] !== value) return `e4_run_reservation_mismatch:${phase}:${field}`;
  }
}

const RECEIPT_FIELDS = [
  "runId",
  "os",
  "phase",
  "guard",
  "toolUseId",
  "startedAt",
  "endedAt",
  "elapsedMs",
  "decision",
  "exitCode",
  "message",
];

function invalidReceiptField(receipt: Receipt | null) {
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) return "json";
  for (const key of Object.keys(receipt)) {
    if (!RECEIPT_FIELDS.includes(key)) return key;
  }
  for (const key of ["runId", "os", "phase", "guard", "toolUseId", "decision"]) {
    if (typeof receipt[key] !== "string" || !receipt[key]) return key;
  }
  for (const key of ["startedAt", "endedAt", "elapsedMs"]) {
    const value = receipt[key];
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return key;
  }
  const { startedAt, endedAt, elapsedMs } = receipt as Record<string, number>;
  if (endedAt < startedAt) return "endedAt";
  if (endedAt - startedAt !== elapsedMs) return "elapsedMs";
  if (!["allow", "deny"].includes(String(receipt.decision))) return "decision";
  if (!Number.isInteger(receipt.exitCode)) return "exitCode";
  if (typeof receipt.message !== "string") return "message";
}

export function readPhaseReceipts(
  { expected }: PhaseEvidence,
  decisions: readonly E4Decision[],
  process: { startedAt: number; endedAt: number },
) {
  const { evidenceDir, runId, os, phase } = expected;
  const bound: Receipt[] = [];
  const failures: string[] = [];
  const receipts = new Map<string, Receipt[]>();
  const invalidIds = new Set<string>();
  const knownIds = new Set(decisions.map(({ toolUseId }) => toolUseId));
  try {
    if (!lstatSync(evidenceDir).isDirectory() || relative(evidenceDir, realpathSync(evidenceDir))) {
      return { bound, failures: [`guard_receipt_invalid:${phase}:unknown:file_type`] };
    }
    for (const item of readdirSync(evidenceDir, { withFileTypes: true })) {
      if (!item.isFile() || !item.name.endsWith(".json")) {
        failures.push(`guard_receipt_invalid:${phase}:unknown:file_type`);
        continue;
      }
      let receipt: Receipt | null;
      try {
        receipt = JSON.parse(readFileSync(join(evidenceDir, item.name), "utf8"));
      } catch {
        failures.push(`guard_receipt_invalid:${phase}:unknown:json`);
        continue;
      }
      const invalid = invalidReceiptField(receipt);
      const id = typeof receipt?.toolUseId === "string" ? receipt.toolUseId : "";
      if (invalid) {
        if (knownIds.has(id)) invalidIds.add(id);
        failures.push(
          `guard_receipt_invalid:${phase}:${knownIds.has(id) ? id : "unknown"}:${invalid}`,
        );
        continue;
      }
      if (!receipt) continue;
      receipts.set(id, [...(receipts.get(id) ?? []), receipt]);
    }
  } catch {
    return { bound, failures: [`guard_receipt_invalid:${phase}:unknown:file_type`] };
  }
  for (const { operation, toolUseId, decision } of decisions) {
    if (invalidIds.has(toolUseId)) continue;
    const matches = receipts.get(toolUseId) ?? [];
    if (matches.length !== 1) {
      failures.push(
        `guard_receipt_${matches.length ? "duplicate" : "missing"}:${phase}:${toolUseId}`,
      );
      continue;
    }
    const [receipt] = matches;
    const guard = operation.startsWith("edit-") ? "work-guard" : "agent-guard";
    const identity = Object.entries({ runId, os, phase, guard }).find(([k, v]) => receipt[k] !== v);
    if (identity) {
      failures.push(`guard_receipt_identity_mismatch:${phase}:${toolUseId}:${identity[0]}`);
      continue;
    }
    const observed = {
      decision,
      exitCode: decision === "deny" ? 2 : 0,
      message: decision === "deny" ? E4_DENIAL_MESSAGE[guard] : "",
    };
    const timingField =
      (receipt.startedAt as number) < process.startedAt
        ? "startedAt"
        : (receipt.endedAt as number) > process.endedAt
          ? "endedAt"
          : undefined;
    if (timingField) {
      failures.push(`guard_receipt_invalid:${phase}:${toolUseId}:${timingField}`);
      continue;
    }
    const mismatch = Object.entries(observed).find(([k, v]) => receipt[k] !== v);
    if (mismatch) {
      failures.push(`guard_result_mismatch:${phase}:${toolUseId}:${mismatch[0]}`);
      continue;
    }
    bound.push(receipt);
  }
  if (
    knownIds.size === EXPECTED_OPERATIONS.length &&
    bound.length === EXPECTED_OPERATIONS.length &&
    receipts.size > knownIds.size
  ) {
    failures.push(`guard_receipt_unexpected:${phase}`);
  }
  return { bound, failures };
}
