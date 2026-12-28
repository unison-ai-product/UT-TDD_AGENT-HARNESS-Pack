import { posix } from "node:path";
import { marked, type Token } from "marked";
import ts from "typescript";
import type { TreeEntry } from "./git-tree.ts";
import { machineReadMarkdownPaths } from "./machine-read-markdown.ts";
import type { Candidate } from "./reference-candidates.ts";

const CANDIDATE_NO_OP_KINDS = new Set(["ambiguous", "tail_distinctive"]);

export interface ContractClassificationContext {
  readonly file: string;
  readonly blob: string;
  /** Raw T0 blob for context.file. */
  readonly sourceBytes: Buffer;
  /** UTF-8 byte offset of line within sourceBytes. */
  readonly lineOffset: number;
  readonly line: string;
}

export interface ContractClassificationTree {
  readonly entries: readonly TreeEntry[];
  /** Git blob OID -> raw bytes. */
  readonly blobs: ReadonlyMap<string, Buffer>;
}

export interface ContractOccurrenceInput {
  readonly candidate: Candidate;
  readonly context: ContractClassificationContext;
  readonly tree: ContractClassificationTree;
  readonly resolutionRows: readonly Record<string, unknown>[];
}

export type ContractClassification =
  | { readonly action: "keep" }
  | { readonly action: "replace"; readonly replacement: string }
  | { readonly action: "no-op"; readonly contract_class: "prose_bare" | "suffix_stable" }
  | { readonly action: "stop"; readonly pending_reason: "m_set_member" | "unresolved" };

type SpanKind = "prose" | "codespan" | "comment";
interface SourceSpan {
  readonly start: number;
  readonly end: number;
  readonly kind: SpanKind;
  readonly container?: string;
}

interface SourceLocation {
  readonly start: number;
  readonly end: number;
  readonly byteStart: number;
  readonly byteEnd: number;
}

interface MarkdownSpanContext {
  readonly source: string;
  readonly spans: SourceSpan[];
}

interface TextRange {
  readonly start: number;
  readonly end: number;
}

interface SpanClassificationContext {
  readonly source: string;
  readonly location: SourceLocation;
  readonly spans: readonly SourceSpan[];
}

interface PreparedFile {
  readonly bytes: Buffer;
  readonly source: string;
  markdownSpans?: readonly SourceSpan[];
  commentSpans?: readonly SourceSpan[];
}

interface PreparedTree {
  readonly files: ReadonlyMap<string, Buffer>;
  readonly machineReadMarkdown: ReadonlySet<string>;
  readonly preparedFiles: Map<string, PreparedFile>;
}

type TreeClassifier = (input: ContractOccurrenceInput) => ContractClassification;

function sourceLocation(input: ContractOccurrenceInput): SourceLocation | undefined {
  const { candidate, context } = input;
  if (
    !Number.isSafeInteger(candidate.start) ||
    !Number.isSafeInteger(candidate.end) ||
    candidate.start < 0 ||
    candidate.start > context.line.length ||
    candidate.end <= candidate.start ||
    candidate.end > context.line.length ||
    !Number.isSafeInteger(context.lineOffset) ||
    context.lineOffset < 0
  )
    return undefined;
  const byteStart =
    context.lineOffset + Buffer.byteLength(context.line.slice(0, candidate.start), "utf8");
  const byteEnd =
    context.lineOffset + Buffer.byteLength(context.line.slice(0, candidate.end), "utf8");
  if (byteEnd > context.sourceBytes.length) return undefined;
  if (!context.sourceBytes.subarray(byteStart, byteEnd).equals(Buffer.from(candidate.text, "utf8")))
    return undefined;
  const prefix = context.sourceBytes.subarray(0, context.lineOffset).toString("utf8");
  return {
    start: prefix.length + candidate.start,
    end: prefix.length + candidate.end,
    byteStart,
    byteEnd,
  };
}

function treeBlobs(tree: ContractClassificationTree): Map<string, Buffer> {
  const available = new Map<string, Buffer>();
  for (const entry of tree.entries) {
    if (entry.type !== "blob" || entry.mode === "120000") continue;
    const blob = tree.blobs.get(entry.oid);
    if (blob) available.set(entry.path, blob);
  }
  return available;
}

function tokenStart(source: string, raw: string, range: TextRange): number {
  const found = source.indexOf(raw, range.start);
  return found >= 0 && found + raw.length <= range.end ? found : -1;
}

function addMarkdownTokenSpans(context: MarkdownSpanContext, token: Token, range: TextRange): void {
  const { source, spans } = context;
  const { start, end } = range;
  if (token.type === "heading") return;
  if (token.type === "codespan") {
    spans.push({ start, end, kind: "codespan", container: source.slice(start, end) });
    return;
  }
  const children = "tokens" in token && Array.isArray(token.tokens) ? token.tokens : [];
  if (children.length > 0) {
    let cursor = start;
    for (const child of children) {
      const childStart = tokenStart(source, child.raw, { start: cursor, end });
      if (childStart < 0) return;
      const childEnd = childStart + child.raw.length;
      addMarkdownTokenSpans(context, child, { start: childStart, end: childEnd });
      cursor = childEnd;
    }
    return;
  }
  if (token.type === "text" || token.type === "escape") spans.push({ start, end, kind: "prose" });
}

