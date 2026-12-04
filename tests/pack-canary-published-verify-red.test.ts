import type { SpawnSyncOptionsWithStringEncoding } from "node:child_process";
import { execFileSync, spawnSync as spawnProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  type CanaryFixture,
  createCanaryFixture,
  removeCanaryFixtureChild,
  removeCanaryFixtureTree,
  setupSourcePaths,
} from "./support/pack-internal-canary.ts";
import { removeTestTree } from "./support/temp-tree.ts";

const tag = "v0.2.0-canary.11";
const legacyTag = "v0.2.0-canary.7";
const commentId = 928000001;
const issueUrl = "https://github.com/unison-ai-product/UT-TDD_AGENT-HARNESS/issues/928";
const commentUrl = `${issueUrl}#issuecomment-${commentId}`;
const packUrl = "https://github.com/unison-ai-product/UT-TDD_AGENT-HARNESS-Pack";
const releaseUrl = `${packUrl}/releases/tag/${tag}`;
const head = "a".repeat(40);
const digest = `sha256:${"b".repeat(64)}`;
const runnerPath = "../scripts/pack-canary-acceptance.mjs";
const { main, canaryAssetsForTag } = (await import(runnerPath)) as {
  main(args: string[], deps: Record<string, unknown>): void;
  canaryAssetsForTag(tag: string): readonly string[];
};

const sha = (bytes: Buffer) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

function preparePublishedInput(fixture: CanaryFixture) {
  const publishedAssets = join(fixture.root, "published-assets");
  mkdirSync(publishedAssets);
  const names = [
    `${tag}.tar.gz`,
    `${tag}.tar.gz.sha256`,
    `${tag}.ut-tdd.mjs`,
    `${tag}.consumer-runtime.json`,
    `${tag}.consumer.sha256`,
  ];
  expect(readdirSync(fixture.releaseDir).sort()).toEqual([...names].sort());
  const assetPairs = Object.fromEntries(
    names.map((name) => {
      const producerFile = join(fixture.releaseDir, name);
      const publishedFile = join(publishedAssets, name);
      copyFileSync(producerFile, publishedFile);
      return [
        name,
        {
          producer_sha256: fixture.assetDigests[name],
          independent_sha256: sha(readFileSync(publishedFile)),
        },
      ];
    }),
  );
  expect(Object.keys(fixture.assetDigests).sort()).toEqual([...names].sort());
  for (const pair of Object.values(assetPairs)) {
    expect(pair.producer_sha256).toBe(pair.independent_sha256);
  }
  const digestPair = assetPairs[`${tag}.consumer.sha256`];
  expect(digestPair.independent_sha256).toBe(fixture.anchor);
  const commit = (ref: string) =>
    execFileSync("git", ["rev-parse", ref], {
      cwd: fixture.producerRoot,
      encoding: "utf8",
    }).trim();
  const publishRecord = {
    tag,
    release_url: releaseUrl,
    c1_commit: fixture.sourceRevision,
    c2_commit: commit(tag),
    recorded_by: "offline fixture",
    recorded_at: "2026-12-01T00:00:00.000Z",
    assets: assetPairs,
    consumer_anchor_digest: {
      producer_sha256: fixture.anchor,
      independent_sha256: digestPair.independent_sha256,
    },
  };
  expect(publishRecord.c1_commit).toMatch(/^[a-f0-9]{40}$/);
  expect(publishRecord.c2_commit).toMatch(/^[a-f0-9]{40}$/);
  expect(publishRecord.c1_commit).toBe(commit(`${tag}^1`));
  expect(publishRecord.c1_commit).not.toBe(publishRecord.c2_commit);
  const releaseAssets = names.map((name, index) => ({
    id: 9281100 + index,
    name,
    digest: assetPairs[name].independent_sha256,
    browser_download_url: `${packUrl}/releases/download/${tag}/${name}`,
  }));
  const publicComment = {
    id: commentId,
    html_url: commentUrl,
    issue_url: "https://api.github.com/repos/unison-ai-product/UT-TDD_AGENT-HARNESS/issues/928",
    body: JSON.stringify(publishRecord),
  };
  const recordPath = join(fixture.root, "caller-record-copy.json");
  writeFileSync(recordPath, `${JSON.stringify(publishRecord, null, 2)}\n`, { flag: "wx" });
  return {
    recordPath,
    evidencePath: join(fixture.root, "install-evidence.json"),
    readPublishedRelease: (requestedTag: string) => {
      if (requestedTag !== tag) throw new Error("offline-fixture-release-unavailable");
      return {
        id: 92811,
        tag_name: tag,
        draft: false,
        prerelease: true,
        published_at: publishRecord.recorded_at,
        html_url: releaseUrl,
        body: `Public release\n\npublish-record: ${commentUrl}\n`,
        assets: releaseAssets,
      };
    },
    readPublishedAsset: (id: number) => {
      const asset = releaseAssets.find((entry) => entry.id === id);
      if (!asset) throw new Error("offline-fixture-asset-unavailable");
      return readFileSync(join(publishedAssets, asset.name));
    },
    readPublishComment: (url: string) => {
      if (url !== commentUrl) throw new Error("offline-fixture-comment-unavailable");
      return publicComment;
    },
    expectedEvidence: {
      tag,
      release_url: releaseUrl,
      source_publish_comment_url: commentUrl,
      publish_record_sha256: sha(readFileSync(recordPath)),
      asset_sha256: Object.fromEntries(releaseAssets.map(({ name, digest }) => [name, digest])),
      consumer_anchor_digest: digestPair.independent_sha256,
    },
  };
}

