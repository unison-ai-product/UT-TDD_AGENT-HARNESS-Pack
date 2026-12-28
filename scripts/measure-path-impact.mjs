/**
 * #2235 source metrics read raw blobs from `git ls-tree -r -z <base_commit>`.
 * Headline values are unique tracked `src/` file counts (occurrence counts are
 * also printed), using case-sensitive regexes for docs/design|test-design,
 * `L[0-9]+-[a-z][a-z-]*`, and docs/templates. No worktree or Git filters are
 * consulted. The same patterns are listed across all tracked text blobs with
 * runtime/config, comment/document, and other literal contexts separated.
 * Full scan mode consumes exact base/table/codemod commits and delegates the
 * reference classification to the shared #2237 scanner.
 * Method and results: dev/docs/governance/candidates/v4-roadmap/workstreams/
 * 2235_PATH_IMPACT_MEASUREMENT.md
 */
import "../src/runtime/windows-hide.ts";
import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { listTreeFiles, readBlobs } from "../src/restructure/git-tree.ts";
import { classifyReferenceContext, scanReferences } from "../src/restructure/reference-scan.ts";
import { loadMoveTableInput, MoveTableInputError } from "../src/restructure/move-table-input.ts";

const HISTORICAL_BASELINE = "d6f895e6f87d76bdc859bf5acc67a689a8976074";
const TEXT = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const SOURCE_GROUPS = [
  { id: "design_documents", regex: /docs\/(?:design|test-design)/g },
  { id: "layer_directory_names", regex: /L[0-9]+-[a-z][a-z-]*/g },
  { id: "templates", regex: /docs\/templates/g },
];

class ContractInputError extends Error {
  constructor(message, reason = "input_missing", details = {}) {
    super(message);
    this.exitCode = 2;
    this.reason = reason;
    this.details = details;
  }
}

function git(repo, args) {
  return execFileSync("git", args, { cwd: repo, encoding: "buffer", maxBuffer: 512 * 1024 * 1024, windowsHide: true });
}

function parseArgs(args) {
  const parsed = { metrics_only: false };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--metrics-only") {
      parsed.metrics_only = true;
      continue;
    }
    if (!["--base-commit", "--move-table", "--move-table-sha256", "--codemod-commit"].includes(arg)) {
      throw new ContractInputError(`unknown argument: ${arg}`);
    }
    const value = args[index + 1];
    if (!value || value.startsWith("--")) throw new ContractInputError(`${arg} requires a value`);
    parsed[arg.slice(2).replaceAll("-", "_")] = value;
    index += 1;
  }
  return parsed;
}

function fullCommit(value, label) {
  if (!/^[0-9a-f]{40}$/.test(value ?? "")) throw new ContractInputError(`${label} must be a full 40-character lowercase commit SHA`);
  return value;
}

function requireCommit(repo, commit, label) {
  try {
    execFileSync("git", ["cat-file", "-e", `${commit}^{commit}`], { cwd: repo, stdio: "ignore", windowsHide: true });
  } catch {
    throw new ContractInputError(`${label} is not an available commit object`);
  }
}

function repoRoot() {
  return execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8", windowsHide: true }).trim();
}

