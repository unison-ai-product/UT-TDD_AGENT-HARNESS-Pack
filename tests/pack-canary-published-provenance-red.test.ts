import { createHash } from "node:crypto";
import {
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
import { describe, expect, it, vi } from "vitest";
import { removeTestTree } from "./support/temp-tree.ts";

const tag = "v0.2.0-canary.11";
const releasePrefix =
  "https://github.com/unison-ai-product/UT-TDD_AGENT-HARNESS-Pack/releases/tag/";
const issueUrl = "https://github.com/unison-ai-product/UT-TDD_AGENT-HARNESS/issues/928";
const commentUrl = `${issueUrl}#issuecomment-928000001`;
const publishPointer = `publish-record: ${commentUrl}`;
const installerName = `${tag}.ut-tdd.mjs`;
const manifestName = `${tag}.consumer-runtime.json`;
const renamedManifest = "v0.2.0-canary.12.consumer-runtime.json";
const anchorName = `${tag}.consumer.sha256`;
const names = [`${tag}.tar.gz`, `${tag}.tar.gz.sha256`, installerName, manifestName, anchorName];
const runnerPath = "../scripts/pack-canary-acceptance.mjs";
const { main } = (await import(runnerPath)) as {
  main(argv: string[], deps: Record<string, unknown>): unknown;
};

const sha = (value: string | Buffer) =>
  `sha256:${createHash("sha256").update(value).digest("hex")}`;
const pair = (digest: string) => ({ producer_sha256: digest, independent_sha256: digest });

function flipLastByte(value: Buffer): Buffer {
  const changed = Buffer.from(value);
  changed[changed.length - 1] ^= 1;
  return changed;
}

interface FixtureOptions {
  callerTag?: string;
  callerC1?: string;
  callerCommentUrl?: string;
  releaseBody?: string;
  releaseUrl?: string;
  recordedReleaseUrl?: string;
  releaseAssetSet?: "missing" | "extra" | "renamed";
  unpublished?: boolean;
  commentUnavailable?: boolean;
  commentIdentity?: { id?: number; html_url?: string; issue_url?: string };
  unavailableAsset?: string;
  tamperedDownload?: string;
  tamperedLocalAsset?: string;
  wrongAnchor?: boolean;
}

function candidateFixture(options: FixtureOptions = {}) {
  const officialBytes = Object.fromEntries(
    names.map((name) => [name, Buffer.from(`official:${name}`)]),
  );
  const expectedAnchor = sha(officialBytes[anchorName]);
  const canonicalRecord = {
    tag,
    release_url: options.recordedReleaseUrl ?? `${releasePrefix}${tag}`,
    c1_commit: "a".repeat(40),
    c2_commit: "b".repeat(40),
    recorded_by: "offline collector fixture",
    recorded_at: "2026-12-01T00:00:00.000Z",
    assets: Object.fromEntries(names.map((name) => [name, pair(sha(officialBytes[name]))])),
    consumer_anchor_digest: pair(options.wrongAnchor ? sha("other anchor") : expectedAnchor),
  };
  const downloadAssets = [...names, `${tag}.extra`].map((name, index) => ({
    id: 9281100 + index,
    name,
    bytes: officialBytes[name] ?? Buffer.from("official extra asset"),
  }));
  const releaseAssets = downloadAssets
    .filter(
      ({ name }, index) =>
        options.releaseAssetSet === "extra" ||
        (index < names.length && !(options.releaseAssetSet === "missing" && name === manifestName)),
    )
    .map(({ id, name, bytes }) => {
      const publishedName =
        options.releaseAssetSet === "renamed" && name === manifestName ? renamedManifest : name;
      return {
        id,
        name: publishedName,
        digest: sha(bytes),
        browser_download_url: `https://github.com/unison-ai-product/UT-TDD_AGENT-HARNESS-Pack/releases/download/${tag}/${publishedName}`,
      };
    });
  const release = {
    id: 92811,
    tag_name: tag,
    draft: options.unpublished ?? false,
    prerelease: true,
    published_at: options.unpublished ? null : "2026-12-01T00:00:00.000Z",
    html_url: options.releaseUrl ?? `${releasePrefix}${tag}`,
    body: options.releaseBody ?? `Public release\n\n${publishPointer}\n`,
    assets: releaseAssets,
  };
  const comment = {
    id: 928000001,
    html_url: commentUrl,
    issue_url: "https://api.github.com/repos/unison-ai-product/UT-TDD_AGENT-HARNESS/issues/928",
    body: JSON.stringify(canonicalRecord),
    ...options.commentIdentity,
  };

  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "ut-pack-published-provenance-"));
  const releaseDirectory = join(root, "release");
  const consumerRoot = join(root, "consumer");
  mkdirSync(releaseDirectory);
  mkdirSync(consumerRoot);
  const callerTag = options.callerTag ?? tag;
  const record = structuredClone(canonicalRecord);
  const callerBytes = Object.fromEntries(
    names.map((name) =>
      callerTag === tag
        ? [name, Buffer.from(officialBytes[name])]
        : [name.replace(tag, callerTag), Buffer.from(`caller-only:${name}`)],
    ),
  );
  if (callerTag !== tag) {
    record.tag = callerTag;
    record.release_url = `${releasePrefix}${callerTag}`;
    record.assets = Object.fromEntries(
      Object.entries(callerBytes).map(([name, bytes]) => [name, pair(sha(bytes))]),
    );
    record.consumer_anchor_digest = record.assets[anchorName.replace(tag, callerTag)];
  }
  record.c1_commit = options.callerC1 ?? record.c1_commit;
  const recordPath = join(root, "record.json");
  const evidencePath = join(root, "evidence.json");
  writeFileSync(recordPath, JSON.stringify(record));
  for (const [name, bytes] of Object.entries(callerBytes)) {
    writeFileSync(
      join(releaseDirectory, name),
      options.tamperedLocalAsset === name ? flipLastByte(bytes) : bytes,
    );
  }

  const setupCalls: string[][] = [];
  const events: string[] = [];
  const deps = {
    readPublishedRelease: vi.fn((_requestedTag: string) => {
      events.push("release");
      return release;
    }),
    readPublishedAsset: vi.fn((assetId: number) => {
      events.push(`asset:${assetId}`);
      const asset = downloadAssets.find(({ id }) => id === assetId);
      if (!asset || asset.name === options.unavailableAsset)
        throw new Error("offline-fixture-asset-unavailable");
      return asset.name === options.tamperedDownload
        ? flipLastByte(asset.bytes)
        : Buffer.from(asset.bytes);
    }),
    readPublishComment: vi.fn((_url: string) => {
      events.push("comment");
      if (options.commentUnavailable) throw new Error("offline-fixture-comment-unavailable");
      return comment;
    }),
    spawnSync: vi.fn((_binary: string, args: string[]) => {
      if (!args.includes("setup")) return { status: 0, stdout: "", stderr: "" };
      events.push("setup");
      setupCalls.push(args);
      const anchorIndex = args.indexOf("--expected-consumer-digest");
      const stderr =
        args[anchorIndex + 1] === expectedAnchor
          ? "fixture stops after installer admission"
          : "consumer_runtime_anchor_mismatch";
      return { status: 1, stdout: "", stderr };
    }),
  };
  const argv = [
    "--phase",
    "install",
    "--tag",
    callerTag,
    "--record",
    recordPath,
    "--comment-url",
    options.callerCommentUrl ?? commentUrl,
    "--release-dir",
    releaseDirectory,
    "--consumer-root",
    consumerRoot,
    "--evidence",
    evidencePath,
  ];
  return {
    root,
    officialBytes,
    expectedAnchor,
    record,
    release,
    comment,
    recordPath,
    evidencePath,
    releaseDirectory,
    consumerRoot,
    argv,
    deps,
    setupCalls,
    events,
  };
}

