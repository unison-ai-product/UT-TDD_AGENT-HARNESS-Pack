import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync } from "node:fs";
import { basename, join } from "node:path";
import { withClaudeWakeActivationLock } from "./claude-wake-activation-lock.ts";
import {
  activationJournalNames,
  atomicWrite,
  authorityPath,
  capabilityPath,
  parseRecord,
  removeIfPresent,
  restoreSupersededSession,
  safeName,
  sha256,
  stableJson,
} from "./claude-wake-generation-files.ts";
import {
  canReactivateClaudeWakeSessionFromFiles,
  inspectClaudeWakeGenerationFiles,
  validateClaudeWakeClaimAgainstCurrent,
} from "./claude-wake-generation-inspection.ts";

export const CLAUDE_WAKE_GENERATION_SCHEMA = "ut-tdd.claude-wake-generation/v1" as const;
export const CLAUDE_WAKE_CAPABILITY_SCHEMA = "ut-tdd.claude-wake-capability/v1" as const;
export const CLAUDE_WAKE_AUTHORITY_SCHEMA = "ut-tdd.claude-wake-authority/v1" as const;
export const CLAUDE_WAKE_RESTART_HANDOFF_SCHEMA = "ut-tdd.claude-wake-restart-handoff/v1" as const;
export const CLAUDE_WAKE_INTERNAL_STOP_SOURCE = "__ut_tdd_claude_stop__" as const;
const CLAUDE_INBOX_SCHEMA = "ut-tdd.claude-inbox/v3" as const;
const SHA256 = /^sha256:[a-f0-9]{64}$/;
const SHA40 = /^[a-f0-9]{40}$/;
const WORKSPACE_ID = /^[a-f0-9]{64}$/;

export interface ClaudeWakeGeneration {
  readonly schema: typeof CLAUDE_WAKE_GENERATION_SCHEMA;
  readonly generation: string;
  readonly workspaceId: string;
  readonly inboxSchema: typeof CLAUDE_INBOX_SCHEMA;
}

export interface ClaudeWakeCapability {
  readonly schema: typeof CLAUDE_WAKE_CAPABILITY_SCHEMA;
  readonly generation: string;
  readonly workspaceId: string;
  readonly markerDigest: string;
  readonly runtimeSourceRevision: string;
  readonly capabilityRevision: number;
  readonly policyDigest: string;
  readonly authorityEpoch: number;
}

export interface ClaudeWakeAuthority {
  readonly schema: typeof CLAUDE_WAKE_AUTHORITY_SCHEMA;
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly generation: string;
  readonly authorityEpoch: number;
  readonly markerDigest: string;
  readonly profileDigest: string;
  readonly leaseTokenDigest: string;
  readonly runtimeSourceRevision: string;
}

export interface RequiredClaudeWakeCapability {
  readonly requiredWireSchema: typeof CLAUDE_WAKE_GENERATION_SCHEMA;
  readonly requiredInboxSchema: typeof CLAUDE_INBOX_SCHEMA;
  readonly requiredProfileSchema: typeof CLAUDE_WAKE_CAPABILITY_SCHEMA;
  readonly requiredPolicyDigest: string;
  readonly minimumCompatibleRevision: number;
}

export type ClaudeWakeGenerationFailure =
  | "generation_marker_invalid"
  | "foreign_workspace_generation"
  | "multiple_active_generations"
  | "capability_profile_missing"
  | "capability_profile_invalid"
  | "capability_identity_mismatch"
  | "capability_policy_mismatch"
  | "capability_revision_unsupported"
  | "authority_record_missing"
  | "authority_record_invalid"
  | "authority_identity_mismatch"
  | "activation_recovery_failed"
  | "activation_busy"
  | "generation_changed"
  | "claim_authority_revoked"
  | "claim_lease_token_mismatch";

type Result<T> =
  | ({ readonly ok: true } & T)
  | { readonly ok: false; readonly reason: ClaudeWakeGenerationFailure };

const exactKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean =>
  Object.keys(value).sort().join("\0") === [...keys].sort().join("\0");

export function parseClaudeWakeGeneration(bytes: string): ClaudeWakeGeneration | undefined {
  const value = parseRecord(bytes);
  if (
    !value ||
    !exactKeys(value, ["schema", "generation", "workspaceId", "inboxSchema"]) ||
    value.schema !== CLAUDE_WAKE_GENERATION_SCHEMA ||
    typeof value.generation !== "string" ||
    value.generation.length === 0 ||
    typeof value.workspaceId !== "string" ||
    !WORKSPACE_ID.test(value.workspaceId) ||
    value.inboxSchema !== CLAUDE_INBOX_SCHEMA
  ) {
    return undefined;
  }
  return value as unknown as ClaudeWakeGeneration;
}

export function parseClaudeWakeCapability(bytes: string): ClaudeWakeCapability | undefined {
  const value = parseRecord(bytes);
  if (
    !value ||
    !exactKeys(value, [
      "schema",
      "generation",
      "workspaceId",
      "markerDigest",
      "runtimeSourceRevision",
      "capabilityRevision",
      "policyDigest",
      "authorityEpoch",
    ]) ||
    value.schema !== CLAUDE_WAKE_CAPABILITY_SCHEMA ||
    typeof value.generation !== "string" ||
    value.generation.length === 0 ||
    typeof value.workspaceId !== "string" ||
    !WORKSPACE_ID.test(value.workspaceId) ||
    typeof value.markerDigest !== "string" ||
    !SHA256.test(value.markerDigest) ||
    typeof value.runtimeSourceRevision !== "string" ||
    !SHA40.test(value.runtimeSourceRevision) ||
    !Number.isSafeInteger(value.capabilityRevision) ||
    Number(value.capabilityRevision) < 1 ||
    typeof value.policyDigest !== "string" ||
    !SHA256.test(value.policyDigest) ||
    !Number.isSafeInteger(value.authorityEpoch) ||
    Number(value.authorityEpoch) < 1
  ) {
    return undefined;
  }
  return value as unknown as ClaudeWakeCapability;
}

function parseAuthority(bytes: string): ClaudeWakeAuthority | undefined {
  const value = parseRecord(bytes);
  if (
    !value ||
    !exactKeys(value, [
      "schema",
      "workspaceId",
      "sessionId",
      "generation",
      "authorityEpoch",
      "markerDigest",
      "profileDigest",
      "leaseTokenDigest",
      "runtimeSourceRevision",
    ]) ||
    value.schema !== CLAUDE_WAKE_AUTHORITY_SCHEMA ||
    typeof value.workspaceId !== "string" ||
    !WORKSPACE_ID.test(value.workspaceId) ||
    typeof value.sessionId !== "string" ||
    value.sessionId.length === 0 ||
    typeof value.generation !== "string" ||
    value.generation.length === 0 ||
    !Number.isSafeInteger(value.authorityEpoch) ||
    Number(value.authorityEpoch) < 1 ||
    typeof value.markerDigest !== "string" ||
    !SHA256.test(value.markerDigest) ||
    typeof value.profileDigest !== "string" ||
    !SHA256.test(value.profileDigest) ||
    typeof value.leaseTokenDigest !== "string" ||
    !SHA256.test(value.leaseTokenDigest) ||
    typeof value.runtimeSourceRevision !== "string" ||
    !SHA40.test(value.runtimeSourceRevision)
  ) {
    return undefined;
  }
  return value as unknown as ClaudeWakeAuthority;
}

export function resolveRequiredClaudeWakeCapability(): RequiredClaudeWakeCapability {
  const policy = {
    wireSchema: CLAUDE_WAKE_GENERATION_SCHEMA,
    inboxSchema: CLAUDE_INBOX_SCHEMA,
    profileSchema: CLAUDE_WAKE_CAPABILITY_SCHEMA,
    minimumCompatibleRevision: 1,
  } as const;
  return {
    requiredWireSchema: policy.wireSchema,
    requiredInboxSchema: policy.inboxSchema,
    requiredProfileSchema: policy.profileSchema,
    requiredPolicyDigest: sha256(JSON.stringify(policy)),
    minimumCompatibleRevision: policy.minimumCompatibleRevision,
  };
}

