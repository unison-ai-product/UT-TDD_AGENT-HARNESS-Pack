import "../src/runtime/windows-hide.ts";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { listTreeFiles, readBlobs } from "../src/restructure/git-tree.ts";
import { loadMoveTableInput, MoveTableInputError } from "../src/restructure/move-table-input.ts";
import { normalizeMovePath } from "../src/restructure/move-table-validation.ts";
import { scanReferences } from "../src/restructure/reference-scan.ts";
import { buildRestructureCommit } from "../src/restructure/reference-codemod.ts";
import { isMachineReadSourcePath } from "../src/restructure/machine-read-markdown.ts";

// 契約分類の分類器は marked / typescript を読む。分類器 (またはその依存) を読めない環境では、
// 分類なしで黙って続けず、分類器の読み込みの error で止める (報告も commit も作らない、fail-close)。
const classifierLoad = await import("../src/restructure/reference-contract-classification.ts").then(
  (module) => ({ classify: module.classifyContractOccurrence }),
  (error) => ({ error }),
);

export class ClassifierLoadError extends Error {}

function requireClassifier(load) {
  if (typeof load.classify === "function") return load.classify;
  const cause = load.error;
  const code = cause?.code ? `${cause.code}: ` : "";
  const message = cause instanceof Error ? cause.message : String(cause ?? "classifier export missing");
  throw new ClassifierLoadError(`contract classifier could not be loaded: ${code}${message}`, { cause });
}

class ContractStop extends Error {
  constructor(reason, detail, options) {
    super(detail);
    this.reason = reason;
    this.options = options;
  }
}

