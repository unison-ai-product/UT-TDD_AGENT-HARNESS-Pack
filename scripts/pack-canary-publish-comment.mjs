/** Compare the authoritative public comment with the caller's record copy. No I/O. */
import { isDeepStrictEqual } from "node:util";

const LEGACY_TAG = "v0.2.0-canary.7";
const mismatch = () => new Error("publish-record-copy-mismatch");

function parseJsonRecord(text) {
  try {
    return JSON.parse(text);
  } catch {
    throw mismatch();
  }
}

// Only top-level fenced blocks are candidates. Quoted and indented fences are not record sources.
function scanMarkdown(body) {
  const visible = [];
  const jsonFences = [];
  let fence;
  for (const line of body.split(/\r?\n/)) {
    if (fence) {
      const closing = /^( {0,3})(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (closing && closing[2][0] === fence.marker[0] && closing[2].length >= fence.marker.length) {
        if (fence.json) jsonFences.push(fence.lines.join("\n"));
        fence = undefined;
      } else fence.lines.push(line);
      continue;
    }
    const opening = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(line);
    if (opening) {
      if (opening[2][0] === "`" && opening[3].includes("`")) throw mismatch();
      fence = {
        marker: opening[2],
        json: opening[1] === "" && opening[2] === "```" && opening[3].trim() === "json",
        lines: [],
      };
      continue;
    }
    visible.push(line);
  }
  if (fence) throw mismatch();
  return { visible, jsonFences };
}

function modernRecord(body) {
  if (body.trimStart().startsWith("{")) return parseJsonRecord(body);
  const { jsonFences } = scanMarkdown(body);
  if (jsonFences.length !== 1) throw mismatch();
  return parseJsonRecord(jsonFences[0]);
}

function uniqueMatch(body, pattern) {
  const matches = [...body.matchAll(pattern)];
  if (matches.length !== 1) throw mismatch();
  return matches[0];
}

function legacyRecord(body) {
  const { visible } = scanMarkdown(body);
  const lists = visible.join("\n");
  const tag = uniqueMatch(lists, /^- tag: `([^`]+)` \(exact\)\s*$/gm)[1];
  const release_url = uniqueMatch(lists, /^- Release: (\S+)\s*$/gm)[1];
  const c1_commit = uniqueMatch(lists, /^- C1 \(artifactSourceCommit\): `([^`]+)`\s*$/gm)[1];
  const c2_commit = uniqueMatch(lists, /^- C2 \(release commit、tag が指す先\): `([^`]+)`\s*$/gm)[1];
  const metadata = uniqueMatch(lists, /^- 記録者: (.+?) \/ 記録日時: (\S+)\s*$/gm);
  const names = [
    `${LEGACY_TAG}.tar.gz`,
    `${LEGACY_TAG}.tar.gz.sha256`,
    `${LEGACY_TAG}.ut-tdd.mjs`,
    `${LEGACY_TAG}.consumer-runtime.json`,
    `${LEGACY_TAG}.consumer.sha256`,
    "consumer_anchor_digest",
  ];
  const header = "| 値 | producer stdout 値 | 独立再計算値 | 一致 |";
  const headers = visible.flatMap((line, index) => line === header ? [index] : []);
  if (headers.length !== 1) throw mismatch();
  const start = headers[0];
  if (visible[start + 1] !== "|---|---|---|---|") throw mismatch();
  const rows = [];
  for (let i = start + 2; i < visible.length && visible[i].startsWith("|"); i++) {
    const match = /^\|\s*([^|]+?)\s*\|\s*(sha256:[a-f0-9]{64})\s*\|\s*(sha256:[a-f0-9]{64})\s*\|\s*✓\s*\|\s*$/.exec(visible[i]);
    if (!match) throw mismatch();
    rows.push([match[1].trim(), match[2], match[3]]);
  }
  if (rows.length !== names.length || new Set(rows.map((row) => row[0])).size !== names.length)
    throw mismatch();
  const pairs = new Map(rows.map((row) => [row[0], {
    producer_sha256: row[1], independent_sha256: row[2],
  }]));
  if (names.some((name) => !pairs.has(name))) throw mismatch();
  return {
    tag, release_url, c1_commit, c2_commit,
    recorded_by: metadata[1], recorded_at: metadata[2],
    assets: Object.fromEntries(names.slice(0, -1).map((name) => [name, pairs.get(name)])),
    consumer_anchor_digest: pairs.get("consumer_anchor_digest"),
  };
}

/** The caller validates comment identity and the record schema separately. */
export function verifyPublishCommentRecord({ body, record, tag }) {
  if (typeof body !== "string" || !record || typeof record !== "object" || Array.isArray(record) ||
      typeof tag !== "string" || record.tag !== tag)
    throw mismatch();
  const published = tag === LEGACY_TAG ? legacyRecord(body) : modernRecord(body);
  if (!isDeepStrictEqual(published, record)) throw mismatch();
  return published;
}