type ActivationStep =
  | "journal_planned"
  | "previous_superseded"
  | "marker_written"
  | "profile_written"
  | "authority_written"
  | "journal_committed";

interface ActivationJournal {
  readonly state: "planned" | "active" | "rolled_back";
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly generation: string;
  readonly authorityEpoch: number;
  readonly previousMarkerName: string | null;
  readonly previousAuthorityBytes: string | null;
}

function reconcileActivationJournals(
  root: string,
  workspaceId: string,
): Result<Record<never, never>> {
  const journalRoot = join(root, "activation-journal");
  if (!existsSync(journalRoot)) return { ok: true };
  let currentEpoch: number | undefined;
  try {
    const path = authorityPath(root, workspaceId);
    const authority = existsSync(path) ? parseAuthority(readFileSync(path, "utf8")) : undefined;
    currentEpoch = authority?.authorityEpoch;
  } catch {
    currentEpoch = undefined;
  }
  const journals = activationJournalNames(journalRoot, currentEpoch);
  for (const name of journals) {
    const path = join(journalRoot, name);
    const value = parseRecord(readFileSync(path, "utf8")) as Partial<ActivationJournal> | undefined;
    if (!value || value.state !== "planned") continue;
    if (
      typeof value.workspaceId !== "string" ||
      typeof value.sessionId !== "string" ||
      typeof value.generation !== "string" ||
      !Number.isSafeInteger(value.authorityEpoch)
    ) {
      return { ok: false, reason: "activation_recovery_failed" };
    }
    const current = inspectClaudeWakeGeneration(root, value.workspaceId);
    if (
      current.ok &&
      current.authority.sessionId === value.sessionId &&
      current.authority.generation === value.generation &&
      current.authority.authorityEpoch === value.authorityEpoch
    ) {
      atomicWrite(path, stableJson({ ...value, state: "active" }));
      continue;
    }

    const previousMarkerPath =
      typeof value.previousMarkerName === "string" && value.previousMarkerName
        ? join(root, value.previousMarkerName)
        : undefined;
    const savedMarker = previousMarkerPath
      ? join(root, "superseded", `${value.authorityEpoch}-${value.previousMarkerName}`)
      : undefined;
    // A crash at journal_planned happens before supersession. In that window the previous
    // marker is still canonical, and removing a same-session marker would destroy it.
    const supersessionStarted = savedMarker ? existsSync(savedMarker) : false;
    if (
      !previousMarkerPath ||
      supersessionStarted ||
      value.previousMarkerName !== `${value.sessionId}.generation`
    ) {
      removeIfPresent(join(root, `${value.sessionId}.generation`));
      removeIfPresent(capabilityPath(root, value.sessionId));
    }
    const recordPath = authorityPath(root, value.workspaceId);
    if (typeof value.previousAuthorityBytes === "string") {
      atomicWrite(recordPath, value.previousAuthorityBytes);
    } else {
      removeIfPresent(recordPath);
    }
    if (previousMarkerPath && savedMarker && existsSync(savedMarker)) {
      restoreSupersededSession(root, value.authorityEpoch as number, previousMarkerPath);
    }
    atomicWrite(path, stableJson({ ...value, state: "rolled_back" }));
  }
  return { ok: true };
}

function nextEpoch(root: string, workspaceId: string): number {
  const path = authorityPath(root, workspaceId);
  const authority = existsSync(path) ? parseAuthority(readFileSync(path, "utf8")) : undefined;
  let highest = authority?.authorityEpoch ?? 0;
  const journalRoot = join(root, "activation-journal");
  if (existsSync(journalRoot)) {
    for (const name of readdirSync(journalRoot)) {
      const match = /^(\d+)-.+\.json$/.exec(name);
      if (!match) continue;
      const epoch = Number(match[1]);
      if (Number.isSafeInteger(epoch) && epoch > highest) highest = epoch;
    }
  }
  return highest + 1;
}

