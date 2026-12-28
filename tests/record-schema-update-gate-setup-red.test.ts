import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  createRuntimeUpdateFixture,
  type RuntimeFixture,
  removeRuntimeUpdateFixtureTree,
  runtimeUpdateActivePointer,
  snapshotRuntimeUpdateTree,
} from "./support/consumer-runtime-update-fixture.ts";
import { describe, heavyAfterAll, heavyBeforeAll } from "./support/hook-bounds.ts";
import { ROOT, registryN } from "./support/record-schema-update-gate-fixture.ts";
import {
  pointerRenames,
  resetSnapshotIo,
  snapshotIo,
} from "./support/record-schema-update-gate-fs-spy.ts";
import {
  createRunner,
  EMPTY,
  INCOMPATIBLE,
  INDETERMINATE,
  install,
  N,
  snapshotDir,
  snapshotFiles,
  type Wiring,
  writeRecord,
} from "./support/record-schema-update-gate-setup-harness.ts";

// L7: dev/docs/test-design/harness/L7-unit/L7-record-schema-update-gate-test-design.md (#481)。
// setup 経路の oracle (006〜010、014〜016)。Green candidate。
// 配線 (install / runner) は dev/tests/support/record-schema-update-gate-setup-harness.ts。
// Red が前提にする seam (Green が用意する): `recordSchema: { registry, roots }` の注入 (L7 §2)、
// barrier `checkRecordSchema` / `publishRecordSchemaSnapshot`、`platform: "linux" | "win32"` (L6 §12、r4)。

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const { createRecordSchemaSnapshotFsSpy } = await import(
    "./support/record-schema-update-gate-fs-spy.ts"
  );
  return createRecordSchemaSnapshotFsSpy(actual);
});

