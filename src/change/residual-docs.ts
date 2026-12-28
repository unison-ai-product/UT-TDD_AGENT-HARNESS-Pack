/**
 * 正本の外に残る変更文書の検出 (FR-086「変更ごとの文書を正本の外に残さない」)。
 * 変更の単位の diff の全 file を対象にし、明示的に許可した path (置き場 + 拡張子の許可列挙) と
 * 非文書と確認できる config 以外は全て残存とする (fail-closed)。未知の拡張子・拡張子なし・
 * 大文字小文字違い・二重拡張子・path の正規化崩れ (`..`、`:`、末尾の空白や dot) は安全とみなさない。
 * 変更文書らしい名前 (change/chg + 番号) は置き場や拡張子に関わらず残存とする。
 * 置き場 registry の `outside-governed` や root 直下も安全とみなさない。L6: change-unit-impact.md §3 (e)。
 */
export const CANONICAL_DOC_ROOTS: readonly string[] = [
  "docs/design/",
  "docs/test-design/",
  "docs/governance/",
  "dev/docs/design/",
  "dev/docs/test-design/",
  "dev/docs/governance/",
];
export const CODE_ROOTS: readonly string[] = [
  "src/",
  "tests/",
  "scripts/",
  ".github/",
  "dev/tests/",
  "dev/scripts/",
];
export const ROOT_CONFIG_FILES: ReadonlySet<string> = new Set([
  "package.json",
  "package-lock.json",
  "tsconfig.json",
  "biome.json",
  "biome.jsonc",
  ".gitignore",
  ".gitattributes",
  ".editorconfig",
  ".nvmrc",
  "vitest.config.ts",
  "dev/vitest.config.ts",
]);
/** 拡張子を持たないが非文書と確認済みの実行 file (完全一致のみ)。 */
const EXACT_CODE_FILES: ReadonlySet<string> = new Set([
  "scripts/git-hooks/commit-msg",
  "scripts/git-hooks/pre-push",
  "scripts/ut-tdd",
  "dev/scripts/git-hooks/commit-msg",
  "dev/scripts/git-hooks/pre-push",
  "dev/scripts/ut-tdd",
]);
/** 正本置き場で許可する拡張子 (小文字のみ。大文字や二重拡張子は許可しない)。 */
const CANON_EXT = /\.(md|json|ya?ml|mjs)$/;
/** コード置き場で許可する拡張子。文書形式は含めない。 */
const CODE_EXT = /\.(ts|mjs|cjs|json|ya?ml|ps1|sh)$/;
/** 拡張子の途中に現れる文書形式 (`x.md.ts`、`x.adoc.json` 等) は文書の偽装とみなす。 */
const DOC_SEGMENT = /\.(md|mdx|markdown|txt|rst|adoc|asciidoc|org|html?|pdf|docx?)\./i;
/** 変更文書らしい名前 (置き場・拡張子に関わらず残存)。例: change-unit-2483、2483-change。 */
const CHANGE_DOC_NAME =
  /(change|chg)[-_. ]?(unit|doc|memo|note|request|req)?[-_. ]*\d|\d[-_. ]*(change|chg)/i;
const UNSAFE_CHARS = /[:*?"<>|]/;

/** 制御文字 (U+0000-U+001F) か、Windows で意味を持つ記号を含む path。 */
function hasUnsafeChar(path: string): boolean {
  if (UNSAFE_CHARS.test(path)) return true;
  for (let i = 0; i < path.length; i++) if (path.charCodeAt(i) < 0x20) return true;
  return false;
}

function isNormalized(path: string): boolean {
  if (path.startsWith("/") || hasUnsafeChar(path)) return false;
  return path
    .split("/")
    .every((seg) => seg !== "" && seg !== "." && seg !== ".." && !/[ .]$/.test(seg));
}

function isAllowed(path: string): boolean {
  if (!isNormalized(path)) return false;
  const name = path.slice(path.lastIndexOf("/") + 1);
  if (CHANGE_DOC_NAME.test(name)) return false;
  if (CANONICAL_DOC_ROOTS.some((r) => path.startsWith(r))) return CANON_EXT.test(name);
  if (CODE_ROOTS.some((r) => path.startsWith(r))) {
    return (
      (CODE_EXT.test(name) && !DOC_SEGMENT.test(name)) ||
      name === ".gitkeep" ||
      EXACT_CODE_FILES.has(path)
    );
  }
  return ROOT_CONFIG_FILES.has(path);
}

export function findResidualChangeDocs(
  changedFiles: readonly string[] | undefined,
): string[] | undefined {
  if (changedFiles === undefined) return undefined;
  return changedFiles
    .map((raw) => raw.replaceAll("\\", "/"))
    .filter((path) => path !== "" && !isAllowed(path));
}