function runLegacyVerify() {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "ut-pack-published-verify-"));
  try {
    const consumer = join(root, "consumer");
    const source = join(root, "removed-source");
    const release = join(root, "removed-release");
    const evidencePath = join(root, "install-evidence.json");
    mkdirSync(consumer);
    writeFileSync(
      evidencePath,
      JSON.stringify({
        schema_version: "ut-tdd.pack-canary-acceptance/v1",
        phase: "installed-awaiting-clean-restart",
        setup_exit_code: 0,
        tag: legacyTag,
        release_url: `${packUrl}/releases/tag/${legacyTag}`,
        source_publish_comment_url:
          "https://github.com/unison-ai-product/UT-TDD_AGENT-HARNESS/issues/946#issuecomment-6077458038",
        publish_record_sha256: digest,
        asset_sha256: Object.fromEntries(
          canaryAssetsForTag(legacyTag).map((name) => [name, digest]),
        ),
        consumer_anchor_digest: digest,
        consumer_root: consumer,
        release_directory: release,
        consumer_head: head,
      }),
    );
    const spawnSync = vi.fn(() => ({ status: 0, stdout: `${head}\n` }));
    let reason: string | undefined;
    try {
      main(
        [
          "--phase",
          "verify",
          "--tag",
          legacyTag,
          "--consumer-root",
          consumer,
          "--alternate-cwd",
          root,
          "--removed-path",
          source,
          "--removed-path",
          release,
          "--evidence",
          evidencePath,
        ],
        { spawnSync },
      );
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      reason = error.message;
    }
    return { consumer, reason, spawnSync, entries: readdirSync(consumer) };
  } finally {
    removeTestTree(root);
  }
}