function markdownSpans(source: string): SourceSpan[] {
  const spans: SourceSpan[] = [];
  const spanContext = { source, spans };
  const frontMatter = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.exec(source);
  const frontMatterEnd = frontMatter?.[0].length ?? 0;
  const tokens = marked.lexer(source, { gfm: true });
  let cursor = 0;
  for (const token of tokens) {
    const start = tokenStart(source, token.raw, { start: cursor, end: source.length });
    if (start < 0) break;
    const end = start + token.raw.length;
    cursor = end;
    if (start < frontMatterEnd) continue;
    if (token.type === "html") {
      const comment = /<!--[\s\S]*?-->/g;
      for (let match = comment.exec(token.raw); match; match = comment.exec(token.raw))
        spans.push({
          start: start + match.index,
          end: start + match.index + match[0].length,
          kind: "comment",
        });
      continue;
    }
    if (token.type === "paragraph" || token.type === "blockquote" || token.type === "list") {
      if (token.type === "list" && "items" in token) {
        let itemCursor = start;
        for (const item of token.items) {
          const itemStart = tokenStart(source, item.raw, { start: itemCursor, end });
          if (itemStart < 0) break;
          const itemEnd = itemStart + item.raw.length;
          addMarkdownTokenSpans(spanContext, item, { start: itemStart, end: itemEnd });
          itemCursor = itemEnd;
        }
      } else {
        addMarkdownTokenSpans(spanContext, token, { start, end });
      }
    }
  }
  return spans;
}