function git(repo, args) {
  return execFileSync("git", ["-C", repo, ...args], {
    encoding: "buffer",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
}

function repoRoot() {
  return execFileSync("git", ["rev-parse", "--show-toplevel"], {
    encoding: "utf8",
    windowsHide: true,
  }).trim();
}

function parseArgs(args) {
  const options = {};
  const flags = ["--base-commit", "--move-table", "--move-table-sha256", "--codemod-commit", "--report-file"];
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (!flags.includes(flag)) throw new ContractStop("input_missing", `unknown argument: ${flag}`, options);
    if (Object.hasOwn(options, flag)) throw new ContractStop("input_missing", `duplicate argument: ${flag}`, options);
    const value = args[index + 1];
    if (!value || value.startsWith("--")) throw new ContractStop("input_missing", `${flag} requires a value`, options);
    options[flag] = value;
    index += 1;
  }
  for (const flag of flags) if (!options[flag]) throw new ContractStop("input_missing", `${flag} is required`, options);
  return options;
}

function stopReport(options, reason, detail, details = {}) {
  return {
    report_kind: "restructure-codemod",
    base_commit: options["--base-commit"] ?? "",
    move_table_path: options["--move-table"] ?? "",
    move_table_sha256: details.actual_move_table_sha256 ?? options["--move-table-sha256"] ?? "",
    codemod_commit: options["--codemod-commit"] ?? "",
    resolution_table: { status: "blocked", path: "", sha256: "", reason },
    counts: {},
    hits: [],
    stop_reasons: [{ reason, detail, details, occurrences: [] }],
    stopped: [{ reason, detail, details }],
    tail_generic: [],
    excluded: [],
    moved_file_count: 0,
    rewritten_file_count: 0,
  };
}

function runCodemodWithInput(args, internalInput = {}) {
  let options = {};
  const classifyOccurrence = requireClassifier(internalInput.classifierLoad ?? classifierLoad);
  try {
    options = parseArgs(args);
    const repo = repoRoot();
    const baseCommit = options["--base-commit"];
    const codemodCommit = options["--codemod-commit"];
    const moveTablePath = options["--move-table"];
    const loaded = loadMoveTableInput({
      repo,
      baseCommit,
      codemodCommit,
      moveTablePath,
      expectedSha256: options["--move-table-sha256"],
    });
    const effectiveTree = internalInput.effectiveTree;
    const effectiveEntries = effectiveTree
      ? validateEffectiveTree(repo, loaded.baseTree, effectiveTree)
      : loaded.baseTree;
    const scan = scanReferences({ repo, baseCommit, moves: loaded.moves, effectiveTree });
    const selectedEntries = loaded.selection.ok ? (loaded.selection.table?.entries ?? []) : [];
    const requiredBlobOids = new Set([
      ...scan.hits.map((hit) => hit.blob),
      ...selectedEntries.map((entry) => entry.blob),
      // 機械読みの md の集合 M の M2 は、src/・dev/tests/・dev/scripts/・.claude/hooks/ の内容から導く。
      ...effectiveEntries
        .filter((entry) => isMachineReadSourcePath(entry.path))
        .map((entry) => entry.oid),
    ]);
    const baseBlobs = readBlobs(
      repo,
      effectiveEntries.filter((entry) => entry.type === "blob" && requiredBlobOids.has(entry.oid)),
    );
    const result = buildRestructureCommit({
      repo,
      baseCommit,
      codemodCommit,
      moveTablePath,
      moveTableSha256: loaded.moveTableSha256,
      moves: loaded.moves,
      baseEntries: effectiveEntries,
      baseBlobs,
      hits: scan.hits,
      counts: scan.summary,
      resolutionTables: loaded.resolutionTables,
      selection: loaded.selection,
      normalizePath: normalizeMovePath,
      commitMessage: `restructure codemod ${baseCommit}`,
      classifyOccurrence,
      ...(effectiveTree ? { effectiveTree } : {}),
    });
    return {
      report: result.report,
      ...(result.ok ? { commitOid: result.commitOid } : {}),
      reportFile: options["--report-file"],
      exit_code: result.ok ? 0 : 3,
    };
  } catch (error) {
    if (error instanceof MoveTableInputError) {
      return {
        report: stopReport(options, error.reason, error.message, error.details),
        reportFile: options["--report-file"],
        exit_code: 2,
      };
    }
    if (error instanceof ContractStop) {
      const failedOptions = error.options ?? options;
      return {
        report: stopReport(failedOptions, error.reason, error.message),
        reportFile: failedOptions["--report-file"],
        exit_code: 2,
      };
    }
    throw error;
  }
}

function validateEffectiveTree(repo, baseEntries, effectiveTree) {
  if (!/^[0-9a-f]{40}$/.test(effectiveTree))
    throw new ContractStop("input_missing", "effectiveTree must be a full tree oid", {});
  let entries;
  try {
    const objectType = execFileSync("git", ["-C", repo, "cat-file", "-t", effectiveTree], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    }).trim();
    if (objectType !== "tree")
      throw new Error("effectiveTree object is not a tree");
    entries = listTreeFiles(repo, effectiveTree);
  } catch {
    throw new ContractStop("input_missing", "effectiveTree is not an available tree", {});
  }
  const base = new Map(baseEntries.map(({ path, mode, type }) => [path, `${mode}\0${type}`]));
  const effective = new Map(entries.map(({ path, mode, type }) => [path, `${mode}\0${type}`]));
  if (
    base.size !== effective.size ||
    [...base].some(([path, modeType]) => effective.get(path) !== modeType)
  )
    throw new ContractStop(
      "input_missing",
      "effectiveTree path set and modes must match base_commit",
      {},
    );
  return entries;
}

export function runCodemod(args = process.argv.slice(2)) {
  return runCodemodWithInput(args);
}

/** Test seam: run with a given classifier load result (`{ classify }` or `{ error }`). */
export function runCodemodWithClassifierLoad(args, load) {
  return runCodemodWithInput(args, { classifierLoad: load });
}

/** Private gate integration. The CLI never parses or forwards this input. */
export function runCodemodWithEffectiveTree(args, effectiveTree) {
  if (!/^[0-9a-f]{40}$/.test(effectiveTree))
    throw new Error("effective tree must be a full tree oid");
  return runCodemodWithInput(args, { effectiveTree });
}

export function main(args = process.argv.slice(2)) {
  const result = runCodemod(args);
  if (!result.reportFile) {
    process.stderr.write("restructure-codemod: --report-file is required\n");
    process.exitCode = 2;
    return;
  }
  writeFileSync(resolve(result.reportFile), `${JSON.stringify(result.report, null, 2)}\n`, "utf8");
  if (result.commitOid) process.stdout.write(`${result.commitOid}\n`);
  process.exitCode = result.exit_code;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`restructure-codemod: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