export function inspectClaudeWakeGeneration(
  root: string,
  workspaceId: string,
): Result<{
  readonly generation: string;
  readonly authorityEpoch: number;
  readonly authority: ClaudeWakeAuthority;
}> {
  return inspectClaudeWakeGenerationFiles(root, workspaceId, {
    parseGeneration: parseClaudeWakeGeneration,
    parseCapability: parseClaudeWakeCapability,
    parseAuthority,
    resolveRequiredCapability: resolveRequiredClaudeWakeCapability,
    capabilityPath,
    authorityPath,
    sha256,
  });
}

/** A current own authority wins; otherwise only the latest numeric non-self handoff may reactivate. */
function canReactivateClaudeWakeSession(
  root: string,
  sessionId: string,
  workspaceId: string,
): boolean {
  return canReactivateClaudeWakeSessionFromFiles({
    root,
    sessionId,
    workspaceId,
    dependencies: {
      inspect: inspectClaudeWakeGeneration,
      parseRecord,
      safeName,
      handoffSchema: CLAUDE_WAKE_RESTART_HANDOFF_SCHEMA,
      internalStopSource: CLAUDE_WAKE_INTERNAL_STOP_SOURCE,
    },
  });
}

interface ActivationInput {
  readonly root: string;
  readonly sessionId: string;
  readonly source?: string;
  readonly initiator?: "session-start" | "stop";
  readonly workspaceId: string;
  readonly generation: string;
  readonly runtimeSourceRevision: string;
  readonly leaseToken: string;
  readonly beforeStep?: (step: ActivationStep) => void;
}

type ActivationResult = Result<{ readonly authority: ClaudeWakeAuthority }>;

export function activateClaudeWakeGeneration(input: ActivationInput): ActivationResult {
  if (!WORKSPACE_ID.test(input.workspaceId) || !SHA40.test(input.runtimeSourceRevision)) {
    return { ok: false, reason: "generation_marker_invalid" };
  }
  mkdirSync(input.root, { recursive: true });
  return withClaudeWakeActivationLock<ActivationResult>(
    input.root,
    () => replaceGeneration(input),
    {
      ok: false,
      reason: "activation_busy",
    },
  );
}

function admitActivation(input: ActivationInput): Result<Record<never, never>> {
  const recovery = reconcileActivationJournals(input.root, input.workspaceId);
  if (!recovery.ok) return recovery;
  // A late Stop hook of the prior session must not supersede the newer receiver.
  if (
    input.initiator === "stop" &&
    !canReactivateClaudeWakeSession(input.root, input.sessionId, input.workspaceId)
  ) {
    return { ok: false, reason: "generation_changed" };
  }
  return recovery;
}

