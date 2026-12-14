import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { packageConsumerRuntimeRelease } from "../src/cli/distribution.ts";
import { describe } from "./support/hook-bounds.ts";
import { createProducerFixture } from "./support/pack-producer-fixture.ts";
import { useSyntheticPrivacyHome } from "./support/privacy-denylist-home.ts";

const privacyHome = useSyntheticPrivacyHome();

describe("CANDIDATE-U-RELVER-020: producer checks the artifact source package.json version against the tag", () => {
  const tag = "v0.2.0-canary.2";
  const run = async (packageVersion: unknown) => {
    const producer = await createProducerFixture(true, tag, true, false, { packageVersion });
    const outDir = mkdtempSync(join(tmpdir(), "ut-tdd-relver-020-assets-"));
    const calls = { install: 0, generation: 0 };
    try {
      const error = await packageConsumerRuntimeRelease({
        repoRoot: producer.root,
        tag,
        outDir,
        homeDirectory: privacyHome.path,
        installDependencies: () => {
          calls.install += 1;
        },
        buildGeneration: async () => {
          calls.generation += 1;
          throw new Error("must fail before generation");
        },
      }).then(
        () => undefined,
        (caught: unknown) => caught,
      );
      return { error, calls, assets: readdirSync(outDir) };
    } finally {
      rmSync(producer.root, { recursive: true, force: true });
      rmSync(outDir, { recursive: true, force: true });
    }
  };

  it.each([
    ["(b) a different version", "0.2.0-canary.1"],
    ["(c) a non-string version", 2],
    ["(c) a missing version", undefined],
    ["(d) a version with a leading v", tag],
  ] as const)(
    "%s fails closed before install, build and asset output",
    async (_name, version) => {
      const result = await run(version);
      expect(result.error).toMatchObject({ code: "consumer_runtime_release_version_mismatch" });
      expect(result.calls).toEqual({ install: 0, generation: 0 });
      expect(result.assets).toEqual([]);
    },
    120_000,
  );
});
