/**
 * References inside Pack artifacts, recomputed from the source layout to the C1 layout
 * (dev/docs/design/harness/L6-function-design/pack-build-inputs.md §5.3). Only the listed reference
 * positions change; comments, other strings and documents keep their bytes.
 */
import { createRequire } from "node:module";
import { posix } from "node:path";
import type * as TypeScript from "typescript";
import { relativeSpecifierLiteral } from "../restructure/ast-specifier-candidates.ts";
import { RELATIVE_SUFFIXES } from "../restructure/reference-candidates.ts";
import { PRODUCTION_ROW_IDS, TARGET_PLACEMENT_ROWS } from "../schema/file-placement.ts";
import { transformCleanDistributionArtifact } from "./distribution.ts";

export interface PackArtifactPair {
  readonly sourcePath: string;
  readonly artifactPath: string;
}

export type PackReferenceCode =
  | "pack_reference_unresolved"
  | "pack_reference_ambiguous"
  | "pack_reference_not_distributed";

export interface PackReferenceReason {
  readonly code: PackReferenceCode;
  readonly path: string;
}

export type PackReferenceResult =
  | { readonly ok: true; readonly bytes: Uint8Array }
  | { readonly ok: false; readonly reasons: readonly PackReferenceReason[] };

/** The one content step of a Pack artifact: reference projection, then the package.json transform. */
export interface PackArtifactRenderer {
  /** False for artifacts that keep their source bytes; callers copy those without decoding them. */
  renders(artifactPath: string): boolean;
  render(pair: PackArtifactPair, bytes: Uint8Array): PackReferenceResult;
}

type LoadTypeScript = () => typeof TypeScript;

interface Edit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

interface Layout {
  readonly files: ReadonlySet<string>;
  readonly dirs: ReadonlySet<string>;
  readonly c1BySource: ReadonlyMap<string, readonly string[]>;
}

type Mapped = { readonly path: string } | { readonly code: PackReferenceCode };

const requireFromModule = createRequire(import.meta.url);
const loadTypeScriptModule: LoadTypeScript = () =>
  requireFromModule("typescript") as typeof TypeScript;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const encoder = new TextEncoder();
// Projected references are shorter, so the source formatting no longer matches biome's line fitting and
// import order. The source CI checks both on the same code; the Pack keeps the lint rules (§5.3).
const PROJECTED_LINT_SCRIPT = { from: "biome check src tests", to: "biome lint src tests" };
const CODE_FILE = /\.(?:ts|tsx|js|mjs|cjs)$/;
const VITEST_KEYS = new Set(["include", "setupFiles", "globalSetup"]);
const JSON_REFERENCE_KEYS: Readonly<Record<string, readonly string[]>> = {
  "tsconfig.json": ["include"],
  "biome.json": ["files", "includes"],
  "package.json": ["scripts"],
};
const PLACED_TARGETS = TARGET_PLACEMENT_ROWS.filter(
  (row) =>
    PRODUCTION_ROW_IDS.includes(row.id) &&
    (row.form === "layer-files" || (row.source !== null && row.source !== row.target)),
).map((row) => row.target);

const isPlaced = (path: string): boolean =>
  PLACED_TARGETS.some((target) =>
    target.endsWith("/") ? `${path}/`.startsWith(target) : path === target,
  );

function layoutOf(treePaths: readonly string[], pairs: readonly PackArtifactPair[]): Layout {
  const files = new Set(treePaths);
  const dirs = new Set<string>();
  for (const path of files) {
    for (let dir = posix.dirname(path); dir !== "." && !dirs.has(dir); dir = posix.dirname(dir))
      dirs.add(dir);
  }
  const c1BySource = new Map<string, string[]>();
  for (const { sourcePath, artifactPath } of pairs) {
    const names = c1BySource.get(sourcePath);
    if (names) names.push(artifactPath);
    else c1BySource.set(sourcePath, [artifactPath]);
  }
  return { files, dirs, c1BySource };
}

function mapFile(layout: Layout, path: string): Mapped {
  const [c1Name, ...others] = layout.c1BySource.get(path) ?? [];
  if (others.length > 0) return { code: "pack_reference_ambiguous" };
  if (c1Name !== undefined) return { path: c1Name };
  return isPlaced(path) ? { code: "pack_reference_not_distributed" } : { path };
}