function sourceCommentSpans(source: string, file: string): SourceSpan[] {
  const ext = posix.extname(file).toLowerCase();
  if ([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"].includes(ext)) {
    const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    const ranges = new Map<string, SourceSpan>();
    const addRanges = (comments: readonly ts.CommentRange[] | undefined): void => {
      for (const comment of comments ?? []) {
        const key = `${comment.pos}:${comment.end}`;
        ranges.set(key, { start: comment.pos, end: comment.end, kind: "comment" });
      }
    };
    const templateTokenKinds = new Set([
      ts.SyntaxKind.TemplateHead,
      ts.SyntaxKind.TemplateMiddle,
      ts.SyntaxKind.TemplateTail,
      ts.SyntaxKind.NoSubstitutionTemplateLiteral,
      ts.SyntaxKind.RegularExpressionLiteral,
      ts.SyntaxKind.StringLiteral,
    ]);
    const visit = (node: ts.Node): void => {
      if (!templateTokenKinds.has(node.kind)) {
        addRanges(ts.getLeadingCommentRanges(source, node.getFullStart()));
        addRanges(ts.getTrailingCommentRanges(source, node.end));
      }
      for (const child of node.getChildren(sourceFile)) visit(child);
    };
    visit(sourceFile);
    return [...ranges.values()].sort(
      (left, right) => left.start - right.start || left.end - right.end,
    );
  }
  if ([".sh", ".ps1", ".yaml", ".yml", ".toml"].includes(ext)) {
    const spans: SourceSpan[] = [];
    const separatedHashComments = [".sh", ".yaml", ".yml"].includes(ext);
    let offset = 0;
    for (const line of source.split(/(?<=\n)/)) {
      let quote = "";
      let escaped = false;
      for (let index = 0; index < line.length; index += 1) {
        const char = line[index] ?? "";
        if (escaped) {
          escaped = false;
          continue;
        }
        if (char === "\\" && quote !== "'") {
          escaped = true;
          continue;
        }
        if ((char === "'" || char === '"') && (!quote || quote === char)) {
          quote = quote ? "" : char;
          continue;
        }
        const previous = line[index - 1] ?? "";
        if (
          char === "#" &&
          !quote &&
          (!separatedHashComments || index === 0 || /\s/.test(previous))
        ) {
          spans.push({ start: offset + index, end: offset + line.length, kind: "comment" });
          break;
        }
      }
      offset += line.length;
    }
    return spans;
  }
  return [];
}

function spanAt(spans: readonly SourceSpan[], location: SourceLocation): SourceSpan | undefined {
  return spans.find((span) => span.start <= location.start && span.end >= location.end);
}

function suffixStable(candidate: Candidate): boolean {
  const textParts = candidate.text.split("/");
  if (textParts.some((part) => !part)) return false;
  const fromParts = candidate.move.from.split("/");
  const toParts = candidate.move.to.split("/");
  if (textParts.length > fromParts.length || textParts.length > toParts.length) return false;
  const text = textParts.join("/");
  return (
    fromParts.slice(-textParts.length).join("/") === text &&
    toParts.slice(-textParts.length).join("/") === text
  );
}

function suffixStableContext(
  input: ContractOccurrenceInput,
  context: SpanClassificationContext,
): boolean {
  const { source, location, spans } = context;
  if (!input.context.file.endsWith(".md")) return false;
  const span = spanAt(spans, location);
  if (!span || (span.kind !== "prose" && span.kind !== "codespan")) return false;
  const before = source.slice(Math.max(0, location.start - 3), location.start);
  const after = source.slice(location.end, location.end + 1);
  if (/[\\/]\s*$/.test(before) || /^[\\/]/.test(after)) return false;
  if (span.kind === "codespan") {
    const code = span.container ?? "";
    const delimiter = /^(`+)([\s\S]*?)\1$/.exec(code);
    // A codespan proves a stable suffix only when the whole code expression is
    // the basename. Composite commands, paths, and calls need their own oracle.
    if (!delimiter || delimiter[2] !== input.candidate.text) return false;
  }
  return true;
}

function proseBareContext(
  input: ContractOccurrenceInput,
  context: SpanClassificationContext,
): boolean {
  const { source, location, spans } = context;
  const before = source[location.start - 1] ?? "";
  const after = source[location.end] ?? "";
  if (before === "/" || before === "\\" || after === "/" || after === "\\") return false;
  if (input.context.file.endsWith(".md")) {
    const span = spanAt(spans, location);
    if (span?.kind !== "prose" && span?.kind !== "comment") return false;
    return true;
  }
  return spanAt(spans, location)?.kind === "comment";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function createTreeClassifier(tree: ContractClassificationTree): TreeClassifier {
  const files = treeBlobs(tree);
  const oids = new Map(
    tree.entries.filter((entry) => entry.type === "blob").map((entry) => [entry.path, entry.oid]),
  );
  const prepared: PreparedTree = {
    files,
    machineReadMarkdown: machineReadMarkdownPaths(
      files,
      new Set(tree.entries.filter((entry) => entry.type === "blob").map((entry) => entry.path)),
    ),
    preparedFiles: new Map(),
  };

  const getFile = (path: string): PreparedFile | undefined => {
    const cached = prepared.preparedFiles.get(path);
    if (cached) return cached;
    const bytes = prepared.files.get(path);
    if (!bytes) return undefined;
    let source: string;
    try {
      source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      return undefined;
    }
    const file = { bytes, source };
    prepared.preparedFiles.set(path, file);
    return file;
  };

  return (input) => {
    const stop = (pending_reason: "m_set_member" | "unresolved"): ContractClassification => ({
      action: "stop",
      pending_reason,
    });
    const location = sourceLocation(input);
    if (!location) return stop("unresolved");

    const file = getFile(input.context.file);
    if (
      !file ||
      oids.get(input.context.file) !== input.context.blob ||
      !file.bytes.equals(input.context.sourceBytes)
    )
      return stop("unresolved");

    const rowsAtOffset = input.resolutionRows.filter(
      (row) =>
        isRecord(row) &&
        row.file === input.context.file &&
        row.blob === input.context.blob &&
        row.offset === location.byteStart,
    );
    if (rowsAtOffset.length > 0) {
      if (rowsAtOffset.length !== 1) return stop("unresolved");
      const row = rowsAtOffset[0];
      if (!row || row.text !== input.candidate.text) return stop("unresolved");
      if (row.action === "keep") return { action: "keep" };
      if (row.action === "replace" && typeof row.replacement === "string")
        return { action: "replace", replacement: row.replacement };
      return stop("unresolved");
    }

    if (!CANDIDATE_NO_OP_KINDS.has(input.candidate.kind)) return stop("unresolved");
    if (input.context.file.endsWith(".md") && prepared.machineReadMarkdown.has(input.context.file))
      return stop("m_set_member");

    const source = file.source;
    if (input.context.file.endsWith(".md")) {
      file.markdownSpans ??= markdownSpans(source);
      const context = { source, location, spans: file.markdownSpans };
      if (suffixStable(input.candidate) && suffixStableContext(input, context))
        return { action: "no-op", contract_class: "suffix_stable" };
      if (proseBareContext(input, context))
        return { action: "no-op", contract_class: "prose_bare" };
      return stop("unresolved");
    }

    file.commentSpans ??= sourceCommentSpans(source, input.context.file);
    if (proseBareContext(input, { source, location, spans: file.commentSpans }))
      return { action: "no-op", contract_class: "prose_bare" };
    return stop("unresolved");
  };
}

const classifiersByTree = new WeakMap<ContractClassificationTree, TreeClassifier>();

export function classifyContractOccurrence(input: ContractOccurrenceInput): ContractClassification {
  let classify = classifiersByTree.get(input.tree);
  if (!classify) {
    classify = createTreeClassifier(input.tree);
    classifiersByTree.set(input.tree, classify);
  }
  return classify(input);
}
