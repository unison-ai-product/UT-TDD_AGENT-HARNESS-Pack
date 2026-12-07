import { readFileSync } from "node:fs";
import { type SchemaRegistry, validateSchemaRegistry } from "./schema-compat.ts";

/** Read and validate a schema registry before making it available to callers. */
export function loadSchemaRegistry(path: string): SchemaRegistry {
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  const findings = validateSchemaRegistry(parsed);
  if (findings.length > 0) {
    throw new Error(`Invalid record schema registry: ${JSON.stringify(findings)}`);
  }
  return parsed as SchemaRegistry;
}
