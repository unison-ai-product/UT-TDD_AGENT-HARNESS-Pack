/**
 * 落とす前の自動修正 (UTV4-FR-084 / AC-100) の純関数。
 * 契約: dev/docs/design/harness/L6-function-design/autofix-before-fail.md (§3 境界、§5 結果と終了コード)。
 * I/O (git、Biome、file 書き込み) は autofix-io.ts が持ち、ここは入力から結果を決めるだけ。
 */
import ts from "typescript";
import { analyzeArtifacts } from "./readability.ts";

export const AUTOFIX_SCHEMA = "autofix-result.v1";

export type AutofixClass = "A" | "B" | "C";
export interface Fixed {
  path: string;
  classes: AutofixClass[];
}
export interface Unfixable {
  path: string;
  rule: string;
}
export interface AutofixResult {
  schema_version: typeof AUTOFIX_SCHEMA;
  mode: "write" | "check-only";
  fixed: Fixed[];
  pending: Fixed[];
  backups: string[];
  wouldFix: string[];
  skippedDirty: string[];
  skippedChanged: string[];
  unfixable: Unfixable[];
  ok: boolean;
}

/** §5 の優先順 (上が優先): unfixable、書けなかった file、直した / commit 待ち、何も無い。 */
export function exitCodeOf(result: AutofixResult): 0 | 1 | 10 | 11 {
  if (result.unfixable.length > 0) return 1;
  if (
    result.wouldFix.length > 0 ||
    result.skippedDirty.length > 0 ||
    result.skippedChanged.length > 0
  )
    return 11;
  if (result.fixed.length > 0 || result.pending.length > 0) return 10;
  return 0;
}

/** クラス A: 末尾改行の欠落だけを直す。空 text と改行で終わる text は変えない。 */
export function fixClassA(text: string, eol: "lf" | "crlf"): string {
  if (text === "" || text.endsWith("\n")) return text;
  return `${text}${eol === "crlf" ? "\r\n" : "\n"}`;
}

/** L6 §3.1 の構文署名。引用符・セミコロン・末尾カンマ・冗長な括弧・数値の表記は透過。 */
export function syntaxSignature(text: string): string {
  const file = ts.createSourceFile("a.ts", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const nodes: string[] = [];
  const comments = new Map<number, string>();
  const collect = (ranges: ts.CommentRange[] | undefined): void => {
    for (const range of ranges ?? []) {
      const body = text
        .slice(range.pos, range.end)
        .split(/\r?\n/)
        .map((line) => line.trimEnd())
        .join("\n");
      comments.set(range.pos, body);
    }
  };
  const visit = (node: ts.Node): void => {
    collect(ts.getLeadingCommentRanges(text, node.getFullStart()));
    collect(ts.getTrailingCommentRanges(text, node.getEnd()));
    if (ts.isParenthesizedExpression(node)) {
      ts.forEachChild(node, visit);
      return;
    }
    const kind = ts.SyntaxKind[node.kind];
    if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) nodes.push(`${kind}:${node.text}`);
    else if (ts.isStringLiteral(node)) nodes.push(`${kind}:${JSON.stringify(node.text)}`);
    else if (ts.isNumericLiteral(node)) nodes.push(`${kind}:${node.text}`);
    else if (ts.isBigIntLiteral(node)) nodes.push(`${kind}:${bigIntValue(node.text)}`);
    else if (ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateLiteralToken(node))
      nodes.push(`${kind}:${node.rawText ?? node.text}`);
    else if (node.getChildCount(file) === 0) nodes.push(`${kind}:${node.getText(file)}`);
    else nodes.push(kind);
    ts.forEachChild(node, visit);
  };
  visit(file);
  const ordered = [...comments.entries()].sort((a, b) => a[0] - b[0]).map(([, body]) => body);
  return JSON.stringify({ nodes, comments: ordered });
}

function bigIntValue(text: string): string {
  try {
    return BigInt(text.replaceAll("_", "").replace(/n$/, "")).toString();
  } catch {
    return text;
  }
}

export function verifyFormatOnly(before: string, after: string): boolean {
  return syntaxSignature(before) === syntaxSignature(after);
}

export type BiomeStatus = "included" | "ignored" | "other";

/** `files.includes` の判定。`!` で除外された path は Biome の ignore (対象外)、どれにも当たらなければ非対象 (other)。 */
export function biomeStatus(path: string, includes: readonly string[]): BiomeStatus {
  if (matchesBiomeIncludes(path, includes)) return "included";
  const negated = includes.some(
    (pattern) =>
      pattern.startsWith("!") && matchesBiomeIncludes(path, [pattern.replace(/^!+/, "")]),
  );
  return negated ? "ignored" : "other";
}

