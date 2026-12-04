import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { verifyPublishCommentRecord } from "./pack-canary-publish-comment.mjs";
import {
  readPublishedAsset,
  readPublishedRelease,
  readPublishComment,
} from "./pack-canary-public-read.mjs";

const releasePrefix = "https://github.com/unison-ai-product/UT-TDD_AGENT-HARNESS-Pack/releases/tag/";
const commentPattern = /^https:\/\/github\.com\/unison-ai-product\/UT-TDD_AGENT-HARNESS\/issues\/([1-9]\d*)#issuecomment-([1-9]\d*)$/;
const legacyTag = "v0.2.0-canary.7";
const legacyComment = "https://github.com/unison-ai-product/UT-TDD_AGENT-HARNESS/issues/946#issuecomment-6077458038";
const fail = (reason) => { throw new Error(reason); };
const hash = (bytes) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

function validateRelease(release, tag, assetNames) {
  if (!release || release.tag_name !== tag) fail("publish-record-tag-not-exact");
  if (release.draft !== false || typeof release.published_at !== "string" ||
      !Number.isFinite(Date.parse(release.published_at)) || release.html_url !== `${releasePrefix}${tag}`)
    fail("publish-release-not-exact");
  if (!Array.isArray(release.assets) || release.assets.length !== assetNames.length ||
      release.assets.some((asset) => !asset || typeof asset !== "object") ||
      new Set(release.assets.map((a) => a.name)).size !== assetNames.length ||
      assetNames.some((name) => !release.assets.some((a) => a.name === name)))
    fail("publish-release-asset-set-not-exact");
  const ids = release.assets.map((asset) => asset.id);
  if (ids.some((id) => !Number.isSafeInteger(id) || id <= 0) || new Set(ids).size !== ids.length)
    fail("publish-release-asset-set-not-exact");
  for (const asset of release.assets) {
    if (asset.browser_download_url !== `https://github.com/unison-ai-product/UT-TDD_AGENT-HARNESS-Pack/releases/download/${tag}/${asset.name}`)
      fail("publish-release-asset-set-not-exact");
  }
}

function commentSource(release, tag, commentUrl) {
  const pointers = typeof release.body === "string"
    ? release.body.split(/\r?\n/).filter((line) => /^publish-record:/.test(line)) : [];
  let source;
  if (tag === legacyTag) {
    source = legacyComment;
    if (pointers.length > 1 || (pointers.length === 1 && pointers[0] !== `publish-record: ${source}`))
      fail("publish-record-source-unavailable");
  } else {
    if (pointers.length !== 1) fail("publish-record-source-unavailable");
    const match = /^publish-record: (\S+)$/.exec(pointers[0]);
    if (!match || !commentPattern.test(match[1])) fail("publish-record-source-unavailable");
    source = match[1];
  }
  if (source !== commentUrl) fail("publish-record-source-mismatch");
  const location = commentPattern.exec(source);
  if (!location || !Number.isSafeInteger(Number(location[2]))) fail("publish-record-source-unavailable");
  return { source, location };
}

function fetchComment(readComment, source, location) {
  let comment;
  try { comment = readComment(source); } catch { fail("publish-record-source-unavailable"); }
  if (!comment || comment.id !== Number(location[2]) || comment.html_url !== source ||
      comment.issue_url !== `https://api.github.com/repos/unison-ai-product/UT-TDD_AGENT-HARNESS/issues/${location[1]}`)
    fail("publish-record-source-mismatch");
  return comment;
}

/** Synchronously bind the caller copy and local files to independently fetched public bytes. */
export function verifyPublishedInputs({ tag, commentUrl, recordValue, releaseDir, assetNames, parseRecord, checkReleaseDirectory, readers = {} }) {
  const readRelease = readers.readPublishedRelease ?? ((tag) => readPublishedRelease(tag, readers.publicRead));
  const readComment = readers.readPublishComment ?? ((url) => readPublishComment(url, readers.publicRead));
  const readAsset = readers.readPublishedAsset ?? ((id) => readPublishedAsset(id, readers.publicRead));
  let release;
  try { release = readRelease(tag); } catch { fail("publish-release-unavailable"); }
  validateRelease(release, tag, assetNames);
  const { source, location } = commentSource(release, tag, commentUrl);
  const comment = fetchComment(readComment, source, location);
  verifyPublishCommentRecord({ body: comment.body, record: recordValue, tag });
  const record = parseRecord(recordValue, commentUrl, { expectedTag: tag });
  const directory = checkReleaseDirectory(releaseDir, assetNames);
  const actualDigests = {};
  for (const name of assetNames) {
    const asset = release.assets.find((item) => item.name === name);
    let bytes;
    try { bytes = readAsset(asset.id); } catch { fail("publish-release-asset-digest-unavailable"); }
    if (!Buffer.isBuffer(bytes) && !(bytes instanceof Uint8Array)) fail("publish-release-asset-digest-unavailable");
    const digest = hash(bytes);
    if ((asset.digest != null && digest !== asset.digest) || digest !== record.assetDigests[name] ||
        digest !== hash(readFileSync(join(directory, name)))) fail("publish-release-asset-digest-mismatch");
    actualDigests[name] = digest;
  }
  if (actualDigests[`${tag}.consumer.sha256`] !== record.consumerAnchorDigest)
    fail("publish-release-asset-digest-mismatch");
  return { record, directory, actualDigests };
}
