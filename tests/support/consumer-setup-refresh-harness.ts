import { realpathSync } from "node:fs";
import { join } from "node:path";
import * as setupApi from "../../src/setup/index.ts";
import {
  createRuntimeUpdateFixture,
  type RuntimeFixture,
  removeRuntimeUpdateFixtureTree,
} from "./consumer-runtime-update-fixture.ts";
import { createRuntimeUpdateOracleRunner } from "./consumer-runtime-update-red-helper.ts";

/** CLI と同じく setupDeps を渡して、導入と版上げを通す。gh と harness.db は使わない。 */
export async function createSetupRefreshHarness() {
  const fixture = await createRuntimeUpdateFixture();
  const install = (release: RuntimeFixture, options: { readonly consumerRoot: string }) =>
    setupApi.installConsumerRuntimeRelease({
      releaseDirectory: release.releaseDir,
      expectedConsumerDigest: release.anchor,
      consumerRoot: options.consumerRoot,
      tag: release.tag,
      executingModulePath: join(
        release.releaseDir,
        setupApi.releaseArtifactFileNames(release.tag).compiledEsm,
      ),
      setupDeps: () => ({
        ...setupApi.nodeSetupDeps(realpathSync.native(options.consumerRoot)),
        gh: () => ({ ok: false, stdout: "" }),
        isInteractive: false,
        initializeHarnessDb: undefined,
      }),
    });
  return {
    fixture,
    install,
    run: createRuntimeUpdateOracleRunner(() => fixture, install),
    remove: () => removeRuntimeUpdateFixtureTree(fixture.root),
  };
}
