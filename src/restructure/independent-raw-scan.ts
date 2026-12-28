import type { MoveEntry } from "./independent-check-types.ts";

/** 移動元の full relative path の残存 (path 境界で区切られた出現) 1 件。 */
export interface RawHit {
  offset: number;
  end: number;
  text: string;
  /** どの移動の `from` に当たったか (移動表の index)。 */
  move: number;
  /** 絶対 path の綴りのとき、old path の直前までの token。 */
  absolutePrefix?: string;
  /** Known-host URL has a candidate old path but cannot be classified from its structure. */
  urlUnresolved?: boolean;
}

const isWord = (c: number | undefined): boolean =>
  c !== undefined &&
  ((c >= 0x30 && c <= 0x39) ||
    (c >= 0x41 && c <= 0x5a) ||
    (c >= 0x61 && c <= 0x7a) ||
    c === 0x5f ||
    c === 0x2d);
const isPathByte = (c: number | undefined): boolean => isWord(c) || c === 0x2e || c === 0x2f;

/** 直後の境界。dir の移動は `/` に続く子孫を含み、それ以外は path の要素の途中を拒む。 */
function afterBoundary(bytes: Buffer, at: number, kind: MoveEntry["kind"]): boolean {
  const c = bytes[at];
  if (c === undefined) return true;
  if (c === 0x2f) return kind === "dir";
  if (c === 0x2e) return !isWord(bytes[at + 1]);
  return !isWord(c);
}

/** URL の例外判定に使う、この repo の固定 identity。 */
export interface UrlPolicy {
  slugs: ReadonlySet<string>;
}

/** policy が空の直接呼出しも、契約で定めた source repo identity に fail-close する。 */
export const FAIL_CLOSED_URLS: UrlPolicy = { slugs: new Set() };

const REPOSITORY_SLUG = "unison-ai-product/ut-tdd_agent-harness";
const DEFAULT_REPOSITORY_SLUGS = new Set([REPOSITORY_SLUG]);
const URL_ROUTE = /^(?:blob|tree|raw|blame|commits)$/i;
const GITHUB_HOSTS = new Set(["github.com", "www.github.com", "raw.githubusercontent.com"]);

type UrlClassification = "path" | "pinned" | "foreign" | "unresolved" | "non_path" | "other";