/** biome.json の `files.includes` (`!` で除外) を path に当てる。`**` と `*` だけを解釈する。 */
export function matchesBiomeIncludes(path: string, includes: readonly string[]): boolean {
  const toRegExp = (glob: string): RegExp => {
    const source = glob
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*\*\//g, "\uE000")
      .replace(/\*\*/g, "\uE001")
      .replace(/\*/g, "[^/]*")
      .replace(/\uE000/g, "(?:.*/)?")
      .replace(/\uE001/g, ".*");
    return new RegExp(`^${source}$`);
  };
  let included = false;
  for (const pattern of includes) {
    const negated = pattern.startsWith("!");
    if (toRegExp(negated ? pattern.replace(/^!+/, "") : pattern).test(path)) included = !negated;
  }
  return included;
}

export interface TargetContext {
  biomeIncludes: readonly string[];
  isBinary: boolean;
  isSymlink: boolean;
  generated: boolean;
}

const GENERATED_MARKER = /編集禁止|DO NOT EDIT|@generated/;
export function hasGeneratedMarker(text: string): boolean {
  return GENERATED_MARKER.test(text.slice(0, 512));
}

/** §3 の対象外を除き、直せるクラスを返す。A は text file すべて、B / C は Biome の対象 file。 */
export function classifyTarget(
  path: string,
  ctx: TargetContext,
): { eligible: boolean; classes: AutofixClass[] } {
  const skipped =
    ctx.isBinary ||
    ctx.isSymlink ||
    ctx.generated ||
    path.startsWith(".ut-tdd/") ||
    path.includes("__snapshots__/") ||
    path.includes(".autofix-orig.") ||
    path.includes(".autofix-tmp.");
  if (skipped) return { eligible: false, classes: [] };
  const status = biomeStatus(path, ctx.biomeIncludes);
  if (status === "ignored") return { eligible: false, classes: [] };
  return { eligible: true, classes: status === "included" ? ["A", "B", "C"] : ["A"] };
}

/** Biome を呼ぶ I/O。失敗 (起動不能) は null。 */
export type ToolText =
  | { kind: "ok"; text: string }
  | { kind: "rejected" }
  | { kind: "unavailable" };

export interface AutofixTools {
  /** rejected: Biome が入力を診断つきで拒否した (構文エラーなど)。unavailable: 起動できない。 */
  format: (path: string, text: string) => ToolText;
  safeFix: (path: string, text: string) => ToolText;
  /** 読み取り専用の `biome check`。診断が残れば true、起動不能は null。 */
  hasDiagnostics: (path: string, text: string) => boolean | null;
}

export interface FilePlan {
  /** 直した text (LF)。直すものが無い、または直せない違反があるときは null。 */
  fixedText: string | null;
  classes: AutofixClass[];
  unfixable: Unfixable[];
}

const WINDOWS_SCRIPT = /\.(ps1|cmd|bat)$/;

function readabilityRules(path: string, text: string): string[] {
  const result = analyzeArtifacts([{ path, text, bytes: Buffer.from(text, "utf8") }]);
  return result.violations
    .filter((v) => !(v.marker === "utf8-bom" && WINDOWS_SCRIPT.test(path)))
    .map(() => "readability");
}

