import type { Finding } from "./schema-compat.ts";

/** Trusted finding payload produced by the record-schema install gate. */
export class ConsumerRecordSchemaIncompatibilityError extends Error {
  constructor(findings: readonly Finding[]) {
    super(`consumer_runtime_record_schema_incompatible:${JSON.stringify(findings)}`);
    this.name = "ConsumerRecordSchemaIncompatibilityError";
  }
}