type Fixture = ReturnType<typeof candidateFixture>;

const invalidAssetSets = [
  {
    releaseAssetSet: "missing",
    description: "a missing manifest",
    publishedNames: names.filter((name) => name !== manifestName),
  },
  {
    releaseAssetSet: "extra",
    description: "an extra asset",
    publishedNames: [...names, `${tag}.extra`],
  },
  {
    releaseAssetSet: "renamed",
    description: "a manifest named for a different tag",
    publishedNames: names.map((name) => (name === manifestName ? renamedManifest : name)),
  },
] as const;

function invoke(input: Fixture) {
  try {
    main(input.argv, input.deps);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return error.message;
  }
}

function expectNoSideEffects(input: Fixture) {
  expect(input.deps.spawnSync).not.toHaveBeenCalled();
  expect(readdirSync(input.consumerRoot)).toEqual([]);
  expect(existsSync(input.evidencePath)).toBe(false);
}

describe("AT-DIST-003 published provenance collector", () => {
  it("fixture control keeps the canonical record independent of a C1-only caller edit", () => {
    const c1 = "c".repeat(40);
    const input = candidateFixture({ callerC1: c1 });
    try {
      const canonical = JSON.parse(input.comment.body);
      const copy = JSON.parse(readFileSync(input.recordPath, "utf8"));
      expect(input.release.tag_name).toBe(tag);
      expect(input.release.html_url).toBe(`${releasePrefix}${tag}`);
      expect(input.release.body).toContain(publishPointer);
      expect(input.comment.html_url).toBe(commentUrl);
      expect(canonical.tag).toBe(tag);
      expect(canonical.release_url).toBe(input.release.html_url);
      expect(canonical.c1_commit).toBe("a".repeat(40));
      expect(copy).toEqual({ ...canonical, c1_commit: c1 });
      expect(Object.keys(canonical.assets)).toEqual(names);
      expect(input.release.assets.map(({ id }) => id)).toEqual([
        9281100, 9281101, 9281102, 9281103, 9281104,
      ]);
      for (const { name, digest } of input.release.assets) {
        expect(digest).toBe(sha(input.officialBytes[name]));
        expect(canonical.assets[name]).toEqual(pair(digest));
        expect(sha(readFileSync(join(input.releaseDirectory, name)))).toBe(digest);
      }
      expect(canonical.consumer_anchor_digest).toEqual(pair(input.expectedAnchor));
      expect(input.events).toEqual([]);
    } finally {
      removeTestTree(input.root);
    }
  });

  it("fixture control changes only the selected byte source and records the first setup probe", () => {
    const input = candidateFixture({
      tamperedDownload: installerName,
      tamperedLocalAsset: manifestName,
    });
    try {
      const installer = input.release.assets[2];
      input.deps.readPublishedRelease(tag);
      input.deps.readPublishComment(commentUrl);
      const download = input.deps.readPublishedAsset(installer.id);
      expect(download.subarray(0, -1)).toEqual(input.officialBytes[installerName].subarray(0, -1));
      expect(download.at(-1)).toBe((input.officialBytes[installerName].at(-1) ?? 0) ^ 1);
      expect(sha(readFileSync(join(input.releaseDirectory, installerName)))).toBe(installer.digest);
      expect(input.record.assets[installerName]).toEqual(pair(installer.digest));
      expect(input.deps.readPublishedAsset(input.release.assets[3].id)).toEqual(
        input.officialBytes[manifestName],
      );
      expect(readFileSync(join(input.releaseDirectory, manifestName))).toEqual(
        flipLastByte(input.officialBytes[manifestName]),
      );
      const probe = [
        join(input.releaseDirectory, installerName),
        "setup",
        "--expected-consumer-digest",
        sha("wrong anchor"),
      ];
      input.deps.spawnSync("node", probe);
      expect(input.setupCalls).toEqual([probe]);
      expect(input.events).toEqual([
        "release",
        "comment",
        "asset:9281102",
        "asset:9281103",
        "setup",
      ]);
    } finally {
      removeTestTree(input.root);
    }
  });

  it("fixture control changes the Release asset set independently of the local inputs and downloads", () => {
    for (const { releaseAssetSet, publishedNames } of invalidAssetSets) {
      const input = candidateFixture({ releaseAssetSet });
      try {
        expect(input.release.assets.map(({ name }) => name)).toEqual(publishedNames);
        expect(readdirSync(input.releaseDirectory).sort()).toEqual([...names].sort());
        const copy = JSON.parse(readFileSync(input.recordPath, "utf8"));
        expect(copy).toEqual(JSON.parse(input.comment.body));
        for (const name of names) {
          const local = readFileSync(join(input.releaseDirectory, name));
          expect(copy.assets[name]).toEqual(pair(sha(local)));
        }
        for (const { id, digest } of input.release.assets)
          expect(sha(input.deps.readPublishedAsset(id))).toBe(digest);
        if (releaseAssetSet === "renamed") {
          const renamed = input.release.assets.find(({ name }) => name === renamedManifest);
          expect(renamed?.id).toBe(9281103);
          expect(renamed?.digest).toBe(sha(input.officialBytes[manifestName]));
        }
      } finally {
        removeTestTree(input.root);
      }
    }
  });

  it("admits only the exact published release and downloads all five official assets before the first setup", () => {
    const input = candidateFixture();
    try {
      invoke(input);
      expect(input.deps.readPublishedRelease).toHaveBeenCalledExactlyOnceWith(tag);
      expect(input.deps.readPublishComment).toHaveBeenCalledExactlyOnceWith(commentUrl);
      const firstSetup = input.events.indexOf("setup");
      expect(firstSetup).toBeGreaterThan(input.events.indexOf("comment"));
      const downloadsBeforeSetup = input.events
        .slice(0, firstSetup)
        .filter((event) => event.startsWith("asset:"))
        .sort();
      expect(downloadsBeforeSetup).toEqual([
        "asset:9281100",
        "asset:9281101",
        "asset:9281102",
        "asset:9281103",
        "asset:9281104",
      ]);
      expect(input.deps.readPublishedAsset).toHaveBeenCalledTimes(5);
      const candidateSetup = input.setupCalls.find((args) => {
        const index = args.indexOf("--expected-consumer-digest");
        return index >= 0 && args[index + 1] === input.expectedAnchor;
      });
      expect(candidateSetup?.[0]).toBe(join(input.releaseDirectory, installerName));
      expect(candidateSetup).toContain("--consumer-runtime-release");
    } finally {
      removeTestTree(input.root);
    }
  });

  const rejections: Array<{
    name: string;
    options: FixtureOptions;
    reason?: string;
    readsComment?: boolean;
    readsAsset?: string;
  }> = [
    {
      name: "a caller copy with only C1 changed",
      options: { callerC1: "c".repeat(40) },
      reason: "publish-record-copy-mismatch",
      readsComment: true,
    },
    {
      name: "a self-consistent caller record and assets for a fake exact tag",
      options: { callerTag: "v0.2.0-canary.99" },
      reason: "publish-record-tag-not-exact",
    },
    {
      name: "an explicit canary.2 request whose independent release is for another tag",
      options: { callerTag: "v0.2.0-canary.2" },
      reason: "publish-record-tag-not-exact",
    },
    {
      name: "an exact tag whose release is unpublished",
      options: { unpublished: true },
    },
    {
      name: "an exact tag with a different release URL",
      options: { releaseUrl: `${releasePrefix}v0.2.0-canary.12` },
    },
    {
      name: "an agreeing public record and caller copy with a URL different from the exact Release",
      options: { recordedReleaseUrl: `${releasePrefix}v0.2.0-canary.12` },
      readsComment: true,
    },
    ...invalidAssetSets.map(({ releaseAssetSet, description }) => ({
      name: `a canonical Release with ${description} while the local inputs are valid`,
      options: { releaseAssetSet },
    })),
    {
      name: "a caller URL for a different source issue",
      options: { callerCommentUrl: commentUrl.replace("/issues/928#", "/issues/929#") },
      reason: "publish-record-source-mismatch",
    },
    {
      name: "a missing Release body pointer",
      options: { releaseBody: "Public release" },
      reason: "publish-record-source-unavailable",
    },
    {
      name: "duplicate Release body pointers",
      options: { releaseBody: `${publishPointer}\n${publishPointer}\n` },
      reason: "publish-record-source-unavailable",
    },
    {
      name: "a malformed Release body pointer",
      options: { releaseBody: "publish-record: invalid-url\n" },
      reason: "publish-record-source-unavailable",
    },
    {
      name: "an unfetchable canonical comment",
      options: { commentUnavailable: true },
      reason: "publish-record-source-unavailable",
      readsComment: true,
    },
    {
      name: "a fetched comment with a different issue identity",
      options: {
        commentIdentity: {
          issue_url:
            "https://api.github.com/repos/unison-ai-product/UT-TDD_AGENT-HARNESS/issues/929",
        },
      },
      readsComment: true,
    },
    {
      name: "a fetched comment with a different comment ID",
      options: { commentIdentity: { id: 928000002 } },
      readsComment: true,
    },
    {
      name: "a fetched comment with a different HTML URL",
      options: { commentIdentity: { html_url: `${issueUrl}#issuecomment-928000002` } },
      readsComment: true,
    },
    {
      name: "an official download with one changed byte while its metadata and the local file match",
      options: { tamperedDownload: installerName },
      reason: "publish-release-asset-digest-mismatch",
      readsAsset: installerName,
    },
    {
      name: "a local installer with one changed byte while the official download and metadata match",
      options: { tamperedLocalAsset: installerName },
      reason: "publish-release-asset-digest-mismatch",
      readsAsset: installerName,
    },
    {
      name: "an unavailable official asset",
      options: { unavailableAsset: manifestName },
      reason: "publish-release-asset-digest-unavailable",
      readsAsset: manifestName,
    },
    {
      name: "a substituted local consumer-runtime manifest",
      options: { tamperedLocalAsset: manifestName },
      reason: "publish-release-asset-digest-mismatch",
      readsAsset: manifestName,
    },
    {
      name: "a matching anchor pair that differs from the official anchor asset despite five valid asset pairs",
      options: { wrongAnchor: true },
      readsComment: true,
      readsAsset: anchorName,
    },
  ];

  for (const { name, options, reason, readsComment, readsAsset } of rejections) {
    it(`rejects ${name} before setup or evidence writes`, () => {
      const input = candidateFixture(options);
      try {
        const actualReason = invoke(input);
        expect(input.deps.readPublishedRelease).toHaveBeenCalledExactlyOnceWith(
          options.callerTag ?? tag,
        );
        if (readsComment)
          expect(input.deps.readPublishComment).toHaveBeenCalledExactlyOnceWith(commentUrl);
        if (readsAsset)
          expect(input.deps.readPublishedAsset).toHaveBeenCalledWith(
            input.release.assets.find(({ name }) => name === readsAsset)?.id,
          );
        if (reason) expect(actualReason).toBe(reason);
        else expect(actualReason).toBeDefined();
        expectNoSideEffects(input);
      } finally {
        removeTestTree(input.root);
      }
    });
  }
});