/** blob 基準で 1 file を評価する (§4 の 3)。working tree は見ない。 */
export function planFile(
  path: string,
  blobText: string,
  input: { classes: readonly AutofixClass[]; tools: AutofixTools },
): FilePlan {
  const { classes, tools } = input;
  const none = (rule: string): FilePlan => ({
    fixedText: null,
    classes: [],
    unfixable: [{ path, rule }],
  });
  if (blobText.includes("\r")) return none("eol-blob-mismatch");
  let text = blobText;
  const used: AutofixClass[] = [];
  if (classes.includes("A")) {
    const fixed = fixClassA(text, "lf");
    if (fixed !== text) {
      text = fixed;
      used.push("A");
    }
  }
  if (classes.includes("B")) {
    const formatted = tools.format(path, text);
    if (formatted.kind === "unavailable") return none("autofix-tool-unavailable");
    if (formatted.kind === "rejected") return none("biome-lint");
    if (formatted.text !== text) {
      if (!verifyFormatOnly(text, formatted.text)) return none("autofix-not-format-only");
      text = formatted.text;
      used.push("B");
    }
    const fixed = tools.safeFix(path, text);
    if (fixed.kind === "unavailable") return none("autofix-tool-unavailable");
    if (fixed.kind === "rejected") return none("biome-lint");
    if (fixed.text !== text) {
      text = fixed.text;
      used.push("C");
    }
  }
  const unfixable: Unfixable[] = readabilityRules(path, text).map((rule) => ({ path, rule }));
  if (classes.includes("B")) {
    const diagnostics = tools.hasDiagnostics(path, text);
    if (diagnostics === null) return none("autofix-tool-unavailable");
    if (diagnostics) unfixable.push({ path, rule: "biome-lint" });
  }
  const unique = [...new Map(unfixable.map((u) => [`${u.path}\0${u.rule}`, u])).values()];
  if (unique.length > 0) return { fixedText: null, classes: [], unfixable: unique };
  return { fixedText: text === blobText ? null : text, classes: used, unfixable: [] };
}

export function emptyResult(mode: AutofixResult["mode"]): AutofixResult {
  return {
    schema_version: AUTOFIX_SCHEMA,
    mode,
    fixed: [],
    pending: [],
    backups: [],
    wouldFix: [],
    skippedDirty: [],
    skippedChanged: [],
    unfixable: [],
    ok: true,
  };
}

const byPath = (a: { path: string }, b: { path: string }): number =>
  a.path < b.path ? -1 : a.path > b.path ? 1 : 0;

/** 配列を昇順・重複なしにそろえ、`ok` を決める。 */
export function finalizeResult(result: AutofixResult): AutofixResult {
  const sortedUnique = (values: string[]): string[] => [...new Set(values)].sort();
  const entries = (list: Fixed[]): Fixed[] =>
    [...new Map(list.map((e) => [e.path, e])).values()].sort(byPath);
  const unfixable = [...new Map(result.unfixable.map((u) => [`${u.path}\0${u.rule}`, u])).values()];
  unfixable.sort(byPath);
  return {
    ...result,
    fixed: entries(result.fixed),
    pending: entries(result.pending),
    backups: sortedUnique(result.backups),
    wouldFix: sortedUnique(result.wouldFix),
    skippedDirty: sortedUnique(result.skippedDirty),
    skippedChanged: sortedUnique(result.skippedChanged),
    unfixable,
    ok: unfixable.length === 0,
  };
}

/** 範囲ごとの結果を 1 つに合わせる。1 つでも write なら write。 */
export function mergeResults(results: AutofixResult[]): AutofixResult {
  const merged = emptyResult(results.some((r) => r.mode === "write") ? "write" : "check-only");
  for (const r of results) {
    merged.fixed.push(...r.fixed);
    merged.pending.push(...r.pending);
    merged.backups.push(...r.backups);
    merged.wouldFix.push(...r.wouldFix);
    merged.skippedDirty.push(...r.skippedDirty);
    merged.skippedChanged.push(...r.skippedChanged);
    merged.unfixable.push(...r.unfixable);
  }
  return finalizeResult(merged);
}

export function renderAutofixResult(result: AutofixResult, format: "text" | "json"): string {
  if (format === "json") return `${JSON.stringify(result)}\n`;
  const lines: string[] = [];
  const classesOf = (e: Fixed): string => `${e.path} (${e.classes.join("+")})`;
  for (const e of result.fixed) lines.push(`autofix: 直した ${classesOf(e)}`);
  for (const e of result.pending) lines.push(`autofix: 直した結果が commit 待ち ${classesOf(e)}`);
  for (const p of result.wouldFix) lines.push(`autofix: 直せる (check-only のため未適用) ${p}`);
  for (const p of result.skippedDirty)
    lines.push(`autofix: 未 commit の変更があるため触らない ${p}`);
  for (const p of result.skippedChanged)
    lines.push(`autofix: 評価の後に変更されたため書かない ${p}`);
  for (const u of result.unfixable) {
    lines.push(`autofix: 直せない違反 ${u.path} [${u.rule}]`);
    if (u.rule === "eol-blob-mismatch")
      lines.push(`autofix:   手順: git add --renormalize ${u.path} (autofix は stage しない)`);
  }
  const code = exitCodeOf(result);
  if (code === 10)
    lines.push(
      "autofix: 修正は working tree にだけ書いた。変わった file を明示 path で stage / commit して、もう一度 push する。",
    );
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}