function urlPrefix(bytes: Buffer, at: number): string | undefined {
  let start = at;
  while (start > 0) {
    const c = bytes[start - 1];
    if (
      c === 0x20 ||
      c === 0x09 ||
      c === 0x0a ||
      c === 0x0d ||
      c === 0x22 ||
      c === 0x27 ||
      c === 0x28 ||
      c === 0x29 ||
      c === 0x3c ||
      c === 0x3e ||
      c === 0x2c
    )
      break;
    start -= 1;
  }
  const token = bytes.subarray(start, at).toString("utf8");
  const starts = [...token.matchAll(/https?:\/\//gi)];
  const last = starts.at(-1)?.index;
  return last === undefined ? undefined : token.slice(last);
}

/** URL を分類し、foreign / exact full-SHA pinned / mutable / unresolved を返す。 */
function classifyUrl(prefix: string | undefined, policy: UrlPolicy): UrlClassification {
  if (prefix === undefined) return "other";
  if (/[?#]/.test(prefix)) return "non_path";
  const m = /^https?:\/\/([^/?#]+)(\/[^?#]*)?$/i.exec(prefix);
  if (!m)
    return /^(?:https?:\/\/)?(?:www\.)?(?:github\.com|raw\.githubusercontent\.com)(?:\/|$)/i.test(
      prefix,
    )
      ? "unresolved"
      : "other";
  const authority = m[1];
  const hostPort = authority.slice(authority.lastIndexOf("@") + 1);
  const hostMatch = /^([^:]+)/.exec(hostPort);
  if (!hostMatch) return "other";
  const rawHost = hostMatch[1].toLowerCase();
  const host = rawHost.replace(/\.$/, "");
  if (!GITHUB_HOSTS.has(host)) return "other";
  const segments = m[2]?.slice(1).split("/") ?? [];
  const owner = segments[0];
  const repository = segments[1]?.replace(/\.git$/i, "");
  if (
    !owner ||
    !repository ||
    !/^[A-Za-z0-9_.-]+$/.test(owner) ||
    !/^[A-Za-z0-9_.-]+$/.test(repository)
  )
    return "unresolved";
  const slug = `${owner}/${repository}`.toLowerCase();
  const knownSlugs = policy.slugs.size > 0 ? policy.slugs : DEFAULT_REPOSITORY_SLUGS;
  if (![...knownSlugs].some((candidate) => candidate.toLowerCase() === slug)) return "foreign";

  if (authority.includes("@") || hostPort.length !== hostMatch[1].length || rawHost !== host)
    return "unresolved";
  let ref: string | undefined;
  if (host === "raw.githubusercontent.com") {
    ref = segments[2];
  } else {
    const route = segments[2];
    if (!route || !URL_ROUTE.test(route)) return "unresolved";
    ref = segments[3];
  }
  if (ref === undefined || ref.length === 0) return "unresolved";
  return /^[0-9a-f]{40}$/i.test(ref) ? "pinned" : "path";
}

function tokenStart(bytes: Buffer, at: number): number {
  let start = at;
  while (start > 0) {
    const c = bytes[start - 1];
    if (!(isPathByte(c) || c === 0x3a || c === 0x40 || c === 0x5c)) break;
    start -= 1;
  }
  return start;
}

function isAbsoluteToken(token: string): boolean {
  return token.startsWith("/") || /^[A-Za-z]:[\\/]/.test(token);
}

/**
 * 直前の判定。`undefined` は hit でない。`""` は相対の hit、非空は絶対 path の綴りの
 * (old path の直前までの) token。`/` が直前にある出現は、より長い path の suffix として数えない。
 */
function beforeKind(bytes: Buffer, at: number): string | undefined {
  const c = bytes[at - 1];
  if (at === 0 || (!isPathByte(c) && c !== 0x5c)) return "";
  if (c !== 0x2f) return undefined;
  if (bytes[at - 2] === 0x2e && !isPathByte(bytes[at - 3]) && bytes[at - 3] !== 0x5c) return "";
  const token = bytes.subarray(tokenStart(bytes, at), at).toString("utf8");
  if (isAbsoluteToken(token)) return token;
  return /^https?:\/\//i.test(token) ? "" : undefined;
}

function spanEnd(bytes: Buffer, from: number, minimum: number): number {
  let end = from;
  while (end < bytes.length && isPathByte(bytes[end])) end += 1;
  while (end > minimum && bytes[end - 1] === 0x2e) end -= 1;
  return end;
}

/** blob bytes を読み、移動元の full relative path の出現を path 境界つきで列挙する。 */
export function scanOldPaths(
  bytes: Buffer,
  moves: readonly MoveEntry[],
  policy: UrlPolicy = FAIL_CLOSED_URLS,
): RawHit[] {
  const hits = new Map<number, RawHit>();
  moves.forEach((move, index) => {
    const needle = Buffer.from(move.from, "utf8");
    if (needle.length === 0) return;
    let cursor = bytes.indexOf(needle);
    while (cursor >= 0) {
      const found = cursor;
      cursor = bytes.indexOf(needle, found + 1);
      if (!afterBoundary(bytes, found + needle.length, move.kind)) continue;
      const before = beforeKind(bytes, found);
      if (before === undefined) continue;
      const url = classifyUrl(urlPrefix(bytes, found), policy);
      if (url === "pinned" || url === "foreign" || url === "non_path") continue;
      const end = spanEnd(bytes, found + needle.length, found + needle.length);
      const movedPrefix = move.to.replace(/\/$/, "");
      const oldPath = move.from;
      if (movedPrefix.endsWith(`/${oldPath}`)) {
        const prefixText = movedPrefix.slice(0, -oldPath.length).replace(/\//g, String.raw`[\\/]`);
        const prefix = Buffer.from(prefixText, "utf8");
        const prefixStart = found - prefix.length;
        if (
          prefixStart >= 0 &&
          bytes.subarray(prefixStart, found).equals(prefix) &&
          (prefixStart === 0 || !isPathByte(bytes[prefixStart - 1]))
        )
          continue;
      }
      const known = hits.get(found);
      if (known && known.end - known.offset >= end - found) continue;
      const hit: RawHit = {
        offset: found,
        end,
        text: bytes.subarray(found, end).toString("utf8"),
        move: index,
        ...(url === "unresolved" ? { urlUnresolved: true } : {}),
      };
      if (before !== "") hit.absolutePrefix = before;
      hits.set(found, hit);
    }
  });
  return [...hits.values()].sort((a, b) => a.offset - b.offset);
}
