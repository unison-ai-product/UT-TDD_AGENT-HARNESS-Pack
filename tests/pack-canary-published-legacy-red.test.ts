import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import publishComment from "./fixtures/pack-canary-7-publish-comment.json" with { type: "json" };
import { removeTestTree } from "./support/temp-tree.ts";

const tag = "v0.2.0-canary.7";
const releaseBase = "https://github.com/unison-ai-product/UT-TDD_AGENT-HARNESS-Pack/releases";
const releaseUrl = `${releaseBase}/tag/${tag}`;
const commentId = 6077458038;
const commentUrl = `https://github.com/unison-ai-product/UT-TDD_AGENT-HARNESS/issues/946#issuecomment-${commentId}`;
const runnerPath = "../scripts/pack-canary-acceptance.mjs";
const { main } = (await import(runnerPath)) as {
  main(argv: string[], deps: Record<string, unknown>): unknown;
};

const commentBody = publishComment.body;

const digestPair = (hex: string) => ({
  producer_sha256: `sha256:${hex}`,
  independent_sha256: `sha256:${hex}`,
});
const assetPairs = {
  [`${tag}.tar.gz`]: digestPair("52d30abd4a0c86ce0ffea63b061525a0555c5dc368110e62ac05016df23fda52"),
  [`${tag}.tar.gz.sha256`]: digestPair(
    "51ac74566b1f9565e9c4582dd4c8c443b5d666365e7a8e15fe96c94c56f59801",
  ),
  [`${tag}.ut-tdd.mjs`]: digestPair(
    "1a7822cac14d698a2e1c68412bfda811035f6aa27b13cbed53cee4beece7d97a",
  ),
  [`${tag}.consumer-runtime.json`]: digestPair(
    "cc2000474f30b4e779b23447627483060886f5309f7d3c999219c5fac6c324e7",
  ),
  [`${tag}.consumer.sha256`]: digestPair(
    "bb00b13e38d5ac978f8e65e8091fa578aa1de4a3e981f67032c79bd54e8cd019",
  ),
};
const recordCopy = {
  tag,
  release_url: releaseUrl,
  c1_commit: "ee693cc78b2000c3a91ec72d7e851a2a9fa2501f",
  c2_commit: "97384dd706095f166bd6396d7691a97f62a2a389",
  recorded_by: "Claude control lane (Opus)",
  recorded_at: "2026-10-09T08:37:38Z",
  assets: assetPairs,
  consumer_anchor_digest: digestPair(
    "bb00b13e38d5ac978f8e65e8091fa578aa1de4a3e981f67032c79bd54e8cd019",
  ),
};
const release = {
  id: 946000,
  tag_name: tag,
  draft: false,
  prerelease: true,
  published_at: recordCopy.recorded_at,
  html_url: releaseUrl,
  body: "Canary 7",
  assets: Object.entries(assetPairs).map(([name, pair], index) => ({
    id: 946001 + index,
    name,
    digest: pair.independent_sha256,
    browser_download_url: `${releaseBase}/download/${tag}/${name}`,
  })),
};