function selectedBase(repo, value) {
  if (value) return fullCommit(value, "--base-commit");
  return fullCommit(execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8", windowsHide: true }).trim(), "HEAD");
}

function sourceHits(file, blob, content, group) {
  const hits = [];
  let lineOffset = 0;
  let lineByteOffset = 0;
  let lineNumber = 1;
  for (let start = 0; start <= content.length; start += 1) {
    if (start !== content.length && content.charCodeAt(start) !== 10) continue;
    const line = content.slice(lineOffset, start);
    const lineBytes = Buffer.byteLength(line, "utf8");
    group.regex.lastIndex = 0;
    for (const match of line.matchAll(group.regex)) {
      const characterOffset = match.index ?? 0;
      const byteOffset = lineByteOffset + Buffer.byteLength(line.slice(0, characterOffset), "utf8");
      const text = match[0];
      const end = byteOffset + Buffer.byteLength(text, "utf8");
      hits.push({
        group: group.id,
        file,
        blob,
        offset: byteOffset,
        end,
        line: lineNumber,
        column: Buffer.byteLength(line.slice(0, characterOffset), "utf8") + 1,
        text,
        context: classifyReferenceContext(file, line),
      });
    }
    lineOffset = start + 1;
    lineByteOffset += lineBytes + 1;
    lineNumber += 1;
  }
  return hits;
}

export function measureSourceReferences(repo, baseCommit, { includeOccurrences = false } = {}) {
  const entries = listTreeFiles(repo, baseCommit);
  const blobs = readBlobs(repo, entries);
  const allHits = [];
  let skippedNonText = 0;
  for (const entry of entries) {
    if (entry.type !== "blob") continue;
    const blob = blobs.get(entry.oid);
    if (!blob || blob.includes(0)) {
      skippedNonText += 1;
      continue;
    }
    let content;
    try {
      content = TEXT.decode(blob);
    } catch {
      skippedNonText += 1;
      continue;
    }
    for (const group of SOURCE_GROUPS) allHits.push(...sourceHits(entry.path, entry.oid, content, group));
  }
  allHits.sort((left, right) => Buffer.compare(Buffer.from(left.file), Buffer.from(right.file)) || left.offset - right.offset || Buffer.compare(Buffer.from(left.group), Buffer.from(right.group)));
  const groups = SOURCE_GROUPS.map((group) => {
    const hits = allHits.filter((hit) => hit.group === group.id);
    const sourceHitsOnly = hits.filter((hit) => hit.file.startsWith("src/"));
    const files = [...new Set(sourceHitsOnly.map((hit) => hit.file))].sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
    const filesWithCounts = files.map((file) => ({
      file,
      occurrences: sourceHitsOnly.filter((hit) => hit.file === file).length,
    }));
    return {
      id: group.id,
      regex: group.regex.source,
      unit: "tracked files with at least one match under src/",
      files_count: files.length,
      occurrence_count: sourceHitsOnly.length,
      files: filesWithCounts,
    };
  });
  const contextCounts = { runtime: 0, mention: 0, other: 0 };
  for (const hit of allHits) contextCounts[hit.context] += 1;
  const literalFiles = new Map();
  for (const hit of allHits) {
    let file = literalFiles.get(hit.file);
    if (!file) {
      file = { file: hit.file, groups: {}, contexts: { runtime: 0, mention: 0, other: 0 }, occurrences: 0 };
      literalFiles.set(hit.file, file);
    }
    file.groups[hit.group] = (file.groups[hit.group] ?? 0) + 1;
    file.contexts[hit.context] += 1;
    file.occurrences += 1;
  }
  const files = [...literalFiles.values()].sort((left, right) => Buffer.compare(Buffer.from(left.file), Buffer.from(right.file)));
  const mentionFiles = files.filter((file) => file.contexts.mention > 0).map((file) => file.file);
  const executionFiles = files.filter((file) => file.contexts.runtime + file.contexts.other > 0);
  return {
    method: {
      input: "git ls-tree -r -z <base_commit> and raw Git blob bytes; the working tree and Git filters are not read",
      sourceRoots: "tracked text blobs under src/",
      sourceUnit: "unique file count and occurrence count are both reported; listed headline counts are unique files",
      regexes: SOURCE_GROUPS.map(({ id, regex }) => ({ id, pattern: regex.source })),
      context: "runtime = .github/.claude configuration or code with a path-resolution/import operation; mention = documentation/comment; other = remaining literal or fixture",
      skippedNonTextBlobCount: skippedNonText,
    },
    source_groups: groups,
    string_literals: {
      roots: "all tracked text blobs, including docs, comments, .github YAML, .claude JSON, and dev/tests/fixtures",
      occurrence_count: allHits.length,
      context_counts: contextCounts,
      files,
      execution_and_literal_files: executionFiles,
      comment_and_document_files: mentionFiles,
      ...(includeOccurrences
        ? { occurrences: allHits.map(({ group: _group, ...hit }) => ({ ...hit, group: _group })) }
        : {}),
    },
  };
}

function isOverlapping(left, right) {
  return left.file === right.file && left.offset < right.end && right.offset < left.end;
}

function unlistedReferenceSources(hits, occurrences, fileSummaries) {
  const grouped = new Map();
  const disposition = new Map(fileSummaries.map((summary) => [summary.file, summary.disposition]));
  for (const reference of occurrences) {
    if (disposition.get(reference.file) !== "rewrite") continue;
    if (hits.some((hit) => isOverlapping(hit, reference))) continue;
    const key = `${reference.file}\0${reference.group}\0${reference.context}`;
    let group = grouped.get(key);
    if (!group) {
      group = {
        file: reference.file,
        group: reference.group,
        context: reference.context,
        occurrences: 0,
        example_offsets: [],
      };
      grouped.set(key, group);
    }
    group.occurrences += 1;
    if (group.example_offsets.length < 5) group.example_offsets.push(reference.offset);
  }
  return [...grouped.values()].sort(
    (left, right) =>
      Buffer.compare(Buffer.from(left.file), Buffer.from(right.file)) ||
      Buffer.compare(Buffer.from(left.group), Buffer.from(right.group)) ||
      Buffer.compare(Buffer.from(left.context), Buffer.from(right.context)),
  );
}

function compactSourceMeasurement(sourceMeasurement) {
  const { occurrences: _occurrences, ...stringLiterals } = sourceMeasurement.string_literals;
  return { ...sourceMeasurement, string_literals: stringLiterals };
}

async function measureFull(repo, baseCommit, codemodCommit, moveTablePath, expectedMoveTableSha256) {
  let loaded;
  try {
    loaded = loadMoveTableInput({
      repo,
      baseCommit,
      codemodCommit,
      moveTablePath,
      expectedSha256: expectedMoveTableSha256,
    });
  } catch (error) {
    if (error instanceof MoveTableInputError) {
      throw new ContractInputError(error.message, error.reason, error.details);
    }
    throw error;
  }
  const { moveTableSha256: tableSha256, baseTree, moves, resolutionTables: tables, selection } = loaded;
  const scan = scanReferences({ repo, baseCommit, moves });
  const selectedEntries = selection.ok ? (selection.table?.entries ?? []) : [];
  const neededBlobIds = new Set([
    ...scan.hits.map((hit) => hit.blob),
    ...selectedEntries.map((entry) => entry.blob),
  ]);
  const baseHitEntries = baseTree.filter((entry) => entry.type === "blob" && neededBlobIds.has(entry.oid));
  const { inspectResolutions } = await import("../src/restructure/reference-resolution.ts");
  const resolution = inspectResolutions({
    moveTableSha256: tableSha256,
    tables,
    selection,
    hits: scan.hits,
    baseFileBlobs: new Map(baseTree.filter((entry) => entry.type === "blob").map((entry) => [entry.path, entry.oid])),
    baseBlobs: readBlobs(repo, baseHitEntries),
  });
  const sourceMeasurement = measureSourceReferences(repo, baseCommit, { includeOccurrences: true });
  const unlisted = unlistedReferenceSources(scan.hits, sourceMeasurement.string_literals.occurrences, scan.fileSummaries);
  const stopped = [
    ...scan.hits.filter((hit) => hit.kind === "blocked_link" || hit.kind === "blocked_binary"),
    ...resolution.unresolvedHits,
  ].sort((left, right) => Buffer.compare(Buffer.from(left.file), Buffer.from(right.file)) || left.offset - right.offset);
  const stopReasons = [];
  for (const kind of ["blocked_link", "blocked_binary"]) {
    const occurrences = scan.hits.filter((hit) => hit.kind === kind);
    if (occurrences.length) stopReasons.push({ reason: kind, occurrences });
  }
  if (resolution.unresolvedHits.length) {
    stopReasons.push({ reason: "unresolved", occurrences: resolution.unresolvedHits });
  }
  if (!resolution.ok) stopReasons.push({ reason: resolution.reason, occurrences: [] });
  return {
    report_kind: "path-impact-scan",
    base_commit: baseCommit,
    move_table_path: moveTablePath,
    move_table_sha256: tableSha256,
    codemod_commit: codemodCommit,
    resolution_table: resolution.tablePath
      ? { status: resolution.ok ? "selected" : "blocked", path: resolution.tablePath, sha256: resolution.sha256 ?? "" }
      : { status: resolution.ok ? "empty" : "blocked", path: "", sha256: "", ...(resolution.ok ? {} : { reason: resolution.reason }) },
    counts: scan.summary,
    stop_reasons: stopReasons,
    hits: scan.hits,
    stopped,
    tail_generic: scan.hits.filter((hit) => hit.kind === "tail_generic"),
    excluded: scan.hits.filter((hit) => ["excluded", "excluded_pinned", "excluded_foreign_repo"].includes(hit.kind)),
    unlisted_reference_sources: unlisted,
    source_measurement: compactSourceMeasurement(sourceMeasurement),
    moved_file_count: 0,
    rewritten_file_count: 0,
  };
}

function metricsReport(repo, baseCommit) {
  const sourceMeasurement = measureSourceReferences(repo, baseCommit);
  const measured = Object.fromEntries(sourceMeasurement.source_groups.map((group) => [group.id, group.files_count]));
  const historicalMatch = baseCommit === HISTORICAL_BASELINE;
  return {
    report_kind: "source-reference-metrics",
    base_commit: baseCommit,
    historical_comparison: {
      baseline_commit: HISTORICAL_BASELINE,
      expected_file_counts: { design_documents: 73, layer_directory_names: 74, templates: 12 },
      selected_commit_matches_baseline: historicalMatch,
      measured_file_counts: measured,
      earlier_06_values: { design_documents: 62, layer_directory_names: 37, templates: 37, combined_paths: 153 },
      explanation: "The 73/74/12 values are unique tracked src files matching the exact case-sensitive regexes in method.regexes. The older 62/37/37/153 figures used an undocumented scope/matcher and mix counts that are not comparable to this file-count measure; this script preserves the reproducible method instead of tuning it to those figures.",
    },
    ...sourceMeasurement,
  };
}

export async function runMeasurement(args = process.argv.slice(2)) {
  const options = parseArgs(args);
  const repo = repoRoot();
  const wantsFullScan = Boolean(options.move_table || options.move_table_sha256 || options.codemod_commit);
  if (options.metrics_only && wantsFullScan) throw new ContractInputError("--metrics-only cannot be combined with full scan inputs");
  if (!options.metrics_only && wantsFullScan && (!options.base_commit || !options.move_table || !options.move_table_sha256 || !options.codemod_commit)) {
    throw new ContractInputError("full scan requires explicit --base-commit, --move-table, --move-table-sha256, and --codemod-commit values");
  }
  const baseCommit = selectedBase(repo, options.base_commit);
  if (!wantsFullScan) {
    requireCommit(repo, baseCommit, "base_commit");
    return metricsReport(repo, baseCommit);
  }
  const codemodCommit = options.codemod_commit;
  if (!options.move_table) throw new ContractInputError("full scan requires --move-table");
  const report = await measureFull(repo, baseCommit, codemodCommit, options.move_table, options.move_table_sha256);
  return report;
}

export async function main(args = process.argv.slice(2)) {
  try {
    const report = await runMeasurement(args);
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof ContractInputError) {
      const value = (flag) => {
        const index = args.indexOf(flag);
        return index >= 0 ? args[index + 1] ?? "" : "";
      };
      process.stdout.write(`${JSON.stringify({
        report_kind: "path-impact-scan",
        base_commit: value("--base-commit"),
        move_table_path: value("--move-table"),
        move_table_sha256: error.details.actual_move_table_sha256 ?? value("--move-table-sha256"),
        ...(error.details.expected_move_table_sha256 ? { expected_move_table_sha256: error.details.expected_move_table_sha256 } : {}),
        codemod_commit: value("--codemod-commit"),
        resolution_table: { status: "empty", path: "", sha256: "" },
        counts: {},
        stop_reasons: [{ reason: error.reason, detail: message }],
        stopped: [],
        tail_generic: [],
        excluded: [],
        moved_file_count: 0,
        rewritten_file_count: 0,
        ...error.details,
      }, null, 2)}\n`);
    } else {
      process.stderr.write(`path-impact: ${message}\n`);
    }
    process.exitCode = error instanceof ContractInputError ? 2 : 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