function mapDirectory(layout: Layout, dir: string): Mapped {
  const mapped = new Set<string>();
  for (const [source, c1Names] of layout.c1BySource) {
    if (!source.startsWith(`${dir}/`)) continue;
    const rest = source.slice(dir.length);
    for (const c1Name of c1Names) {
      if (!c1Name.endsWith(rest)) return { code: "pack_reference_ambiguous" };
      mapped.add(c1Name.slice(0, -rest.length));
    }
  }
  if (mapped.size > 1) return { code: "pack_reference_ambiguous" };
  const [only] = mapped;
  if (only !== undefined) return { path: only };
  return isPlaced(dir) ? { code: "pack_reference_not_distributed" } : { path: dir };
}

/** C1 path of a relative reference target; an omitted extension stays omitted. */
function mapRelativeTarget(layout: Layout, target: string, allowDirectory: boolean): Mapped {
  if (target === "node_modules" || target.startsWith("node_modules/")) return { path: target };
  if (layout.files.has(target)) return mapFile(layout, target);
  if (allowDirectory && layout.dirs.has(target)) return mapDirectory(layout, target);
  const suffixes = RELATIVE_SUFFIXES.filter((suffix) => layout.files.has(`${target}${suffix}`));
  if (suffixes.length > 1) return { code: "pack_reference_ambiguous" };
  const [suffix] = suffixes;
  if (suffix === undefined) return { code: "pack_reference_unresolved" };
  const mapped = mapFile(layout, `${target}${suffix}`);
  if ("code" in mapped) return mapped;
  return mapped.path.endsWith(suffix)
    ? { path: mapped.path.slice(0, -suffix.length) }
    : { code: "pack_reference_ambiguous" };
}

