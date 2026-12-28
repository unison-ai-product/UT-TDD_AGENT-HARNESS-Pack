import type { RecordSchemaConfig } from "../records/record-inventory.ts";
import type { ConsumerRuntimeRebuild } from "./consumer-runtime-recovery.ts";

export type ConsumerRuntimeDenyReason =
  | "consumer_runtime_absent"
  | "consumer_runtime_identity_mismatch"
  | "consumer_runtime_digest_mismatch"
  | "consumer_runtime_external_path"
  | "consumer_runtime_resolution_denied"
  | "consumer_runtime_permission"
  | "consumer_runtime_lock_busy"
  | "consumer_runtime_record_schema_incompatible"
  | "consumer_runtime_indeterminate";

export interface ConsumerNodeRuntimeIdentity {
  readonly product_id: string;
  readonly consumer_root: string;
  readonly runtime_root: string;
  readonly operation_id: string;
  readonly attempt: number;
  readonly generation_id: string;
  readonly subject_revision: string;
  readonly artifact_digest: string;
  readonly node_executable_identity: string;
  readonly package_lock_digest: string;
  readonly source_graph_digest: string;
  readonly compiled_esm_digest: string;
  readonly release_id: string;
  /** Absent on legacy sealed identities; source installs are not valid identities. */
  readonly release_tag?: string;
  readonly materializer_version: string;
  readonly artifact_set_digest: string;
  readonly control_manifest_digest: string;
  readonly sealed_policy: "compiled-esm-only";
}

export interface ConsumerNodeRuntimeBundle {
  readonly identity: ConsumerNodeRuntimeIdentity;
  readonly bundle_digest: string;
  readonly bundle_path: string;
  readonly files: Readonly<Record<string, string>>;
  readonly history_sequence: number;
  readonly prior_bundle_digest: string;
  readonly prior_history_tip_digest: string;
}

export interface ConsumerNodeRuntimeBundleInput {
  readonly identity: ConsumerNodeRuntimeIdentity;
  readonly compiled_esm: Uint8Array;
  readonly node_bootstrap_receipt: Uint8Array;
  readonly marker: Uint8Array;
  readonly consumer_receipt: Uint8Array;
  readonly history: Uint8Array;
  readonly operation_state: Uint8Array;
  readonly prior_bundle_digest?: string;
  readonly prior_history_tip_digest?: string;
  readonly history_sequence?: number;
}

export type ConsumerNodeRuntimeOperationKind = "install" | "update" | "rollback";

export interface ConsumerNodeRuntimePriorPointer {
  readonly bytes: Uint8Array;
  readonly mode: number;
  readonly digest: string;
}

export interface ConsumerNodeRuntimePayloads {
  readonly compiled_esm: Uint8Array;
  readonly node_bootstrap_receipt: Uint8Array;
  readonly marker: Uint8Array;
  readonly consumer_receipt: Uint8Array;
  readonly history: Uint8Array;
  readonly operation_state: Uint8Array;
}

export interface ConsumerNodeRuntimeFilesystemOptions {
  readonly payloads: ConsumerNodeRuntimePayloads;
  readonly fault?: (barrier: string) => void;
  readonly verifySealedAggregate?: () => void;
  readonly removeLock?: (path: string) => void;
  readonly recordSchema?: RecordSchemaConfig;
  readonly rebuild?: ConsumerRuntimeRebuild;
  readonly platform?: NodeJS.Platform;
}

export interface ConsumerNodeRuntimeReadinessInput {
  readonly status: "ready" | "blocked";
  readonly reason?: ConsumerRuntimeDenyReason;
  readonly identity?: ConsumerNodeRuntimeIdentity;
  readonly bundle?: ConsumerNodeRuntimeBundle;
}

export interface ConsumerNodeRuntimePorts {
  readConsumerIdentity: () => void | Promise<void>;
  verifySealedAggregate: () => void | Promise<void>;
  verifyNodeGeneration: () => void | Promise<void>;
  acquireConsumerLock: () => void | Promise<void>;
  snapshotPriorActivePointer: () => void | Promise<void>;
  checkRecordSchema?: () => void | Promise<void>;
  createPrivateStaging: (path: string) => void | Promise<void>;
  writeGenerationAndReceipt: (
    path: string,
    bundle: ConsumerNodeRuntimeBundle,
  ) => void | Promise<void>;
  fsyncStaging: (path: string) => void | Promise<void>;
  sealActivationBundle: (path: string, bundle: ConsumerNodeRuntimeBundle) => void | Promise<void>;
  publishRecordSchemaSnapshot?: (bundle: ConsumerNodeRuntimeBundle) => void | Promise<void>;
  atomicRenameActivePointerCAS: (bundle: ConsumerNodeRuntimeBundle) => void | Promise<void>;
  verifyActiveBundle: (bundle: ConsumerNodeRuntimeBundle) => void | Promise<void>;
  reconcileDurableOperation: () =>
    | "committed"
    | "uncommitted"
    | "unknown"
    | "partial"
    | Promise<"committed" | "uncommitted" | "unknown" | "partial">;
  releaseConsumerLock: () => void | Promise<void>;
  destroyPrivateStaging?: (path: string) => void | Promise<void>;
  quarantinePrivateStaging?: (path: string) => void | Promise<void>;
}

export type ConsumerNodeRuntimeInstallResult =
  | { readonly ok: true; readonly status: "committed"; readonly bundle: ConsumerNodeRuntimeBundle }
  | {
      readonly ok: false;
      readonly status: "denied" | "failed" | "indeterminate";
      readonly reason: ConsumerRuntimeDenyReason;
      readonly phase: "admission" | "staging" | "activation" | "reconcile" | "release";
      readonly error?: unknown;
      /** runtime へ何も書く前の失敗。写しへ戻すと、並んで完了した別の setup の file を消す。 */
      readonly untouched?: true;
    };
