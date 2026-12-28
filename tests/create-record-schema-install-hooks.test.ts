import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createRecordSchemaInstallHooks } from "../src/records/create-record-schema-install-hooks.ts";
import { ConsumerRecordSchemaIncompatibilityError } from "../src/records/record-schema-install-error.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function hooksFor(record?: object) {
  const root = mkdtempSync(join(tmpdir(), "install-hooks-"));
  dirs.push(root);
  mkdirSync(join(root, ".ut-tdd", "gate_runs"), { recursive: true });
  if (record) writeFileSync(join(root, ".ut-tdd", "gate_runs", "a.json"), JSON.stringify(record));
  return createRecordSchemaInstallHooks({
    runtimeRoot: join(root, ".ut-tdd", "runtime"),
    consumerRoot: root,
    operationId: "op1",
    platform: process.platform,
    priorGeneration: () => undefined,
  });
}

describe("createRecordSchemaInstallHooks", () => {
  it("passes the pre-switch check for a readable record", () => {
    const hooks = hooksFor({ schema_id: "gate-run-evidence", schema_revision: 1 });
    expect(() => hooks.checkRecordSchema()).not.toThrow();
  });

  it("rejects an unsupported record revision before the switch", () => {
    const hooks = hooksFor({ schema_id: "gate-run-evidence", schema_revision: 2 });
    expect(() => hooks.checkRecordSchema()).toThrow(ConsumerRecordSchemaIncompatibilityError);
  });
});
