import type {
  ConsumerNodeRuntimeBundle,
  ConsumerNodeRuntimeIdentity,
  ConsumerNodeRuntimeInstallResult,
  ConsumerNodeRuntimePorts,
  ConsumerRuntimeDenyReason,
} from "./consumer-node-runtime-contracts.ts";
import { UnpublishedPointerError } from "./consumer-runtime-filesystem.ts";

type Phase = "admission" | "staging" | "activation" | "reconcile" | "release";
type OperationState = "committed" | "uncommitted" | "unknown" | "partial";

function failure(input: {
  status: "denied" | "failed" | "indeterminate";
  reason: ConsumerRuntimeDenyReason;
  phase: Phase;
  error?: unknown;
}): ConsumerNodeRuntimeInstallResult {
  return {
    ok: false,
    status: input.status,
    reason: input.reason,
    phase: input.phase,
    ...(input.error === undefined ? {} : { error: input.error }),
  };
}

function reasonFromError(error: unknown): ConsumerRuntimeDenyReason | undefined {
  const message = error instanceof Error ? error.message : String(error);
  const reasons: ConsumerRuntimeDenyReason[] = [
    "consumer_runtime_absent",
    "consumer_runtime_identity_mismatch",
    "consumer_runtime_digest_mismatch",
    "consumer_runtime_external_path",
    "consumer_runtime_resolution_denied",
    "consumer_runtime_permission",
    "consumer_runtime_lock_busy",
    "consumer_runtime_record_schema_incompatible",
    "consumer_runtime_indeterminate",
  ];
  return reasons.find((reason) => message.includes(reason));
}

function createReconciler(ports: ConsumerNodeRuntimePorts): () => Promise<OperationState> {
  let reconciled = false;
  return async () => {
    if (reconciled) return "unknown";
    reconciled = true;
    return await ports.reconcileDurableOperation();
  };
}

function fallbackFailure(phase: Phase, error: unknown): ConsumerNodeRuntimeInstallResult {
  return failure({
    status: "indeterminate",
    reason: "consumer_runtime_indeterminate",
    phase,
    error,
  });
}

async function releaseLock(
  locked: boolean,
  ports: ConsumerNodeRuntimePorts,
  primaryError: unknown,
): Promise<ConsumerNodeRuntimeInstallResult | undefined> {
  if (!locked) return undefined;
  try {
    await ports.releaseConsumerLock();
    return undefined;
  } catch (releaseError) {
    return failure({
      status: "indeterminate",
      reason: "consumer_runtime_indeterminate",
      phase: "release",
      error: primaryError ? { primary: primaryError, release: releaseError } : releaseError,
    });
  }
}

export async function runConsumerNodeRuntimeInstall(input: {
  readonly identity: ConsumerNodeRuntimeIdentity;
  readonly bundle: ConsumerNodeRuntimeBundle;
  readonly ports: ConsumerNodeRuntimePorts;
  readonly validIdentity: (identity: ConsumerNodeRuntimeIdentity) => boolean;
  readonly bundleReason: (bundle: ConsumerNodeRuntimeBundle) => ConsumerRuntimeDenyReason | null;
  readonly digestIdentity: (
    identity: ConsumerNodeRuntimeIdentity | ConsumerNodeRuntimeBundle["identity"],
  ) => string;
  readonly stagePath: (identity: ConsumerNodeRuntimeIdentity) => string;
}): Promise<ConsumerNodeRuntimeInstallResult> {
  const { identity, bundle, ports } = input;
  if (!input.validIdentity(identity))
    return failure({
      status: "denied",
      reason: "consumer_runtime_identity_mismatch",
      phase: "admission",
    });
  const bundleReason = input.bundleReason(bundle);
  if (bundleReason || input.digestIdentity(identity) !== input.digestIdentity(bundle.identity))
    return failure({
      status: "denied",
      reason: bundleReason ?? "consumer_runtime_identity_mismatch",
      phase: "admission",
    });
  const stage = input.stagePath(identity);
  let locked = false,
    staged = false,
    committed = false,
    renameStarted = false,
    untouched = true,
    phase: Phase = "admission";
  let primaryError: unknown;
  let result: ConsumerNodeRuntimeInstallResult | undefined;
  const reconcileOnce = createReconciler(ports);
  try {
    await ports.readConsumerIdentity();
    await ports.verifySealedAggregate();
    await ports.verifyNodeGeneration();
    await ports.acquireConsumerLock();
    locked = true;
    phase = "staging";
    await ports.snapshotPriorActivePointer();
    untouched = false;
    await ports.checkRecordSchema?.();
    await ports.createPrivateStaging(stage);
    staged = true;
    await ports.writeGenerationAndReceipt(stage, bundle);
    await ports.fsyncStaging(stage);
    await ports.sealActivationBundle(stage, bundle);
    await ports.publishRecordSchemaSnapshot?.(bundle);
    renameStarted = true;
    await ports.atomicRenameActivePointerCAS(bundle);
    committed = true;
    phase = "activation";
    await ports.verifyActiveBundle(bundle);
    const state = await reconcileOnce();
    result =
      state === "committed"
        ? { ok: true, status: "committed", bundle }
        : failure({
            status: "indeterminate",
            reason: "consumer_runtime_indeterminate",
            phase: "reconcile",
          });
  } catch (error) {
    const unpublished = error instanceof UnpublishedPointerError;
    primaryError = unpublished ? error.cause : error;
    if (committed || (renameStarted && !unpublished)) {
      phase = "reconcile";
      try {
        await reconcileOnce();
      } catch (reconcileError) {
        primaryError = { primary: error, reconcile: reconcileError };
      }
      result = failure({
        status: "indeterminate",
        reason: "consumer_runtime_indeterminate",
        phase: "reconcile",
        error: primaryError,
      });
    } else {
      if (staged) {
        try {
          if (ports.destroyPrivateStaging) await ports.destroyPrivateStaging(stage);
          else if (ports.quarantinePrivateStaging) await ports.quarantinePrivateStaging(stage);
        } catch (cleanupError) {
          result = failure({
            status: "indeterminate",
            reason: "consumer_runtime_indeterminate",
            phase: "staging",
            error: { primary: primaryError, cleanup: cleanupError },
          });
        }
      }
      const reason =
        reasonFromError(primaryError) ??
        (phase === "admission"
          ? "consumer_runtime_identity_mismatch"
          : "consumer_runtime_permission");
      result ??= failure({
        status:
          reason === "consumer_runtime_indeterminate"
            ? "indeterminate"
            : phase === "admission"
              ? "denied"
              : "failed",
        reason,
        phase,
        error: primaryError,
      });
    }
  } finally {
    result = (await releaseLock(locked, ports, primaryError)) ?? result;
  }
  result ??= fallbackFailure(phase, primaryError);
  return untouched && !result.ok ? { ...result, untouched } : result;
}