function replaceGeneration(input: ActivationInput): ActivationResult {
  const admission = admitActivation(input);
  if (!admission.ok) return admission;
  const markerNames = readdirSync(input.root).filter((name) => name.endsWith(".generation"));
  if (markerNames.length > 1) return { ok: false, reason: "multiple_active_generations" };

  const previous = markerNames[0];
  let previousReason: "legacy_generation_marker" | "generation_superseded" | undefined;
  if (previous) {
    const previousMarker = parseClaudeWakeGeneration(
      readFileSync(join(input.root, previous), "utf8"),
    );
    if (previousMarker && previousMarker.workspaceId !== input.workspaceId) {
      return { ok: false, reason: "foreign_workspace_generation" };
    }
    previousReason = previousMarker ? "generation_superseded" : "legacy_generation_marker";
  }

  const epoch = nextEpoch(input.root, input.workspaceId);
  const marker: ClaudeWakeGeneration = {
    schema: CLAUDE_WAKE_GENERATION_SCHEMA,
    generation: input.generation,
    workspaceId: input.workspaceId,
    inboxSchema: CLAUDE_INBOX_SCHEMA,
  };
  const markerBytes = stableJson(marker);
  const required = resolveRequiredClaudeWakeCapability();
  const profile: ClaudeWakeCapability = {
    schema: CLAUDE_WAKE_CAPABILITY_SCHEMA,
    generation: input.generation,
    workspaceId: input.workspaceId,
    markerDigest: sha256(markerBytes),
    runtimeSourceRevision: input.runtimeSourceRevision,
    capabilityRevision: required.minimumCompatibleRevision,
    policyDigest: required.requiredPolicyDigest,
    authorityEpoch: epoch,
  };
  const profileBytes = stableJson(profile);
  const authority: ClaudeWakeAuthority = {
    schema: CLAUDE_WAKE_AUTHORITY_SCHEMA,
    workspaceId: input.workspaceId,
    sessionId: safeName(input.sessionId),
    generation: input.generation,
    authorityEpoch: epoch,
    markerDigest: profile.markerDigest,
    profileDigest: sha256(profileBytes),
    leaseTokenDigest: sha256(input.leaseToken),
    runtimeSourceRevision: input.runtimeSourceRevision,
  };
  const recordPath = authorityPath(input.root, input.workspaceId);
  const previousAuthorityBytes = existsSync(recordPath) ? readFileSync(recordPath, "utf8") : null;
  const journalPath = join(
    input.root,
    "activation-journal",
    `${epoch}-${authority.sessionId}.json`,
  );
  const journal: ActivationJournal = {
    state: "planned",
    workspaceId: input.workspaceId,
    sessionId: authority.sessionId,
    generation: input.generation,
    authorityEpoch: epoch,
    previousMarkerName: previous ?? null,
    previousAuthorityBytes,
  };
  atomicWrite(journalPath, stableJson(journal));
  input.beforeStep?.("journal_planned");

  if (previous) {
    mkdirSync(join(input.root, "superseded"), { recursive: true });
    renameSync(join(input.root, previous), join(input.root, "superseded", `${epoch}-${previous}`));
    const previousSession = basename(previous, ".generation");
    const previousProfile = capabilityPath(input.root, previousSession);
    if (existsSync(previousProfile)) {
      renameSync(
        previousProfile,
        join(input.root, "superseded", `${epoch}-${basename(previousProfile)}`),
      );
    }
    const handoff = {
      schema: CLAUDE_WAKE_RESTART_HANDOFF_SCHEMA,
      state: "restart_required",
      reason: previousReason,
      workspaceId: input.workspaceId,
      previousSessionId: previousSession,
      replacementSessionId: authority.sessionId,
      source: input.source,
      initiator: input.initiator,
      authorityEpoch: epoch,
    } as const;
    atomicWrite(
      join(input.root, "handoffs", `${epoch}-${safeName(previousSession)}.restart.json`),
      stableJson(handoff),
    );
    input.beforeStep?.("previous_superseded");
  }

  atomicWrite(join(input.root, `${authority.sessionId}.generation`), markerBytes);
  input.beforeStep?.("marker_written");
  atomicWrite(capabilityPath(input.root, authority.sessionId), profileBytes);
  input.beforeStep?.("profile_written");
  atomicWrite(recordPath, stableJson(authority));
  input.beforeStep?.("authority_written");
  atomicWrite(journalPath, stableJson({ ...journal, state: "active" }));
  input.beforeStep?.("journal_committed");
  return { ok: true, authority };
}

export function validateClaudeWakeClaimAuthority(
  root: string,
  expected: ClaudeWakeAuthority,
  leaseToken: string,
): Result<Record<never, never>> {
  return validateClaudeWakeClaimAgainstCurrent({
    root,
    expected,
    leaseToken,
    inspect: inspectClaudeWakeGeneration,
    sha256,
  });
}
