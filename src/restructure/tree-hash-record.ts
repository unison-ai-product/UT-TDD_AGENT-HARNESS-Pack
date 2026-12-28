import { causeCandidates } from "./tree-hash-mismatch.ts";
import { failed, sha256, stableJson } from "./tree-hash-support.ts";
import type {
  CheckStatus,
  EnvironmentEvidence,
  Outcome,
  VerificationRecord,
  VerificationResult,
} from "./tree-hash-types.ts";

const CHECK_KEYS = ["1", "2", "3", "4", "5", "6", "7"] as const;
const RP_KEYS = ["1", "2", "3", "4"] as const;
const VALID_STATUS = new Set<CheckStatus>(["pass", "fail", "not_run"]);

function checks(
  received: Record<string, CheckStatus> | undefined,
  keys: readonly string[],
): Record<string, CheckStatus> | undefined {
  const result: Record<string, CheckStatus> = {};
  for (const key of keys) {
    const status = received?.[key] ?? "not_run";
    if (!VALID_STATUS.has(status)) return undefined;
    result[key] = status;
  }
  return result;
}

function validResult(result: VerificationResult | undefined): result is VerificationResult {
  if (!result || typeof result !== "object" || !result.inputs || typeof result.inputs !== "object")
    return false;
  const input = result.inputs;
  if (
    !input.move_table ||
    typeof input.move_table !== "object" ||
    !input.resolution_table ||
    typeof input.resolution_table !== "object"
  )
    return false;
  if (
    !input.move_table.path ||
    typeof input.move_table.path !== "string" ||
    typeof input.resolution_table.path !== "string"
  )
    return false;
  const resolutionEmpty =
    input.resolution_table.path === "" && input.resolution_table.sha256 === "";
  return (
    /^[0-9a-f]{40}$/.test(input.base_commit) &&
    /^[0-9a-f]{40}$/.test(input.codemod_commit) &&
    /^[0-9a-f]{40}$/.test(input.exact_head) &&
    /^[0-9a-f]{64}$/.test(input.move_table.sha256) &&
    (resolutionEmpty || /^[0-9a-f]{64}$/.test(input.resolution_table.sha256)) &&
    input.move_table.path.length > 0 &&
    input.object_format === "sha1" &&
    /^[0-9a-f]{40}$/.test(result.expected_tree) &&
    /^[0-9a-f]{40}$/.test(result.actual_tree) &&
    /^[0-9a-f]{40}$/.test(result.rerun_expected_tree) &&
    Number.isInteger(result.rerun_diff) &&
    (result.rerun_diff === 0 || result.rerun_diff === 1) &&
    typeof result.match === "boolean" &&
    result.match === (result.expected_tree === result.actual_tree) &&
    Boolean(result.mismatch) &&
    typeof result.mismatch === "object" &&
    Boolean(result.mismatch.counts) &&
    typeof result.mismatch.counts === "object" &&
    Array.isArray(result.mismatch.entries)
  );
}

function compareEnvironment(left: EnvironmentEvidence, right: EnvironmentEvidence): number {
  const fields = (row: EnvironmentEvidence): string[] => [
    row.os,
    row.git,
    row.node,
    row.autocrlf,
    row.result_sha256,
    String(row.status_porcelain_empty),
  ];
  const a = fields(left);
  const b = fields(right);
  for (let index = 0; index < a.length; index += 1) {
    const compared = Buffer.compare(
      Buffer.from(a[index] ?? "", "utf8"),
      Buffer.from(b[index] ?? "", "utf8"),
    );
    if (compared !== 0) return compared;
  }
  return 0;
}

function validEnvironment(value: unknown): value is EnvironmentEvidence {
  if (!value || typeof value !== "object") return false;
  const row = value as Partial<EnvironmentEvidence>;
  return (
    [row.os, row.git, row.node, row.autocrlf, row.result_sha256].every(
      (v) => typeof v === "string",
    ) &&
    /^[0-9a-f]{64}$/.test(row.result_sha256 ?? "") &&
    typeof row.status_porcelain_empty === "boolean"
  );
}

