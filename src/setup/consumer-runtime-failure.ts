import { ConsumerRecordSchemaIncompatibilityError } from "../records/record-schema-install-error.ts";

export function consumerRuntimeInstallFailure(input: {
  readonly ok: false;
  readonly reason: string;
  readonly error?: unknown;
}): Error {
  const message =
    input.reason === "consumer_runtime_record_schema_incompatible" &&
    input.error instanceof ConsumerRecordSchemaIncompatibilityError
      ? input.error.message
      : input.reason;
  return input.error === undefined
    ? new Error(message)
    : new Error(message, { cause: input.error });
}