describe("AT-DIST-003 historical canary.7 provenance", () => {
  it("binds the historical fixture to #946 and preserves the five published digest pairs", () => {
    expect(commentUrl).toBe(
      "https://github.com/unison-ai-product/UT-TDD_AGENT-HARNESS/issues/946#issuecomment-6077458038",
    );
    expect(publishComment.id).toBe(commentId);
    expect(publishComment.html_url).toBe(commentUrl);
    expect(createHash("sha256").update(commentBody, "utf8").digest("hex")).toBe(
      "1a173ff869c932edca17766f2675be9c1b0e94d02387220dbde173de67319be5",
    );
    expect(release.body).not.toContain("publish-record:");
    expect(release.assets).toHaveLength(5);
    expect(commentBody).toContain(`- C1 (artifactSourceCommit): \`${recordCopy.c1_commit}\``);
    expect(commentBody).toContain(
      `- C2 (release commit、tag が指す先): \`${recordCopy.c2_commit}\``,
    );
    for (const [name, pair] of [
      ...Object.entries(recordCopy.assets),
      ["consumer_anchor_digest", recordCopy.consumer_anchor_digest] as const,
    ]) {
      expect(commentBody).toContain(
        `| ${name} | ${pair.producer_sha256} | ${pair.independent_sha256} | ✓ |`,
      );
    }
    const anchorFiles = [`${tag}.ut-tdd.mjs`, `${tag}.consumer-runtime.json`] as const;
    const anchorBytes = anchorFiles
      .map((name) => `${assetPairs[name].independent_sha256.slice("sha256:".length)}  ${name}\n`)
      .join("");
    const digest = createHash("sha256").update(anchorBytes).digest("hex");
    expect(recordCopy.consumer_anchor_digest).toEqual(digestPair(digest));
    expect(recordCopy.assets[`${tag}.consumer.sha256`]).toEqual(digestPair(digest));
  });

  it.each([
    {
      label: "accepts the historical copy up to the asset download",
      reason: "publish-release-asset-digest-unavailable",
    },
    {
      label: "rejects a changed C1 in the historical copy",
      reason: "publish-record-copy-mismatch",
    },
    {
      label: "rejects a different historical comment locator",
      reason: "publish-record-source-mismatch",
    },
  ])("$label", ({ reason }) => {
    const root = mkdtempSync(join(realpathSync.native(tmpdir()), "ut-pack-legacy-provenance-"));
    try {
      const releaseDir = join(root, "release");
      const consumerRoot = join(root, "consumer");
      const recordPath = join(root, "record.json");
      const evidencePath = join(root, "evidence.json");
      mkdirSync(releaseDir);
      mkdirSync(consumerRoot);
      // Reserve the exact local filenames. The published bytes are unavailable in this test.
      for (const { name } of release.assets) writeFileSync(join(releaseDir, name), "");
      const copy =
        reason === "publish-record-copy-mismatch"
          ? { ...recordCopy, c1_commit: "a".repeat(40) }
          : recordCopy;
      writeFileSync(recordPath, JSON.stringify(copy));
      const requestedComment =
        reason === "publish-record-source-mismatch"
          ? commentUrl.replace(String(commentId), String(commentId + 1))
          : commentUrl;
      const readPublishedRelease = vi.fn(() => release);
      const readPublishComment = vi.fn(() => publishComment);
      const readPublishedAsset = vi.fn((_id: number) => {
        throw new Error("historical public asset bytes unavailable in offline fixture");
      });
      const spawnSync = vi.fn();

      expect(() =>
        main(
          [
            "--phase",
            "install",
            "--tag",
            tag,
            "--record",
            recordPath,
            "--comment-url",
            requestedComment,
            "--release-dir",
            releaseDir,
            "--consumer-root",
            consumerRoot,
            "--evidence",
            evidencePath,
          ],
          { readPublishedRelease, readPublishComment, readPublishedAsset, spawnSync },
        ),
      ).toThrow(new Error(reason));
      expect(readPublishedRelease).toHaveBeenCalledWith(tag);
      if (reason !== "publish-record-source-mismatch") {
        expect(readPublishComment).toHaveBeenCalledWith(commentUrl);
      }
      if (reason === "publish-release-asset-digest-unavailable") {
        expect(readPublishedAsset.mock.calls.length).toBeGreaterThan(0);
        for (const [id] of readPublishedAsset.mock.calls) {
          expect(release.assets.map((asset) => asset.id)).toContain(id);
        }
      }
      expect(spawnSync).not.toHaveBeenCalled();
      expect(readdirSync(consumerRoot)).toEqual([]);
      expect(existsSync(evidencePath)).toBe(false);
    } finally {
      removeTestTree(root);
    }
  });
});