function recordOutcome(input: {
  result: VerificationResult;
  environments: EnvironmentEvidence[];
  independentChecks?: Record<string, CheckStatus>;
  rpChecks?: Record<string, CheckStatus>;
}): Outcome {
  if (!input || typeof input !== "object") return failed("input_missing", ["input"]);
  const independent = checks(input.independentChecks, CHECK_KEYS);
  const rp = checks(input.rpChecks, RP_KEYS);
  if (!validResult(input.result) || !independent || !rp)
    return failed("input_missing", ["result or check evidence"]);
  const resultSha = sha256(stableJson(input.result));
  if (
    !Array.isArray(input.environments) ||
    input.environments.some((environment) => !validEnvironment(environment))
  )
    return failed("input_missing", ["environments"]);
  const environments = [...input.environments].sort(compareEnvironment);
  if (environments.length === 0) return failed("input_missing", ["environments"]);
  if (environments.some((environment) => environment.result_sha256 !== resultSha))
    return {
      exit: 3,
      classification: "nondeterministic",
      ok: false,
      missing: [],
      result: input.result,
      result_sha256: resultSha,
      environments,
    };
  const rerunDiff = Number(input.result.expected_tree !== input.result.rerun_expected_tree);
  if (input.result.rerun_diff !== rerunDiff)
    return {
      exit: 3,
      classification: "nondeterministic",
      ok: false,
      missing: [],
      result: input.result,
      result_sha256: resultSha,
      environments,
    };
  if (environments.some((environment) => !environment.status_porcelain_empty))
    return {
      exit: 2,
      classification: "checkout_dirty",
      ok: false,
      missing: [],
      result: input.result,
      result_sha256: resultSha,
      environments,
    };
  if (input.result.rerun_diff !== 0)
    return {
      exit: 3,
      classification: "nondeterministic",
      ok: false,
      missing: [],
      result: input.result,
      result_sha256: resultSha,
      environments,
    };
  const anyFailure =
    !input.result.match ||
    Object.values(independent).includes("fail") ||
    Object.values(rp).includes("fail");
  const uniqueEnvironments = new Set(
    environments.map((e) =>
      stableJson({ os: e.os, autocrlf: e.autocrlf, git: e.git, node: e.node }),
    ),
  );
  const trustedInputs = input.result.inputs;
  const hasTrustedBaseline =
    /^[0-9a-f]{40}$/.test(trustedInputs.trusted_base ?? "") &&
    /^[0-9a-f]{40}$/.test(trustedInputs.effective_tree ?? "") &&
    Array.isArray(trustedInputs.overlaid_paths) &&
    trustedInputs.overlaid_paths.every((path) => typeof path === "string");
  const complete =
    hasTrustedBaseline &&
    uniqueEnvironments.size >= 2 &&
    Object.values(independent).every((status) => status === "pass") &&
    Object.values(rp).every((status) => status === "pass") &&
    input.result.rerun_diff === 0;
  const verdict = anyFailure ? "failure" : complete ? "success" : "partial";
  const record: VerificationRecord = {
    environments,
    independent_checks: independent,
    kind: "tree_hash_verification",
    result: input.result,
    result_sha256: resultSha,
    schema_version: 1,
    verdict,
  };
  const text = stableJson(record);
  return {
    exit: verdict === "failure" ? (input.result.match ? 1 : 1) : 0,
    classification: verdict === "failure" ? "tree_mismatch" : undefined,
    ok: verdict !== "failure",
    missing: [],
    result: input.result,
    record,
    verdict,
    environments,
    result_sha256: resultSha,
    text,
    json: text,
    report: {
      counts: input.result.mismatch.counts,
      causeCandidates: causeCandidates(input.result.mismatch.counts),
    },
    stderr: "",
  };
}

export function buildVerificationRecord(input: {
  result: VerificationResult;
  environments: EnvironmentEvidence[];
  independentChecks?: Record<string, CheckStatus>;
  rpChecks?: Record<string, CheckStatus>;
}): Outcome {
  return recordOutcome(input);
}

export function verifyDeterminism(input: {
  runs: { result: VerificationResult; environment: EnvironmentEvidence }[];
}): Outcome {
  if (!input || !Array.isArray(input.runs) || !input.runs.length)
    return failed("input_missing", ["runs"]);
  if (
    input.runs.some((run) => !run || !validResult(run.result) || !validEnvironment(run.environment))
  )
    return failed("input_missing", ["run evidence"]);
  const results = input.runs.map((run) => stableJson(run.result));
  const environments = input.runs.map((run) => run.environment).sort(compareEnvironment);
  if (environments.some((environment) => !environment.status_porcelain_empty))
    return {
      exit: 2,
      classification: "checkout_dirty",
      ok: false,
      missing: [],
      environments,
    };
  if (
    new Set(results).size > 1 ||
    input.runs.some((run, index) => run.environment.result_sha256 !== sha256(results[index] ?? ""))
  ) {
    return {
      exit: 3,
      classification: "nondeterministic",
      ok: false,
      missing: [],
      environments,
      result: input.runs[0]?.result,
      result_sha256: sha256(results[0] ?? ""),
    };
  }
  return {
    exit: 0,
    ok: true,
    missing: [],
    result: input.runs[0]?.result,
    result_sha256: sha256(results[0] ?? ""),
    environments,
    verdict:
      new Set(
        environments.map((e) =>
          stableJson({ os: e.os, autocrlf: e.autocrlf, git: e.git, node: e.node }),
        ),
      ).size < 2
        ? "partial"
        : undefined,
  };
}
