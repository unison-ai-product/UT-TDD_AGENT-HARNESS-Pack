import type { RecordSchemaConfig } from "../records/record-inventory.ts";
import type { ConsumerLocalRuntimeAdmission } from "./consumer-local-runtime-admission.ts";
import type {
  ConsumerNodeRuntimeBundle,
  ConsumerNodeRuntimeIdentity,
  ConsumerNodeRuntimeInstallResult,
  ConsumerNodeRuntimeOperationKind,
  ConsumerNodeRuntimePriorPointer,
} from "./consumer-node-runtime.ts";
import type { ConsumerRuntimeRebuild } from "./consumer-runtime-recovery.ts";
import type { ConsumerRuntimePin } from "./consumer-worktree-runtime.ts";
import type { SetupDeps } from "./index.ts";
import type { ProjectIdentityBootstrapResult } from "./project-identity-bootstrap.ts";

export interface SetupConsumerRuntimeInput {
  readonly identity: ConsumerNodeRuntimeIdentity;
  readonly admission: ConsumerLocalRuntimeAdmission;
  readonly compiled_esm: Uint8Array;
  readonly node_bootstrap_receipt: Uint8Array;
  readonly prior_bundle?: ConsumerNodeRuntimeBundle;
  readonly prior_bundle_digest?: string;
  readonly prior_history_tip_digest?: string;
  readonly history_sequence?: number;
  readonly prior_history?: Uint8Array;
  readonly prior_identity?: ConsumerNodeRuntimeIdentity;
  readonly prior_pointer?: ConsumerNodeRuntimePriorPointer | null;
  readonly operation_kind?: ConsumerNodeRuntimeOperationKind;
  readonly prior_attestation?: Uint8Array;
  readonly rebuild?: ConsumerRuntimeRebuild;
  readonly fault?: (barrier: string) => void;
  readonly verifySealedAggregate?: () => void;
  readonly recordSchema?: RecordSchemaConfig;
  readonly platform?: NodeJS.Platform;
}

export interface SetupConsumerRuntimeInstall {
  readonly bundle: ConsumerNodeRuntimeBundle;
  readonly result: ConsumerNodeRuntimeInstallResult;
}

export interface SetupResult {
  readonly phase: "0-A" | "0-B";
  readonly written: string[];
  readonly branchProtection: { readonly applied: boolean; readonly reason: string };
  readonly notices?: string[];
  readonly projectIdentity?: ProjectIdentityBootstrapResult;
  readonly consumerRuntime?: SetupConsumerRuntimeInstall;
}

export type ConsumerRuntimeReleaseInstallResult =
  | { readonly status: "installed"; readonly setup: SetupResult }
  | {
      readonly status: "already-installed";
      readonly written?: readonly string[];
      readonly cacheCreated?: boolean;
      readonly cacheWarning?: string;
    };

export interface ConsumerRuntimeReleaseInstallInput {
  readonly releaseDirectory: string;
  readonly expectedConsumerDigest: string;
  readonly consumerRoot: string;
  readonly tag: string;
  readonly executingModulePath: string;
  readonly setupDeps?: () => SetupDeps;
  readonly expectedPin?: ConsumerRuntimePin;
  readonly isLinkedWorktree?: boolean;
  readonly runtimeOnly?: boolean;
  /** `setup --worktree <path> --update`。main の pin と違う版の worktree を main の版へ切り替える。 */
  readonly updateWorktree?: boolean;
  readonly recordSchema?: RecordSchemaConfig;
  readonly platform?: NodeJS.Platform;
  readonly fault?: (barrier: string) => void;
}
