import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import * as setupApi from "../../src/setup/index.ts";
import type { RuntimeFixture } from "./consumer-runtime-update-fixture.ts";
import { createRuntimeUpdateOracleRunner } from "./consumer-runtime-update-red-helper.ts";
import type { SchemaRegistry } from "./record-schema-compat-fixture.ts";
import { emptyRegistry, envelope, ROOT, registryN } from "./record-schema-update-gate-fixture.ts";

// setup 経路の Red (006〜010、014〜018) が共有する配線。vi.mock("node:fs") は各 test file に置く。
export type Platform = "linux" | "win32";

export interface Wiring {
  readonly registry: SchemaRegistry;
  readonly roots: readonly string[];
}

export const N: Wiring = { registry: registryN(), roots: [ROOT] };
export const EMPTY: Wiring = { registry: emptyRegistry(), roots: [] };
export const INCOMPATIBLE = "consumer_runtime_record_schema_incompatible";
export const INDETERMINATE = "consumer_runtime_indeterminate";

export function writeRecord(consumerRoot: string, name: string, revision: number): void {
  const path = join(consumerRoot, ROOT, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, envelope(revision));
}

export function snapshotDir(consumerRoot: string): string {
  return join(consumerRoot, ".ut-tdd", "runtime", "record-schema");
}

export function snapshotFiles(consumerRoot: string): string[] {
  const directory = snapshotDir(consumerRoot);
  return existsSync(directory) ? readdirSync(directory).sort() : [];
}

/** `platform` は L6 §12 の `deps.platform` の注入 (Red が前提にする seam)。host の process.platform は見ない。 */
export const install =
  (
    wiring: Wiring,
    barriers?: string[],
    failAt?: string,
    platform: Platform = process.platform === "win32" ? "win32" : "linux",
  ) =>
  (
    releaseFixture: RuntimeFixture,
    options: { readonly consumerRoot: string; readonly fault?: (barrier: string) => void },
  ) =>
    setupApi.installConsumerRuntimeRelease({
      releaseDirectory: releaseFixture.releaseDir,
      expectedConsumerDigest: releaseFixture.anchor,
      consumerRoot: options.consumerRoot,
      tag: releaseFixture.tag,
      executingModulePath: join(
        releaseFixture.releaseDir,
        setupApi.releaseArtifactFileNames(releaseFixture.tag).compiledEsm,
      ),
      runtimeOnly: true,
      recordSchema: wiring,
      platform,
      fault: (barrier: string) => {
        barriers?.push(barrier);
        options.fault?.(barrier);
        if (barrier === failAt) throw new Error(`injected ${barrier}`);
      },
    } as unknown as Parameters<typeof setupApi.installConsumerRuntimeRelease>[0]) as Promise<{
      readonly status: "installed" | "already-installed";
    }>;

/** A を `initial` の配線で入れ、B を `update` の配線で流す。 */
export const createRunner = (getFixture: () => RuntimeFixture, initial: Wiring) => {
  const run = createRuntimeUpdateOracleRunner(getFixture, install(initial));
  return (options: Parameters<typeof run>[0] = {}) =>
    run({ advanceGenerationId: true, ...options });
};
