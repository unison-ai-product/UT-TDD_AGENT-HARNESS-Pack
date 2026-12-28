import { win32 } from "node:path";

export type ReapDenyReason =
  | "protected_target"
  | "retained"
  | "current_cwd"
  | "lease_alive"
  | "lease_active"
  | "activity_unknown"
  | "active_recently";

export type ReapResult =
  | { readonly allow: true; readonly mergedClean: boolean }
  | { readonly allow: false; readonly reason: ReapDenyReason };

export interface ReapFacts {
  readonly targetPath: string;
  readonly primary: boolean;
  readonly registered: boolean;
  readonly canonicalRoot: string;
  readonly callerCwd: string;
  readonly now: string;
  readonly lease:
    | { readonly state: "absent" }
    | {
        readonly state: "valid";
        readonly pidAlive: boolean;
        readonly startTimeMatches?: boolean;
        readonly updatedAt: string;
      }
    | { readonly state: "invalid" | "unreadable" };
  readonly worktreeFiles: readonly {
    readonly path: string;
    readonly mtime: string | "unreadable";
  }[];
}

export interface ReapContext {
  readonly state: string;
  readonly now: string;
}

const QUIET_PERIOD_MS = 6 * 60 * 60 * 1000;

function deny(reason: ReapDenyReason): ReapResult {
  return { allow: false, reason };
}

function normalizedAbsolute(value: string): string | undefined {
  const pathWithWindowsSeparators = value.replaceAll("/", win32.sep);
  if (!/^[a-z]:\\$/i.test(win32.parse(pathWithWindowsSeparators).root)) return undefined;
  const normalized = win32.normalize(value);
  if (normalized !== value.replaceAll("/", win32.sep).replaceAll("\\", win32.sep)) return undefined;
  return normalized;
}

function isWithin(parent: string, child: string): boolean {
  const relativePath = win32.relative(parent, child);
  return (
    relativePath === "" ||
    (!win32.isAbsolute(relativePath) &&
      relativePath !== ".." &&
      !relativePath.startsWith(`..${win32.sep}`))
  );
}

function isDirectChild(root: string, target: string): boolean {
  const relativePath = win32.relative(root, target);
  return (
    relativePath !== "" &&
    !win32.isAbsolute(relativePath) &&
    !relativePath.includes(win32.sep) &&
    relativePath !== ".."
  );
}

function parseTime(value: string): number | undefined {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function isExcludedMtimePath(target: string, file: string): boolean {
  const relativePath = win32.relative(target, file);
  if (
    !relativePath ||
    win32.isAbsolute(relativePath) ||
    relativePath === ".." ||
    relativePath.startsWith(`..${win32.sep}`)
  ) {
    return false;
  }
  const firstSegment = relativePath.split(win32.sep, 1)[0]?.toLocaleLowerCase("en-US");
  return firstSegment === ".git" || firstSegment === "node_modules";
}

/** Pure S2-S4/S7 gate. It consumes already-observed facts and performs no I/O. */
export function evaluateReap(
  facts: ReapFacts,
  record: unknown | undefined,
  context: ReapContext,
): ReapResult {
  const { state } = context;
  if (facts.primary || !facts.registered) return deny("protected_target");

  const root = normalizedAbsolute(facts.canonicalRoot);
  const target = normalizedAbsolute(facts.targetPath);
  if (
    !root ||
    root.toLocaleLowerCase("en-US") !== "c:\\dev" ||
    !target ||
    !isDirectChild(root, target)
  ) {
    return deny("protected_target");
  }
  if (win32.basename(target).toLocaleLowerCase("en-US").startsWith("ut-review-")) {
    return deny("protected_target");
  }

  const cwd = normalizedAbsolute(facts.callerCwd);
  if (!cwd) return deny("activity_unknown");
  if (isWithin(target, cwd)) return deny("current_cwd");

  // A recorded hold or a non-eligible lifecycle state is never overridden by
  // a caller's stale/merged label. Only the classifier's `reaped` state proves
  // the hold's grace period elapsed.
  if (record !== undefined || !["stale", "merged", "reaped"].includes(state)) {
    return deny("retained");
  }

  const now = parseTime(context.now);
  const factsNow = parseTime(facts.now);
  if (now === undefined || factsNow === undefined || factsNow !== now)
    return deny("activity_unknown");

  if (facts.lease.state === "invalid" || facts.lease.state === "unreadable") {
    return deny("activity_unknown");
  }
  if (facts.lease.state === "valid") {
    if (typeof facts.lease.pidAlive !== "boolean") return deny("activity_unknown");
    if (facts.lease.pidAlive && facts.lease.startTimeMatches !== false) return deny("lease_alive");
    const leaseUpdatedAt = parseTime(facts.lease.updatedAt);
    if (leaseUpdatedAt === undefined) return deny("activity_unknown");
    if (now - leaseUpdatedAt <= QUIET_PERIOD_MS) return deny("lease_active");
  }

  for (const file of facts.worktreeFiles) {
    const filePath = normalizedAbsolute(file.path);
    if (!filePath || !isWithin(target, filePath)) return deny("activity_unknown");
    if (isExcludedMtimePath(target, filePath)) continue;
    if (file.mtime === "unreadable") return deny("activity_unknown");
    const mtime = parseTime(file.mtime);
    if (mtime === undefined) return deny("activity_unknown");
    if (now - mtime <= QUIET_PERIOD_MS) return deny("active_recently");
  }

  // L6 §6.2 merged_clean needs independent Git/index/content evidence that is
  // not part of this evaluator's input. Unknown is therefore never promoted.
  return { allow: true, mergedClean: false };
}

export * from "./auto-purge.ts";
export * from "./branch-reap.ts";
export * from "./plan-run.ts";
