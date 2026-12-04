import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const packApi = "https://api.github.com/repos/unison-ai-product/UT-TDD_AGENT-HARNESS-Pack";
const sourceApi = "https://api.github.com/repos/unison-ai-product/UT-TDD_AGENT-HARNESS";
const tagPattern = /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)-canary\.(?:0|[1-9]\d*)$/;
const commentPattern = /^https:\/\/github\.com\/unison-ai-product\/UT-TDD_AGENT-HARNESS\/issues\/([1-9]\d*)#issuecomment-([1-9]\d*)$/;
// GitHub release assets are limited to 2 GiB; cap capture at that service limit.
const maxBytes = 2 * 1024 * 1024 * 1024;
const defaultRead = (kind, value) =>
  createRequire(import.meta.url)("./pack-canary-acceptance.mjs").readPublicWorker(kind, value);

export function readPublishedRelease(tag, read = defaultRead) {
  if (typeof tag !== "string" || (!tagPattern.test(tag) || tag === "v0.0.0-canary.0")) throw new Error("invalid-tag");
  return read("release", tag);
}
export function readPublishComment(url, read = defaultRead) {
  const match = typeof url === "string" && commentPattern.exec(url);
  if (!match || (!Number.isSafeInteger(Number(match[1])) || !Number.isSafeInteger(Number(match[2])))) throw new Error("invalid-comment-url");
  return read("comment", url);
}
export function readPublishedAsset(id, read = defaultRead) {
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error("invalid-asset-id");
  return read("asset", id);
}

async function readResponse(response) {
  if (!response.ok) throw new Error("http-failure");
  const length = Number(response.headers.get("content-length"));
  if (Number.isFinite(length) && length > maxBytes) throw new Error("response-too-large");
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > maxBytes) throw new Error("response-too-large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

async function get(url, accept = "application/vnd.github+json") {
  const response = await fetch(url, {
    headers: { Accept: accept, "User-Agent": "UT-TDD-public-acceptance" },
    redirect: "error",
    signal: AbortSignal.timeout(150_000),
  });
  return readResponse(response);
}
export async function resolvePublishedAsset(id, fetchImpl = fetch) {
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error("invalid-asset-id");
  const apiUrl = packApi + "/releases/assets/" + id;
  const response = await fetchImpl(apiUrl, {
    headers: { Accept: "application/octet-stream", "User-Agent": "UT-TDD-public-acceptance", "Cache-Control": "no-cache" },
    redirect: "manual", signal: AbortSignal.timeout(150_000),
  });
  let bytes;
  if (response.status === 302) {
    const location = new URL(response.headers.get("location"));
    if (location.origin !== "https://release-assets.githubusercontent.com" || location.username || location.password)
      throw new Error("asset-redirect-invalid");
    const redirected = await fetchImpl(location.href, {
      headers: { Accept: "application/octet-stream", "User-Agent": "UT-TDD-public-acceptance" },
      redirect: "error",
      signal: AbortSignal.timeout(150_000),
    });
    bytes = await readResponse(redirected);
  } else if (response.status === 200) {
    bytes = await readResponse(response);
    // GitHub metadata is a small JSON object; avoid decoding large binary assets.
    let metadata;
    if (bytes.length <= 1024 * 1024 && bytes[0] === 0x7b) {
      try {
        metadata = JSON.parse(bytes.toString("utf8"));
      } catch {
        // Non-JSON asset bytes are valid here.
      }
    }
    if (metadata?.id === id && metadata?.url === apiUrl &&
        typeof metadata?.browser_download_url === "string") {
      throw new Error("asset-metadata-response");
    }
  } else {
    throw new Error("asset-http-failure");
  }
  if (!bytes.length) throw new Error("asset-empty");
  return bytes;
}
async function worker(kind, value) {
  if (kind === "release" && tagPattern.test(value) && value !== "v0.0.0-canary.0") return get(packApi + "/releases/tags/" + encodeURIComponent(value));
  if (kind === "comment") {
    const match = commentPattern.exec(value);
    if (!match || (!Number.isSafeInteger(Number(match[1])) || !Number.isSafeInteger(Number(match[2])))) throw new Error("invalid-comment-url");
    const bytes = await get(sourceApi + "/issues/comments/" + match[2]);
    const comment = JSON.parse(bytes.toString("utf8"));
    if (comment.id !== Number(match[2]) || comment.html_url !== value) throw new Error("comment-identity-mismatch");
    return bytes;
  }
  if (kind === "asset" && /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value))) {
    return resolvePublishedAsset(Number(value));
  }
  throw new Error("invalid-request");
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv[2] === "--public-read-worker") {
  worker(process.argv[3], process.argv[4]).then((bytes) => process.stdout.write(bytes)).catch(() => { process.exitCode = 1; });
}
