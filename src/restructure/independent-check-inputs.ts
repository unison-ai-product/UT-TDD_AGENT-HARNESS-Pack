import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { listTreeFiles, readBlobs, type TreeEntry } from "./git-tree.ts";
import type { MoveEntry, ResolutionRow, SelectedResolution } from "./independent-check-types.ts";
import type { UrlPolicy } from "./independent-raw-scan.ts";

const MIGRATION_DIR = "docs/governance/candidates/v4-roadmap/migration";
const RESOLUTION_NAME = /^issue\d+-move-resolutions-.+\.json$/;
const OID = /^[0-9a-f]{40}$/;

export const isOid = (value: unknown): value is string =>
  typeof value === "string" && OID.test(value);

export function sha256Hex(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** 全 Git 照会の起点。trusted root があれば `git -C <root>`、無ければ checker の cwd。 */
export function repoDir(root?: { path: string }): string {
  return root?.path ?? process.cwd();
}

export function gitText(dir: string, args: readonly string[]): string | null {
  try {
    const out = execFileSync("git", ["-C", dir, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    return out.trim();
  } catch {
    return null;
  }
}

function gitBlob(dir: string, spec: string): Buffer | null {
  try {
    return execFileSync("git", ["-C", dir, "cat-file", "blob", spec], {
      maxBuffer: 256 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
  } catch {
    return null;
  }
}

/** URL 分類の repository identity は L6 §5 で固定された source repo で、remote/tag lookup をしない。 */
export function loadUrlPolicy(_dir: string): UrlPolicy {
  return { slugs: new Set(["unison-ai-product/ut-tdd_agent-harness"]) };
}

const TREE_OF_CACHE = new Map<string, string | null>();

/** commit oid の tree は不変なので、dir と oid の組で再利用する (verifyReport と検査 6 が同じ値を引く)。 */
export function treeOf(dir: string, commit: string): string | null {
  if (!isOid(commit)) return null;
  const key = `${dir}\0${commit}`;
  const cached = TREE_OF_CACHE.get(key);
  if (cached !== undefined) return cached;
  const tree = gitText(dir, ["rev-parse", "--verify", `${commit}^{tree}`]);
  if (tree !== null) TREE_OF_CACHE.set(key, tree);
  return tree;
}

const TREE_CACHE = new Map<string, Map<string, TreeEntry> | null>();

/** commit / tree oid は内容で決まるので、dir と oid の組で結果を再利用する (git の起動回数を抑える)。 */
export function treeMap(dir: string, treeish: string): Map<string, TreeEntry> | null {
  const key = `${dir}\0${treeish}`;
  const cached = TREE_CACHE.get(key);
  if (cached !== undefined) return cached;
  let result: Map<string, TreeEntry> | null;
  try {
    result = new Map(listTreeFiles(dir, treeish).map((entry) => [entry.path, entry]));
  } catch {
    result = null;
  }
  if (TREE_CACHE.size > 64) TREE_CACHE.clear();
  TREE_CACHE.set(key, result);
  return result;
}

/** oid の blob bytes を Git の batch 読みで得る。無い oid は結果に入らない。 */
export function blobsByOid(dir: string, oids: readonly string[]): Map<string, Buffer> {
  const entries = [...new Set(oids)].map((oid) => ({ type: "blob", oid }) as TreeEntry);
  try {
    return readBlobs(dir, entries);
  } catch {
    const found = new Map<string, Buffer>();
    for (const entry of entries) {
      const bytes = gitBlob(dir, entry.oid);
      if (bytes) found.set(entry.oid, bytes);
    }
    return found;
  }
}

/** 移動表を codemod commit の tree から読み、sha256 と base_commit を検証する。 */
export function readMoveTable(
  dir: string,
  input: { codemodCommit: string; baseCommit: string; moveTable: { path: string; sha256: string } },
): MoveEntry[] | null {
  const bytes = gitBlob(dir, `${input.codemodCommit}:${input.moveTable.path}`);
  if (!bytes || sha256Hex(bytes) !== input.moveTable.sha256) return null;
  try {
    const doc = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
    if (doc.schema_version !== 1 || doc.base_commit !== input.baseCommit) return null;
    if (!Array.isArray(doc.moves)) return null;
    const moves: MoveEntry[] = [];
    for (const raw of doc.moves as Record<string, unknown>[]) {
      const kind = raw.kind;
      if (typeof raw.from !== "string" || typeof raw.to !== "string") return null;
      if (kind !== "file" && kind !== "dir") return null;
      moves.push({ from: raw.from, to: raw.to, kind });
    }
    return moves;
  } catch {
    return null;
  }
}

function longestMove(path: string, moves: readonly MoveEntry[]): MoveEntry | undefined {
  return moves
    .filter((m) => path === m.from || (m.kind === "dir" && path.startsWith(`${m.from}/`)))
    .sort((a, b) => Buffer.byteLength(b.from) - Buffer.byteLength(a.from))[0];
}

/** 移動表が定める移動先の path。移動表に無い path は自分自身。 */
export function destinationOf(path: string, moves: readonly MoveEntry[]): string {
  const move = longestMove(path, moves);
  return move ? `${move.to}${path.slice(move.from.length)}` : path;
}

/** head の path の移動元。移動元が空いた場所の新規 file は null。 */
export function sourceOf(path: string, moves: readonly MoveEntry[]): string | null {
  for (const m of moves) {
    if (path === m.to) return m.from;
    if (m.kind === "dir" && path.startsWith(`${m.to}/`))
      return `${m.from}${path.slice(m.to.length)}`;
  }
  return longestMove(path, moves) ? null : path;
}

function parseRows(doc: Record<string, unknown>): ResolutionRow[] | null {
  if (!Array.isArray(doc.resolutions)) return null;
  const rows: ResolutionRow[] = [];
  for (const r of doc.resolutions as Record<string, unknown>[]) {
    if (typeof r?.file !== "string" || typeof r.blob !== "string") return null;
    if (!Number.isSafeInteger(r.offset) || typeof r.text !== "string") return null;
    if (r.action !== "keep" && r.action !== "replace") return null;
    const row: ResolutionRow = {
      file: r.file,
      blob: r.blob,
      offset: r.offset as number,
      text: r.text,
      action: r.action,
    };
    if (typeof r.replacement === "string") row.replacement = r.replacement;
    rows.push(row);
  }
  return rows;
}

interface Candidate {
  path: string;
  sha256: string;
  supersedes: unknown;
  moveSha: unknown;
  rows: ResolutionRow[];
}

function loadCandidates(dir: string, codemodCommit: string): Candidate[] | null {
  const tree = treeMap(dir, codemodCommit);
  if (!tree) return null;
  const names = [...tree.values()].filter(
    (e) =>
      e.type === "blob" &&
      e.path.startsWith(`${MIGRATION_DIR}/`) &&
      RESOLUTION_NAME.test(e.path.slice(MIGRATION_DIR.length + 1)),
  );
  const blobs = blobsByOid(
    dir,
    names.map((e) => e.oid),
  );
  const out: Candidate[] = [];
  for (const entry of names) {
    const bytes = blobs.get(entry.oid);
    if (!bytes) return null;
    try {
      const doc = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
      const rows = parseRows(doc);
      if (doc.schema_version !== 1 || !rows) return null;
      out.push({
        path: entry.path,
        sha256: sha256Hex(bytes),
        supersedes: doc.supersedes,
        moveSha: doc.move_table_sha256,
        rows,
      });
    } catch {
      return null;
    }
  }
  return out;
}

/** §6 の選択規則を codemod commit の tree から独立に導く。曖昧・不正は null。 */
export function selectResolution(
  dir: string,
  codemodCommit: string,
  moveTableSha256: string,
): SelectedResolution | null {
  const all = loadCandidates(dir, codemodCommit);
  if (!all) return null;
  const matching = all.filter((c) => c.moveSha === moveTableSha256);
  const shas = new Set(matching.map((c) => c.sha256));
  const superseded = new Set<string>();
  for (const c of matching) {
    if (c.supersedes === null) continue;
    if (typeof c.supersedes !== "string" || !shas.has(c.supersedes)) return null;
    superseded.add(c.supersedes);
  }
  const heads = matching.filter((c) => !superseded.has(c.sha256));
  if (heads.length === 0) return { status: "empty", path: "", sha256: "", rows: [] };
  const [head] = heads;
  if (heads.length !== 1 || !head) return null;
  return { status: "selected", path: head.path, sha256: head.sha256, rows: head.rows };
}
