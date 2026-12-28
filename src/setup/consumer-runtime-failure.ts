import { ConsumerRecordSchemaIncompatibilityError } from "../records/record-schema-install-error.ts";

class ConsumerRuntimeUntouchedError extends Error {}

export function isConsumerRuntimeUntouched(error: unknown): boolean {
  return error instanceof ConsumerRuntimeUntouchedError;
}

export function consumerRuntimeInstallFailure(input: {
  readonly ok: false;
  readonly reason: string;
  readonly error?: unknown;
  readonly untouched?: true;
}): Error {
  const message =
    (input.reason === "consumer_runtime_lock_busy" && input.error instanceof Error) ||
    (input.reason === "consumer_runtime_record_schema_incompatible" &&
      input.error instanceof ConsumerRecordSchemaIncompatibilityError)
      ? input.error.message
      : input.reason;
  const Failure = input.untouched ? ConsumerRuntimeUntouchedError : Error;
  return input.error === undefined
    ? new Failure(message)
    : new Failure(message, { cause: input.error });
}
