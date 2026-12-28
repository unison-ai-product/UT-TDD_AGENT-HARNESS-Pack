import { generateExpectedTree } from "./tree-hash-generation.ts";
import type { LoadedTreeHashTable } from "./tree-hash-inputs.ts";
import { checkVerificationInputs, loadTreeHashInputs } from "./tree-hash-inputs.ts";
import { causeCandidates, classifyTreeMismatch } from "./tree-hash-mismatch.ts";
import { buildVerificationRecord, verifyDeterminism } from "./tree-hash-record.ts";
import { failed, git, sha256, stableJson } from "./tree-hash-support.ts";
import type {
  EnvironmentEvidence,
  Outcome,
  TreeHashInput,
  VerificationResult,
} from "./tree-hash-types.ts";
import { type CleanRun, createCleanRun, disposeCleanRun } from "./tree-hash-workspace.ts";

export { classifyTreeMismatch } from "./tree-hash-mismatch.ts";
export { buildVerificationRecord, checkVerificationInputs, verifyDeterminism };

function environment(repo: string, resultSha: string, clean: boolean): EnvironmentEvidence {
  const gitVersion = git(repo, ["--version"])
    .toString("utf8")
    .trim()
    .replace(/^git version /, "");
  let autocrlf = "false";
  try {
    autocrlf = git(repo, ["config", "--get", "core.autocrlf"]).toString("utf8").trim() || "false";
  } catch {
    autocrlf = "false";
  }
  return {
    os: process.platform,
    git: gitVersion,
    node: process.version.replace(/^v/, ""),
    autocrlf,
    result_sha256: resultSha,
    status_porcelain_empty: clean,
  };
}

function resultInputs(input: TreeHashInput, table: LoadedTreeHashTable) {
  return {
    base_commit: input.baseCommit,
    move_table: { path: table.path, sha256: table.sha256 },
    resolution_table: { path: table.resolutionPath, sha256: table.resolutionSha256 },
    codemod_commit: input.codemodCommit,
    exact_head: input.exactHead,
    object_format: "sha1",
    ...(input.trustedBase !== undefined
      ? {
          trusted_base: input.trustedBase,
        }
      : {}),
  };
}

function treeResult(
  input: TreeHashInput,
  table: LoadedTreeHashTable,
  args: {
    expectedTree: string;
    actualTree: string;
    rerunExpectedTree: string;
    mismatch: VerificationResult["mismatch"];
    effectiveTreeOid?: string;
    overlaidPaths?: readonly string[];
  },
): VerificationResult {
  const inputs = resultInputs(input, table);
  if (input.trustedBase !== undefined && args.effectiveTreeOid) {
    Object.assign(inputs, {
      effective_tree: args.effectiveTreeOid,
      overlaid_paths: [...(args.overlaidPaths ?? [])],
    });
  }
  return {
    inputs,
    expected_tree: args.expectedTree,
    actual_tree: args.actualTree,
    match: args.expectedTree === args.actualTree,
    rerun_expected_tree: args.rerunExpectedTree,
    rerun_diff: args.expectedTree === args.rerunExpectedTree ? 0 : 1,
    mismatch: args.mismatch,
  };
}

export function computeExpectedTree(value: Record<string, unknown>): Outcome {
  const input = value as TreeHashInput;
  if (input.trustedBase !== undefined && !input.trustedExpectedTree)
    return failed("input_missing", ["trustedExpectedTree"]);
  const loaded = loadTreeHashInputs(input);
  if (!loaded.ok) return loaded.failure;
  let run: CleanRun | undefined;
  try {
    run = createCleanRun(input, "tree");
    const generated = generateExpectedTree(input, { table: loaded.table, run });
    if (!("expectedTree" in generated)) return generated;
    return {
      exit: 0,
      ok: true,
      missing: [],
      expected_tree: generated.expectedTree,
      tempIndexPath: "",
      checkoutPath: generated.checkoutPath,
      checkoutExistedDuringRun: generated.checkoutExistedDuringRun,
      statusPorcelainEmpty: generated.statusPorcelainEmpty,
      codemodGeneratedCommit: generated.generatedCommit,
      codemodClassification: "",
      codemodReport: generated.report,
    };
  } catch (error) {
    return failed("input_missing", [error instanceof Error ? error.message : "expected tree"]);
  } finally {
    if (run) disposeCleanRun(run);
  }
}

function captureResultRecord(
  input: TreeHashInput,
  result: VerificationResult,
  env: EnvironmentEvidence,
) {
  const environments = input.environments ?? [env];
  const independentChecks = input.measuredIndependentChecks ?? {};
  return buildVerificationRecord({
    result,
    environments,
    independentChecks,
    rpChecks: input.rpChecks,
  });
}

