import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

export const parseRecord = (bytes: string): Record<string, unknown> | undefined => {
  try {
    const value: unknown = JSON.parse(bytes);
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
};

export const sha256 = (bytes: string): string =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

export const stableJson = (value: unknown): string => `${JSON.stringify(value)}\n`;

export const safeName = (value: string): string =>
  value.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120);
export const authorityPath = (root: string, workspaceId: string): string =>
  join(root, "authorities", `${workspaceId}.authority.json`);
export const capabilityPath = (root: string, sessionId: string): string =>
  join(root, "capabilities", `${safeName(sessionId)}.capability.json`);

export function atomicWrite(path: string, bytes: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, bytes, { encoding: "utf8", mode: 0o600 });
  renameSync(temporary, path);
}

export function removeIfPresent(path: string): void {
  if (existsSync(path)) unlinkSync(path);
}

/** 現在の epoch 以上の journal を、epoch の数値の昇順で返す。epoch が不明なら全件を返す。 */
export function activationJournalNames(
  journalRoot: string,
  currentEpoch: number | undefined,
): string[] {
  return readdirSync(journalRoot)
    .filter((entry) => entry.endsWith(".json"))
    .filter((entry) => {
      if (currentEpoch === undefined) return true;
      const match = /^(\d+)-/.exec(entry);
      const epoch = match ? Number(match[1]) : Number.NaN;
      return Number.isSafeInteger(epoch) && epoch >= currentEpoch;
    })
    .sort((left, right) => {
      const leftValue = BigInt(/^(\d+)-/.exec(left)?.[1] ?? "0");
      const rightValue = BigInt(/^(\d+)-/.exec(right)?.[1] ?? "0");
      return leftValue < rightValue ? -1 : leftValue > rightValue ? 1 : 0;
    });
}

/** 退避した前の session の marker と capability を元の場所へ戻す。 */
export function restoreSupersededSession(
  root: string,
  authorityEpoch: number,
  markerPath: string,
): void {
  const markerName = basename(markerPath);
  const session = basename(markerName, ".generation");
  renameSync(join(root, "superseded", `${authorityEpoch}-${markerName}`), markerPath);
  const savedProfile = join(root, "superseded", `${authorityEpoch}-${session}.capability.json`);
  if (existsSync(savedProfile)) renameSync(savedProfile, capabilityPath(root, session));
}