describe("AT-DIST-003 published tag continuity in clean-restart verification", () => {
  it("admits the legacy canary.7 evidence through the same fixture", () => {
    const { consumer, reason, spawnSync } = runLegacyVerify();
    expect(reason).toBe("consumer-local-wrapper-missing");
    expect(spawnSync).toHaveBeenCalledExactlyOnceWith(
      "git",
      ["rev-parse", "HEAD"],
      expect.objectContaining({ cwd: consumer }),
    );
  });

  describe("U-ST-PACKCANARY-015 real Pack with offline published inputs", () => {
    let fixture: CanaryFixture | undefined;
    let input: ReturnType<typeof preparePublishedInput>;
    beforeAll(async () => {
      fixture = await createCanaryFixture(tag);
      input = preparePublishedInput(fixture);
    }, 600_000);

    afterAll(() => {
      if (fixture) removeCanaryFixtureTree(fixture.root);
    });

    it("preserves install evidence across clean restart only for the installed exact tag", () => {
      if (!fixture) throw new Error("canary fixture is missing");
      const { consumerRoot, releaseDir, alternateCwd, wrapper } = fixture;
      const { recordPath, evidencePath, expectedEvidence } = input;
      const run = vi.fn(
        (command: string, args: string[], options: SpawnSyncOptionsWithStringEncoding) =>
          spawnProcess(command, args, options),
      );
      main(
        [
          "--phase",
          "install",
          "--tag",
          tag,
          "--record",
          recordPath,
          "--comment-url",
          commentUrl,
          "--release-dir",
          releaseDir,
          "--consumer-root",
          consumerRoot,
          "--evidence",
          evidencePath,
        ],
        {
          readPublishedRelease: input.readPublishedRelease,
          readPublishedAsset: input.readPublishedAsset,
          readPublishComment: input.readPublishComment,
          spawnSync: run,
        },
      );
      const release = realpathSync.native(releaseDir);
      const consumer = realpathSync.native(consumerRoot);
      const installerArgs = [
        join(release, `${tag}.ut-tdd.mjs`),
        "setup",
        "--solo",
        "--consumer-runtime-release",
        release,
        "--expected-consumer-digest",
        expectedEvidence.consumer_anchor_digest,
      ];
      expect(realpathSync.native(wrapper)).toBe(installerArgs[0]);
      expect(run).toHaveBeenCalledWith(
        process.execPath,
        installerArgs,
        expect.objectContaining({ cwd: consumer }),
      );
      const installedBytes = readFileSync(evidencePath);
      const installed = JSON.parse(installedBytes.toString("utf8"));
      expect(installed).toMatchObject({
        ...expectedEvidence,
        phase: "installed-awaiting-clean-restart",
        setup_exit_code: 0,
        setup_command: [process.execPath, ...installerArgs],
        wrong_anchor_denial: {
          typed_reason: "consumer_runtime_anchor_mismatch",
          consumer_write_count: 0,
        },
      });
      expect(installed.asset_sha256).toEqual(expectedEvidence.asset_sha256);
      const localWrapper = join(consumer, ".ut-tdd", "bin", "ut-tdd.mjs");
      expect(existsSync(localWrapper)).toBe(true);
      const sourcePaths = setupSourcePaths(fixture);
      const removedPaths = sourcePaths.map((path) => realpathSync.native(path));
      for (const path of sourcePaths) {
        removeCanaryFixtureChild(fixture.root, path);
        expect(existsSync(path)).toBe(false);
      }
      const verify = (requestedTag: string) =>
        main(
          [
            "--phase",
            "verify",
            "--tag",
            requestedTag,
            "--consumer-root",
            consumer,
            "--alternate-cwd",
            alternateCwd,
            ...removedPaths.flatMap((path) => ["--removed-path", path]),
            "--evidence",
            evidencePath,
          ],
          { spawnSync: run },
        );
      run.mockClear();
      expect(() => verify("v0.2.0-canary.12")).toThrow("install-evidence-not-verifiable");
      expect(run).not.toHaveBeenCalled();
      expect(readFileSync(evidencePath)).toEqual(installedBytes);

      verify(tag);
      expect(run).toHaveBeenCalledWith(
        process.execPath,
        [localWrapper, "doctor", "--setup-smoke"],
        expect.objectContaining({ cwd: realpathSync.native(alternateCwd) }),
      );
      expect(
        execFileSync("git", ["config", "--get", "remote.origin.url"], {
          cwd: consumer,
          encoding: "utf8",
          windowsHide: true,
        }).trim(),
      ).toBe("https://github.com/example/canary-consumer.git");
      const cliCalls = run.mock.calls.filter(
        ([command, args]) => command === process.execPath && args[0] === localWrapper,
      );
      const mergeCalls = cliCalls.filter(([, args]) => args.slice(1, 3).join(" ") === "pr merge");
      expect(mergeCalls).toHaveLength(2);
      for (const [index, [, , options]] of cliCalls.entries()) {
        const environment = options.env ?? {};
        expect(environment.GIT_ALLOW_PROTOCOL).toBe("file");
        if (index === cliCalls.indexOf(mergeCalls[1])) {
          expect(environment.GIT_CONFIG_COUNT).toBe("1");
          expect(environment.GIT_CONFIG_KEY_0).toEqual(
            expect.stringMatching(/^url\.file:.*\.insteadOf$/),
          );
          expect(environment.GIT_CONFIG_VALUE_0).toBe(
            "https://github.com/example/canary-consumer.git",
          );
        } else {
          expect(environment.GIT_CONFIG_COUNT).toBeUndefined();
          expect(environment.GIT_CONFIG_KEY_0).toBeUndefined();
          expect(environment.GIT_CONFIG_VALUE_0).toBeUndefined();
        }
      }
      const verified = JSON.parse(readFileSync(evidencePath, "utf8"));
      expect(verified).toMatchObject({
        ...expectedEvidence,
        phase: "verified-clean-restart-smoke",
        closed_review_stub: true,
      });
      expect(verified.asset_sha256).toEqual(expectedEvidence.asset_sha256);
      expect(verified.smoke_transcript).toContainEqual(
        expect.objectContaining({ label: "pr-merge-gate-closed-stub", exit_code: 0 }),
      );
    }, 600_000);
  });
});