describe("record schema update gate Red candidates (setup path)", () => {
  let fixture: RuntimeFixture;
  heavyBeforeAll("pack", async () => {
    fixture = await createRuntimeUpdateFixture();
  });
  heavyAfterAll("teardown", () => {
    if (fixture) removeRuntimeUpdateFixtureTree(fixture.root);
  });
  const runner = (initial: Wiring) => createRunner(() => fixture, initial);

  it("U-RSUPG-006: an unreadable record stops the switch before staging", async () => {
    const barriers: string[] = [];
    let before: string[] = [];
    await runner(EMPTY)({
      beforeUpdate: ({ consumerRoot }) => {
        writeRecord(consumerRoot, "v1.json", 1);
        writeRecord(consumerRoot, "v2.json", 2);
        before = snapshotRuntimeUpdateTree(consumerRoot);
      },
      installUpdate: install(N, barriers),
      expectUpdateError: (error, { consumerRoot }) => {
        expect(String(error)).toContain(INCOMPATIBLE);
        expect(String(error)).toContain("upgrade-record-unreadable");
        expect(String(error)).toContain(`${ROOT}/v1.json`);
        expect(String(error)).not.toContain(`${ROOT}/v2.json`);
        const check = barriers.indexOf("checkRecordSchema");
        expect(check).toBeGreaterThan(barriers.indexOf("snapshotPriorActivePointer"));
        expect(barriers.slice(check)).not.toContain("createPrivateStaging");
        expect(barriers).not.toContain("sealActivationBundle");
        expect(snapshotRuntimeUpdateTree(consumerRoot)).toEqual(before);
      },
    });
  });

  it("U-RSUPG-007: a compatible update publishes the snapshot before the pointer switch", async () => {
    const barriers: string[] = [];
    await runner(EMPTY)({
      beforeUpdate: ({ consumerRoot }) => writeRecord(consumerRoot, "v2.json", 2),
      installUpdate: install(N, barriers),
      afterUpdate: ({ consumerRoot }) => {
        const order = [
          "checkRecordSchema",
          "createPrivateStaging",
          "sealActivationBundle",
          "publishRecordSchemaSnapshot",
          "atomicRenameActivePointerCAS",
        ].map((name) => barriers.indexOf(name));
        expect(order.every((index) => index >= 0)).toBe(true);
        expect([...order].sort((left, right) => left - right)).toEqual(order);
        const files = snapshotFiles(consumerRoot);
        expect(files.length).toBeGreaterThanOrEqual(1);
        const snapshots = files.map(
          (name) =>
            JSON.parse(readFileSync(join(snapshotDir(consumerRoot), name), "utf8")) as {
              registry: unknown;
              record_roots: unknown;
            },
        );
        expect(snapshots).toContainEqual(
          expect.objectContaining({ registry: registryN(), record_roots: [ROOT] }),
        );
      },
    });
  });

  it("U-RSUPG-008: a downgrade still counts the active generation's roots", async () => {
    let before: string[] = [];
    await runner(N)({
      beforeUpdate: ({ consumerRoot }) => {
        writeRecord(consumerRoot, "v3.json", 3);
        before = snapshotRuntimeUpdateTree(consumerRoot);
      },
      installUpdate: install(EMPTY),
      expectUpdateError: (error, { consumerRoot }) => {
        expect(String(error)).toContain(INCOMPATIBLE);
        expect(String(error)).toContain("family-removed");
        expect(snapshotRuntimeUpdateTree(consumerRoot)).toEqual(before);
      },
    });
  });

  it("U-RSUPG-009: a broken active snapshot fails closed", async () => {
    let before: string[] = [];
    await runner(N)({
      beforeUpdate: ({ consumerRoot }) => {
        const [name] = snapshotFiles(consumerRoot);
        if (!name) throw new Error("expected the active snapshot");
        const path = join(snapshotDir(consumerRoot), name);
        const value = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
        writeFileSync(
          path,
          JSON.stringify({
            ...value,
            registry: {
              registry_revision: 1,
              families: [
                {
                  schema_id: "review-verdict",
                  readable_versions: [],
                  writable_version: 1,
                  migration_ref: null,
                },
              ],
            },
          }),
        );
        before = snapshotRuntimeUpdateTree(consumerRoot);
      },
      installUpdate: install(EMPTY),
      expectUpdateError: (error, { consumerRoot }) => {
        expect(String(error)).toContain(INCOMPATIBLE);
        expect(String(error)).toContain("record-schema-snapshot-invalid");
        expect(snapshotRuntimeUpdateTree(consumerRoot)).toEqual(before);
      },
    });
  });

  it("U-RSUPG-010: the setup path never reports rollback findings", async () => {
    for (const [initial, update, revision] of [
      [EMPTY, N, 1],
      [N, EMPTY, 3],
    ] as const) {
      await runner(initial)({
        beforeUpdate: ({ consumerRoot }) =>
          writeRecord(consumerRoot, `v${revision}.json`, revision),
        installUpdate: install(update),
        expectUpdateError: (error) => {
          expect(String(error)).toContain(INCOMPATIBLE);
          expect(String(error)).not.toMatch(/rollback-/);
        },
      });
    }
  });

  it("U-RSUPG-014: a write failure restores a legacy tree, then retry succeeds and downgrade is denied", async () => {
    let before: string[] = [];
    await runner(EMPTY)({
      beforeUpdate: ({ consumerRoot }) => {
        writeRecord(consumerRoot, "v2.json", 2);
        // Simulate canary.14: active generation has no record-schema snapshot yet.
        rmSync(snapshotDir(consumerRoot), { recursive: true, force: true });
        before = snapshotRuntimeUpdateTree(consumerRoot);
        resetSnapshotIo(["writeTemp"]);
      },
      installUpdate: install(N),
      expectUpdateError: async (error, { consumerRoot, nextFixture }) => {
        snapshotIo.enabled = false;
        expect(String(error)).not.toContain(INDETERMINATE);
        expect(snapshotIo.fired).toEqual(["writeTemp"]);
        expect(pointerRenames()).toBe(0);
        expect(snapshotRuntimeUpdateTree(consumerRoot)).toEqual(before);
        expect(existsSync(snapshotDir(consumerRoot))).toBe(false);

        resetSnapshotIo();
        await install(N)(nextFixture, { consumerRoot });
        expect(snapshotFiles(consumerRoot).length).toBeGreaterThan(0);
        snapshotIo.enabled = false;
        await expect(install(EMPTY)(fixture, { consumerRoot })).rejects.toThrow(INCOMPATIBLE);
      },
    });
  });

  it("U-RSUPG-014: a snapshot rename failure preserves the prior pointer and tree", async () => {
    let before: string[] = [];
    await runner(EMPTY)({
      beforeUpdate: ({ consumerRoot }) => {
        writeRecord(consumerRoot, "v2.json", 2);
        before = snapshotRuntimeUpdateTree(consumerRoot);
        resetSnapshotIo(["renameSnapshot"]);
      },
      installUpdate: install(N),
      expectUpdateError: (error, { consumerRoot }) => {
        snapshotIo.enabled = false;
        expect(String(error)).not.toContain(INDETERMINATE);
        expect(snapshotIo.fired).toEqual(["renameSnapshot"]);
        expect(pointerRenames()).toBe(0);
        expect(snapshotRuntimeUpdateTree(consumerRoot)).toEqual(before);
      },
    });
  });

  it("U-RSUPG-015: a pre-rename pointer failure removes the snapshot this run created", async () => {
    const barriers: string[] = [];
    let before: string[] = [];
    await runner(EMPTY)({
      beforeUpdate: ({ consumerRoot }) => {
        writeRecord(consumerRoot, "v2.json", 2);
        before = snapshotRuntimeUpdateTree(consumerRoot);
        resetSnapshotIo();
      },
      installUpdate: install(N, barriers, "atomicRenameActivePointerCAS"),
      expectUpdateError: (error, { consumerRoot }) => {
        // 本 port が snapshot を公開した後に CAS が失敗したことを前提として確かめる。
        const publish = barriers.indexOf("publishRecordSchemaSnapshot");
        expect(publish).toBeGreaterThanOrEqual(0);
        expect(publish).toBeLessThan(barriers.indexOf("atomicRenameActivePointerCAS"));
        expect(String(error)).not.toContain(INDETERMINATE);
        expect(snapshotRuntimeUpdateTree(consumerRoot)).toEqual(before);
      },
    });
  });

  it("U-RSUPG-015(ii): a snapshot deletion failure remains observable after a pre-CAS failure", async () => {
    const barriers: string[] = [];
    await runner(EMPTY)({
      beforeUpdate: ({ consumerRoot }) => {
        writeRecord(consumerRoot, "v2.json", 2);
        resetSnapshotIo(["removeSnapshot"]);
      },
      installUpdate: install(N, barriers, "atomicRenameActivePointerCAS"),
      expectUpdateError: (error, { consumerRoot, priorPointer }) => {
        snapshotIo.enabled = false;
        expect(barriers.indexOf("publishRecordSchemaSnapshot")).toBeGreaterThanOrEqual(0);
        expect(barriers.indexOf("publishRecordSchemaSnapshot")).toBeLessThan(
          barriers.indexOf("atomicRenameActivePointerCAS"),
        );
        expect(String(error)).toContain(INDETERMINATE);
        expect(String(error)).not.toContain("consumer_runtime_permission:");
        const cause = (error as Error & { cause?: { cleanup?: unknown } }).cause;
        expect(String(cause?.cleanup)).toContain("injected removeSnapshot");
        expect(pointerRenames()).toBe(0);
        expect(readFileSync(priorPointer.path)).toEqual(priorPointer.bytes);
        expect(snapshotIo.fired).toEqual(["removeSnapshot"]);
        expect(
          snapshotIo.events.some((event) => event.op === "remove" && event.path.endsWith(".json")),
        ).toBe(true);
        expect(snapshotFiles(consumerRoot)).toHaveLength(2);
      },
    });
  });

  // 016 は「旧版の Release で setup を流し直す (同じ generation_id の再実体化)」。
  // 保持している bundle は使わない (保持 bundle からの戻しは consumer-runtime-rollback.md の update rollback)。
  it("U-RSUPG-016: re-running setup with the old Release reuses the generation's snapshot", async () => {
    await runner(EMPTY)({
      installUpdate: install(N),
      afterUpdate: async ({ consumerRoot, priorPointer }) => {
        const files = snapshotFiles(consumerRoot);
        // A と B の snapshot がある (配線は切り替えの前に必ず公開する)。
        expect(files.length).toBeGreaterThanOrEqual(2);
        const stats = files.map((name) => {
          const path = join(snapshotDir(consumerRoot), name);
          return [readFileSync(path), statSync(path, { bigint: true }).mtimeNs] as const;
        });
        await expect(install(EMPTY)(fixture, { consumerRoot })).resolves.toMatchObject({
          status: "installed",
        });
        // 前提: 再実体化の bundle_path は初回と違い、sealActivationBundle で衝突しない。
        const again = runtimeUpdateActivePointer(consumerRoot);
        expect(again.bundlePath).not.toBe(priorPointer.bundlePath);
        files.forEach((name, index) => {
          const path = join(snapshotDir(consumerRoot), name);
          expect(readFileSync(path).equals(stats[index]?.[0] ?? Buffer.alloc(0))).toBe(true);
          expect(statSync(path, { bigint: true }).mtimeNs).toBe(stats[index]?.[1]);
        });
      },
    });
  });

  it("U-RSUPG-016: a re-materialized generation's snapshot with different content fails closed", async () => {
    await runner(EMPTY)({
      installUpdate: install(N),
      afterUpdate: async ({ consumerRoot, nextPointer }) => {
        const retained = snapshotFiles(consumerRoot).map((name) =>
          join(snapshotDir(consumerRoot), name),
        );
        const changed = retained.find((path) => {
          const value = JSON.parse(readFileSync(path, "utf8")) as { record_roots: string[] };
          return value.record_roots.length === 0;
        });
        if (!changed) throw new Error("expected the snapshot of the first generation");
        const value = JSON.parse(readFileSync(changed, "utf8")) as Record<string, unknown>;
        writeFileSync(
          changed,
          JSON.stringify({ ...value, record_roots: [".ut-tdd/records/other"] }),
        );
        const before = snapshotRuntimeUpdateTree(consumerRoot);
        const error = await install(EMPTY)(fixture, { consumerRoot }).then(
          () => undefined,
          (caught: unknown) => caught,
        );
        expect(String(error)).toContain(INCOMPATIBLE);
        expect(String(error)).toContain("record-schema-snapshot-invalid");
        expect(readFileSync(nextPointer.path).equals(nextPointer.bytes)).toBe(true);
        expect(snapshotRuntimeUpdateTree(consumerRoot)).toEqual(before);
      },
    });
  });

  it("U-RSUPG-016: a pre-rename failure keeps the existing snapshot", async () => {
    await runner(EMPTY)({
      beforeUpdate: () => resetSnapshotIo(),
      installUpdate: install(N),
      afterUpdate: async ({ consumerRoot }) => {
        const before = snapshotFiles(consumerRoot).map(
          (name) => [name, readFileSync(join(snapshotDir(consumerRoot), name))] as const,
        );
        expect(before.length).toBeGreaterThanOrEqual(2);
        const barriers: string[] = [];
        await expect(
          install(EMPTY, barriers, "atomicRenameActivePointerCAS")(fixture, { consumerRoot }),
        ).rejects.toThrow();
        expect(barriers).toContain("publishRecordSchemaSnapshot");
        expect(snapshotFiles(consumerRoot)).toEqual(before.map(([name]) => name));
        for (const [name, bytes] of before)
          expect(readFileSync(join(snapshotDir(consumerRoot), name)).equals(bytes), name).toBe(
            true,
          );
      },
    });
  });
});
