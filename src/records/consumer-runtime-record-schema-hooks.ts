import { createRecordSchemaInstallHooks } from "./create-record-schema-install-hooks.ts";
import type { RecordSchemaConfig, RecordSchemaInstallHooks } from "./record-inventory.ts";

export function createConsumerNodeRuntimeRecordSchemaHooks(input: {
  readonly identity: {
    readonly runtime_root: string;
    readonly consumer_root: string;
    readonly operation_id: string;
  };
  readonly options: {
    readonly recordSchema?: RecordSchemaConfig;
    readonly platform?: NodeJS.Platform;
  };
  readonly state: { readonly priorGeneration: string | undefined };
  readonly fault: (barrier: string) => void;
}): RecordSchemaInstallHooks {
  return createRecordSchemaInstallHooks({
    config: input.options.recordSchema,
    runtimeRoot: input.identity.runtime_root,
    consumerRoot: input.identity.consumer_root,
    operationId: input.identity.operation_id,
    platform: input.options.platform ?? process.platform,
    priorGeneration: () => input.state.priorGeneration,
    fault: input.fault,
  });
}