function relativeEdit(
  layout: Layout,
  pair: PackArtifactPair,
  span: { text: string; allowDirectory: boolean },
): Edit | PackReferenceCode | null {
  const path = span.text.split(/[?#]/, 1)[0] ?? "";
  const slash = path.endsWith("/") ? "/" : "";
  const from = posix.dirname(pair.sourcePath);
  const target = posix.join(from, path).replace(/\/$/, "");
  if (target === ".." || target.startsWith("../")) return "pack_reference_unresolved";
  const mapped =
    target === "." ? { path: "." } : mapRelativeTarget(layout, target, span.allowDirectory);
  if ("code" in mapped) return mapped.code;
  const next = posix.relative(posix.dirname(pair.artifactPath), mapped.path);
  if (next === posix.relative(from, target)) return null;
  const text = `${next.startsWith("..") ? "" : "./"}${next}${slash}`;
  return { start: 0, end: path.length, text };
}

/** Repo-root references: file, directory, or a glob whose fixed prefix is a directory. */
function rootEdit(layout: Layout, start: number, raw: string): Edit | PackReferenceCode | null {
  const offset = /^!?(?:\.\/)?/.exec(raw)?.[0].length ?? 0;
  const word = raw.slice(offset);
  const glob = word.search(/[*?{[]/);
  const cut = glob < 0 ? word.length : word.lastIndexOf("/", glob);
  const path = word.slice(0, Math.max(cut, 0)).replace(/\/$/, "");
  let mapped: Mapped;
  if (layout.files.has(path)) mapped = mapFile(layout, path);
  else if (layout.dirs.has(path)) mapped = mapDirectory(layout, path);
  else if (isPlaced(path)) mapped = { code: "pack_reference_unresolved" };
  else return null;
  if ("code" in mapped) return mapped.code;
  if (mapped.path === path) return null;
  return { start: start + offset, end: start + offset + path.length, text: mapped.path };
}

function importMetaUrlLiteral(
  ts: typeof TypeScript,
  ast: TypeScript.SourceFile,
  node: TypeScript.Node,
): TypeScript.StringLiteralLike | undefined {
  if (!ts.isNewExpression(node) || node.expression.getText(ast) !== "URL") return undefined;
  const [first, base] = node.arguments ?? [];
  if (!first || !ts.isStringLiteralLike(first) || base?.getText(ast) !== "import.meta.url")
    return undefined;
  return /^\.\.?\//.test(first.text) ? first : undefined;
}

const keyOf = (ts: typeof TypeScript, node: TypeScript.PropertyAssignment): string =>
  ts.isIdentifier(node.name) || ts.isStringLiteralLike(node.name) ? node.name.text : "";

function stringsUnder(
  ts: typeof TypeScript,
  node: TypeScript.Node,
): TypeScript.StringLiteralLike[] {
  if (ts.isStringLiteralLike(node)) return [node];
  if (ts.isArrayLiteralExpression(node)) return node.elements.flatMap((e) => stringsUnder(ts, e));
  if (ts.isObjectLiteralExpression(node))
    return node.properties.flatMap((p) =>
      ts.isPropertyAssignment(p) ? stringsUnder(ts, p.initializer) : [],
    );
  return [];
}

function vitestStrings(
  ts: typeof TypeScript,
  node: TypeScript.Node,
): TypeScript.StringLiteralLike[] {
  if (!ts.isPropertyAssignment(node) || !VITEST_KEYS.has(keyOf(ts, node))) return [];
  const owner = node.parent.parent;
  return ts.isPropertyAssignment(owner) && keyOf(ts, owner) === "test"
    ? stringsUnder(ts, node.initializer)
    : [];
}

function jsonStrings(
  ts: typeof TypeScript,
  ast: TypeScript.JsonSourceFile,
  keys: readonly string[],
): TypeScript.StringLiteralLike[] {
  let node: TypeScript.Node | undefined = ast.statements[0]?.expression;
  for (const key of keys) {
    if (!node || !ts.isObjectLiteralExpression(node)) return [];
    node = node.properties
      .filter(ts.isPropertyAssignment)
      .find((p) => keyOf(ts, p) === key)?.initializer;
  }
  return node ? stringsUnder(ts, node) : [];
}

type Outcome = Edit | PackReferenceCode | null;

/**
 * Moves edits of a decoded literal value into the source text. A literal written with escapes has no
 * per-character mapping to its value, so its whole content is written again with the same quotes.
 * Line continuations add nothing to the value; they move to the end so the line count is kept.
 */
function placeOutcomes(
  content: string,
  literal: { readonly start: number; readonly end: number; readonly text: string },
  outcomes: readonly Outcome[],
): Outcome[] {
  const { start, end, text } = literal;
  if (content.slice(start, end) === text)
    return outcomes.map((item) =>
      item === null || typeof item === "string"
        ? item
        : { start: start + item.start, end: start + item.end, text: item.text },
    );
  const edits = outcomes.filter((item) => item !== null && typeof item !== "string");
  const codes = outcomes.filter((item) => typeof item === "string");
  if (edits.length === 0) return codes;
  const quote = content[end] ?? "";
  const escaped = JSON.stringify(applyEdits(text, edits)).slice(1, -1);
  const written = quote === '"' ? escaped : escaped.replaceAll(quote, `\\${quote}`);
  // `${` starts a substitution only between backticks.
  const safe = quote === "`" ? written.replaceAll("${", "\\${") : written;
  // Every escape is matched as a pair, so an escaped backslash never starts a continuation.
  const escapes = content.slice(start, end).match(/\\(?:\r\n|[\s\S])/g) ?? [];
  const continuations = escapes.filter((item) => /[\r\n\u2028\u2029]/.test(item)).join("");
  return [...codes, { start, end, text: `${safe}${continuations}` }];
}

interface Parsing {
  readonly ts: typeof TypeScript;
  readonly layout: Layout;
}

function codeOutcomes({ ts, layout }: Parsing, pair: PackArtifactPair, content: string): Outcome[] {
  const ast = ts.createSourceFile(pair.artifactPath, content, ts.ScriptTarget.Latest, true);
  const outcomes: Outcome[] = [];
  const place = (literal: TypeScript.StringLiteralLike, outcome: Outcome): void => {
    const span = {
      start: literal.getStart(ast) + 1,
      end: literal.getEnd() - 1,
      text: literal.text,
    };
    outcomes.push(...placeOutcomes(content, span, [outcome]));
  };
  const relative = (literal: TypeScript.StringLiteralLike, allowDirectory: boolean): void =>
    place(literal, relativeEdit(layout, pair, { text: literal.text, allowDirectory }));
  const visit = (node: TypeScript.Node): void => {
    const specifier = relativeSpecifierLiteral(ts, node);
    if (specifier) relative(specifier.literal, false);
    const url = importMetaUrlLiteral(ts, ast, node);
    if (url) relative(url, true);
    if (pair.artifactPath === "vitest.config.ts")
      for (const literal of vitestStrings(ts, node))
        place(literal, rootEdit(layout, 0, literal.text));
    ts.forEachChild(node, visit);
  };
  visit(ast);
  return outcomes;
}

function jsonOutcomes({ ts, layout }: Parsing, artifactPath: string, content: string): Outcome[] {
  const ast = ts.parseJsonText(artifactPath, content);
  const outcomes: Outcome[] = [];
  for (const literal of jsonStrings(ts, ast, JSON_REFERENCE_KEYS[artifactPath] ?? [])) {
    const { text } = literal;
    // Only `scripts` values are command lines; the other keys hold one path per string.
    const words = artifactPath === "package.json" ? text.matchAll(/\S+/g) : text.matchAll(/^.+$/g);
    const found = [...words].map((word) => rootEdit(layout, word.index, word[0]));
    const span = { start: literal.getStart(ast) + 1, end: literal.getEnd() - 1, text };
    outcomes.push(...placeOutcomes(content, span, found));
  }
  return outcomes;
}

function applyEdits(content: string, edits: readonly Edit[]): string {
  let out = content;
  for (const edit of [...edits].sort((a, b) => b.start - a.start))
    out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
  return out;
}

function lintProjectedPack(content: string): string {
  const parsed = JSON.parse(content) as { scripts?: Record<string, string> };
  if (parsed.scripts?.lint !== PROJECTED_LINT_SCRIPT.from) return content;
  parsed.scripts.lint = PROJECTED_LINT_SCRIPT.to;
  return `${JSON.stringify(parsed, null, 2)}\n`;
}

export function createPackArtifactRenderer(input: {
  readonly treePaths: readonly string[];
  readonly pairs: readonly PackArtifactPair[];
  readonly transform?: (artifactPath: string, content: string) => string;
  readonly loadTypeScript?: LoadTypeScript;
}): PackArtifactRenderer {
  const transform = input.transform ?? transformCleanDistributionArtifact;
  const loadTypeScript = input.loadTypeScript ?? loadTypeScriptModule;
  // No artifact moved by a placement row (old layout, or a Pack C1 as the source): nothing to parse.
  const moved = input.pairs.some(
    (pair) => pair.sourcePath !== pair.artifactPath && isPlaced(pair.sourcePath),
  );
  const layout = moved ? layoutOf(input.treePaths, input.pairs) : null;
  const hasReferences = (artifactPath: string): boolean =>
    CODE_FILE.test(artifactPath) || Object.hasOwn(JSON_REFERENCE_KEYS, artifactPath);
  return {
    renders: (artifactPath) =>
      artifactPath === "package.json" || (layout !== null && hasReferences(artifactPath)),
    render(pair, bytes) {
      const source = decoder.decode(bytes);
      let content = source;
      if (layout !== null && hasReferences(pair.artifactPath)) {
        const parsing = { ts: loadTypeScript(), layout };
        const outcomes = CODE_FILE.test(pair.artifactPath)
          ? codeOutcomes(parsing, pair, source)
          : jsonOutcomes(parsing, pair.artifactPath, source);
        const codes = new Set(outcomes.filter((item) => typeof item === "string"));
        if (codes.size > 0)
          return {
            ok: false,
            reasons: [...codes].sort().map((code) => ({ code, path: pair.sourcePath })),
          };
        content = applyEdits(
          source,
          outcomes.filter((item) => item !== null && typeof item !== "string"),
        );
      }
      if (pair.artifactPath === "package.json") {
        content = transform(pair.artifactPath, content);
        if (layout !== null) content = lintProjectedPack(content);
      }
      return { ok: true, bytes: content === source ? bytes : encoder.encode(content) };
    },
  };
}
