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
import { beforeAll, describe, expect, it, vi } from "vitest";
import publication from "./fixtures/pack-canary-11-publication.json" with { type: "json" };
import recordCopy from "./fixtures/pack-canary-11-publish-record.json" with { type: "json" };
import { removeTestTree } from "./support/temp-tree.ts";

const tag = "v0.2.0-canary.11";
const commentUrl =
  "https://github.com/unison-ai-product/UT-TDD_AGENT-HARNESS/issues/418#issuecomment-7332284873";
const releaseUrl =
  "https://github.com/unison-ai-product/UT-TDD_AGENT-HARNESS-Pack/releases/tag/v0.2.0-canary.11";
const assetIds = [820187977, 820187978, 820187981, 820187982, 820187984];
const { comment, release } = publication;
const c1 = "06277f62d48131735e822959ec692c03f76bff96";
const changedC1 = "a".repeat(40);
const copy = Buffer.from(recordCopy.raw, "utf8");
const sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const runnerPath = "../scripts/pack-canary-acceptance.mjs";
const { main } = (await import(runnerPath)) as {
  main: (argv: string[], dependencies: Record<string, unknown>) => void;
};

function invokeInstall(source = comment) {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "ut-pack-fenced-provenance-"));
  try {
    const releaseDir = join(root, "release");
    const consumerRoot = join(root, "consumer");
    const recordPath = join(root, "record.json");
    const evidencePath = join(root, "evidence.json");
    mkdirSync(releaseDir);
    mkdirSync(consumerRoot);
    // Reserve names only. This offline case intentionally cannot obtain the published bytes.
    for (const { name } of release.assets) writeFileSync(join(releaseDir, name), "");
    writeFileSync(recordPath, copy);
    const readPublishedRelease = vi.fn(() => release);
    const readPublishComment = vi.fn(() => source);
    const readPublishedAsset = vi.fn((_id: number) => {
      throw new Error("public asset bytes intentionally unavailable in this offline fixture");
    });
    const spawnSync = vi.fn();
    let failure: unknown;
    try {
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
        { readPublishedRelease, readPublishComment, readPublishedAsset, spawnSync },
      );
    } catch (error) {
      failure = error;
    }
    return {
      failure,
      readPublishedRelease,
      readPublishComment,
      readPublishedAsset,
      spawnSync,
      consumerEntries: readdirSync(consumerRoot),
      hasEvidence: existsSync(evidencePath),
    };
  } finally {
    removeTestTree(root);
  }
}

describe("AT-DIST-003 published canary.11 Markdown record", () => {
  let observed: ReturnType<typeof invokeInstall>;
  let changed: ReturnType<typeof invokeInstall>;
  const copyText = copy.toString("utf8");
  const changedFence = copyText.replace(c1, changedC1);
  const changedComment = { ...comment, body: comment.body.replace(copyText, changedFence) };
  beforeAll(() => {
    observed = invokeInstall();
    changed = invokeInstall(changedComment);
  });

  it("preserves the captured source body and the independently supplied raw copy", () => {
    expect(comment.id).toBe(7332284873);
    expect(comment.html_url).toBe(commentUrl);
    expect(comment.issue_url).toBe(
      "https://api.github.com/repos/unison-ai-product/UT-TDD_AGENT-HARNESS/issues/418",
    );
    expect(sha(comment.body)).toBe(
      "de4e320b891d2494501ac91fee16411f624b7fa55c475cfb091708803683dfda",
    );
    expect(copy.byteLength).toBe(1875);
    expect(sha(copy)).toBe("62f2e9e63bf0bf14fe77d020bfe09c9e1e1feffb653f0c8e4b6bb0127ae1c10e");
    expect(comment.body).toContain(`\n\`\`\`json\n${copyText}\`\`\``);
    const record = JSON.parse(copyText);
    expect(record.tag).toBe(tag);
    expect(record.release_url).toBe(releaseUrl);
    expect(record.c1_commit).toBe(c1);
    expect(JSON.parse(changedFence)).toEqual({ ...record, c1_commit: changedC1 });
    expect(changedComment.body).toContain(changedFence);
    expect(changedComment.body.replace(changedFence, copyText)).toBe(comment.body);
    expect(changedComment.body).toContain(c1);
    expect(record.c2_commit).toBe("b68b36c8679f686a4e5ba4a1d98fe48dec25bc70");
    expect(release.id).toBe(465714317);
    expect(release.tag_name).toBe(tag);
    expect(release.html_url).toBe(releaseUrl);
    expect(release.body.split("\n").filter((line) => line.startsWith("publish-record:"))).toEqual([
      `publish-record: ${commentUrl}`,
    ]);
    expect(release.assets.map(({ id }) => id).sort()).toEqual(assetIds);
    expect(Object.keys(record.assets).sort()).toEqual(
      release.assets.map(({ name }) => name).sort(),
    );
    expect(record.consumer_anchor_digest).toEqual(record.assets[`${tag}.consumer.sha256`]);
    for (const { name, digest } of release.assets) {
      expect(record.assets[name]).toEqual({ producer_sha256: digest, independent_sha256: digest });
    }
  });

  it("leaves the consumer and evidence untouched while provenance is incomplete", () => {
    for (const probe of [observed, changed]) {
      expect(probe.spawnSync).not.toHaveBeenCalled();
      expect(probe.consumerEntries).toEqual([]);
      expect(probe.hasEvidence).toBe(false);
    }
    expect(changed.readPublishedAsset).not.toHaveBeenCalled();
  });

  it("matches the fenced record and then rejects unavailable public asset bytes", () => {
    expect(observed.failure).toEqual(new Error("publish-release-asset-digest-unavailable"));
    expect(observed.readPublishedRelease).toHaveBeenCalledExactlyOnceWith(tag);
    expect(observed.readPublishComment).toHaveBeenCalledExactlyOnceWith(commentUrl);
    expect(observed.readPublishedAsset.mock.calls.length).toBeGreaterThan(0);
    expect(observed.readPublishComment.mock.invocationCallOrder[0]).toBeLessThan(
      observed.readPublishedAsset.mock.invocationCallOrder[0],
    );
    for (const [id] of observed.readPublishedAsset.mock.calls) expect(assetIds).toContain(id);
  });

  it("rejects a changed C1 inside the fence even when the matching prose is unchanged", () => {
    expect(changed.failure).toEqual(new Error("publish-record-copy-mismatch"));
    expect(changed.readPublishedRelease).toHaveBeenCalledExactlyOnceWith(tag);
    expect(changed.readPublishComment).toHaveBeenCalledExactlyOnceWith(commentUrl);
  });
});