function stderrFor(result: VerificationResult): string {
  const entries = result.mismatch.entries;
  if (entries.length === 0) return "";
  const summary = entries.slice(0, 50).map((entry) => `${entry.path}: ${entry.classification}`);
  return `tree_mismatch: ${entries.length} differences\n${summary.join("\n")}`;
}

function resultEnvelope(
  input: TreeHashInput,
  result: VerificationResult,
  run: {
    environment: EnvironmentEvidence;
    evidence: {
      generatedCommit: string;
      first: {
        checkoutPath: string;
        checkoutExistedDuringRun: true;
        statusPorcelainEmpty: boolean;
        report: Record<string, unknown>;
      };
      record: Outcome;
    };
  },
): Outcome {
  const { environment: env, evidence } = run;
  const localExit = result.rerun_diff !== 0 ? 3 : !result.match ? 1 : 0;
  const exit =
    localExit === 3 || evidence.record.exit === 3
      ? 3
      : evidence.record.exit === 2
        ? 2
        : localExit === 1 || evidence.record.exit === 1
          ? 1
          : 0;
  const classification =
    exit === 3
      ? "nondeterministic"
      : evidence.record.exit === 2
        ? evidence.record.classification
        : exit === 1
          ? (evidence.record.classification ?? "tree_mismatch")
          : undefined;
  return {
    ...evidence.record,
    exit,
    classification,
    ok: exit === 0,
    missing: [],
    result,
    record: evidence.record.record,
    verdict: evidence.record.verdict,
    result_sha256: sha256(stableJson(result)),
    environment: env,
    environments: input.environments ?? [env],
    report: {
      counts: result.mismatch.counts,
      causeCandidates: causeCandidates(result.mismatch.counts),
    },
    stderr: stderrFor(result),
    text: evidence.record.text,
    json: evidence.record.json,
    checkoutPath: evidence.first.checkoutPath,
    checkoutExistedDuringRun: evidence.first.checkoutExistedDuringRun,
    statusPorcelainEmpty: evidence.first.statusPorcelainEmpty,
    tempIndexPath: "",
    codemodGeneratedCommit: evidence.generatedCommit,
    codemodClassification: "",
    inputs: result.inputs,
  };
}

export function runVerification(value: Record<string, unknown>): Outcome {
  const input = value as TreeHashInput;
  if (input.trustedBase !== undefined && !input.trustedExpectedTree)
    return failed("input_missing", ["trustedExpectedTree"]);
  const loaded = loadTreeHashInputs(input);
  if (!loaded.ok) return loaded.failure;
  let firstRun: CleanRun | undefined;
  let secondRun: CleanRun | undefined;
  try {
    firstRun = createCleanRun(input, "first");
    secondRun = createCleanRun(input, "rerun");
    const first = generateExpectedTree(input, { table: loaded.table, run: firstRun, runNumber: 1 });
    if ("exit" in first) return first;
    if (!first.statusPorcelainEmpty)
      return {
        exit: 2,
        classification: "checkout_dirty",
        ok: false,
        missing: [],
        checkoutPath: first.checkoutPath,
        checkoutExistedDuringRun: true,
      };

    const second = generateExpectedTree(input, {
      table: loaded.table,
      run: secondRun,
      runNumber: 2,
    });
    if ("exit" in second) return second;
    if (!second.statusPorcelainEmpty)
      return {
        exit: 2,
        classification: "checkout_dirty",
        ok: false,
        missing: [],
        checkoutPath: second.checkoutPath,
        checkoutExistedDuringRun: true,
      };

    const actualTree = git(firstRun.checkoutPath, ["rev-parse", `${input.exactHead}^{tree}`])
      .toString("ascii")
      .trim();
    const mismatch =
      first.expectedTree === actualTree
        ? { counts: {}, entries: [] }
        : classifyTreeMismatch({
            repoDir: firstRun.checkoutPath,
            baseCommit: input.baseCommit,
            expectedTree: first.expectedTree,
            actualTree,
            moves: loaded.table.moves,
            rewrittenFiles: first.rewrittenFiles,
          });
    const result = treeResult(input, loaded.table, {
      expectedTree: first.expectedTree,
      actualTree,
      rerunExpectedTree: second.expectedTree,
      mismatch,
      effectiveTreeOid: first.effectiveTreeOid,
      overlaidPaths: first.overlaidPaths,
    });
    const resultSha = sha256(stableJson(result));
    const env = environment(firstRun.checkoutPath, resultSha, first.statusPorcelainEmpty);
    const record = captureResultRecord(input, result, env);
    return resultEnvelope(input, result, {
      environment: env,
      evidence: { generatedCommit: first.generatedCommit, first, record },
    });
  } catch (error) {
    return failed("input_missing", [error instanceof Error ? error.message : "verification"]);
  } finally {
    if (secondRun) disposeCleanRun(secondRun);
    if (firstRun) disposeCleanRun(firstRun);
  }
}
