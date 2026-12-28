/**
 * commit の tree で、作業木の path と同じ文書がある path を引く (Refs #2876)。
 *
 * 再編 (docs/ → dev/docs/) の PR では、merge-base の同じ文書が旧配置の path にある。path をそのまま引くと
 * 「無い」になり、基準を初めて入れる PR と区別できない。同じ文書かどうかは、既存の文書 ID (placedDocId) で決める。
 */
import { dualRootDirs, dualRootPlacements, placedDocId } from "./dual-root-docs.ts";

/** 読み取り専用の git。stdout を返し、失敗は throw する。 */
export type GitRead = (args: readonly string[]) => string;

const DOC_ID_PREFIX = "dev/docs/";

/**
 * commit にある文書 ID が同じ path を返し、無ければ null を返す。文書でない path は、あればそのまま返す。
 * 同じ文書 ID の path が 2 つ以上あるときは、渡した path があっても、どちらも選ばず throw する
 * (fail-close、logical-path-roots.md §5.6)。
 */
export function pathAtCommit(git: GitRead, commit: string, path: string): string | null {
  const list = (...specs: string[]): string[] =>
    git(["ls-tree", "-r", "-z", "--name-only", "--full-tree", commit, "--", ...specs])
      .split("\0")
      .filter((entry) => entry !== "");
  const exact = list(path).length > 0;
  const id = placedDocId(path);
  if (!id.startsWith(DOC_ID_PREFIX)) return exact ? path : null;
  const others = list(...dualRootDirs("docs")).filter(
    (entry) => entry !== path && placedDocId(entry) === id,
  );
  const same = exact ? [path, ...others] : others;
  if (same.length > 1) throw new Error(`path_at_commit_ambiguous: ${same.join(", ")}`);
  return same[0] ?? null;
}

/** `ls-tree -z` の 1 件 (`<mode> blob <oid>\t<path>`)。object id は 40 桁か 64 桁の 16 進。 */
const BLOB_ENTRY = /^[0-7]{6} blob ([0-9a-f]{40}(?:[0-9a-f]{24})?)\t([\s\S]+)$/;

/**
 * commit にある paths を 1 回の `ls-tree` で引き、path → object id を返す。blob でない件・形の合わない件・
 * 探していない path の件が 1 つでもあれば throw する (読めない一覧を「無い」にしない)。
 */
function listBlobs(git: GitRead, commit: string, paths: readonly string[]): Map<string, string> {
  const entries = git(["ls-tree", "-z", "--full-tree", commit, "--", ...paths]).split("\0");
  const found = new Map<string, string>();
  for (const entry of entries.filter((item) => item !== "")) {
    const [, oid, path] = BLOB_ENTRY.exec(entry) ?? [];
    if (oid === undefined || path === undefined || !paths.includes(path))
      throw new Error(`placed_file_listing_unreadable: ${JSON.stringify(entry)}`);
    found.set(path, oid);
  }
  return found;
}

/** 一覧が返した object id で読む。`<commit>:<path>` は使わない (間に ref が動くと別の版になる)。 */
const readOid = (git: GitRead, oid: string): string => git(["cat-file", "blob", oid]);

/** commit の path 1 つの本文。一覧が空なら null、空の本文はそのまま返す。 */
export function readBlobAtCommit(git: GitRead, commit: string, path: string): string | null {
  const oid = listBlobs(git, commit, [path]).get(path);
  return oid === undefined ? null : readOid(git, oid);
}

export type PlacedFile =
  | { state: "absent" }
  | { state: "found"; path: string; text: string }
  | { state: "conflict"; paths: string[] };

/**
 * 旧・新の配置のどれかにある文書を読み、状態だけを返す (L6 poc-merge-admission.md §3、#2470・#2868)。
 * 採否は呼び出し側が決める。git の失敗と空の本文は throw し、`absent` にしない。
 */
export function readPlacedFile(git: GitRead, commit: string, path: string): PlacedFile {
  const placements = dualRootPlacements(path);
  const listed = listBlobs(git, commit, placements);
  const found = placements.flatMap((placement) => {
    const oid = listed.get(placement);
    if (oid === undefined) return [];
    const text = readOid(git, oid);
    if (text.trim() === "") throw new Error(`placed_file_empty: ${placement}`);
    return [{ path: placement, text }];
  });
  const [first] = found;
  if (first === undefined) return { state: "absent" };
  if (found.some((entry) => entry.text !== first.text))
    return { state: "conflict", paths: found.map((entry) => entry.path) };
  return { state: "found", ...first };
}
