import "../src/runtime/windows-hide.ts";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { checkPackBuildInputBinding } from "../src/setup/pack-build-inputs.ts";
import { createLocalGitObjectReader } from "../src/setup/release-artifact-resolver.ts";

const EVIDENCE_SCHEMA = "ut-tdd.hosted-build-input-binding/v1";
const SHA1 = /^[a-f0-9]{40}$/;

function failure(reason) {
  return { ok: false, reason };
}

function validateInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return "input must be an object";
  if (input.eventName !== "push" && input.eventName !== "workflow_dispatch")
    return "eventName must be push or workflow_dispatch";
  if (typeof input.runId !== "string" || input.runId.length === 0) return "runId must be a non-empty string";
  if (!Number.isSafeInteger(input.runAttempt) || input.runAttempt <= 0)
    return "runAttempt must be a positive integer";
  if (typeof input.tag !== "string" || input.tag.length === 0) return "tag must be a non-empty string";
  for (const name of ["sourceSha", "packC1Sha", "packC2Sha"])
    if (typeof input[name] !== "string" || !SHA1.test(input[name]))
      return `${name} must be a full lowercase commit SHA`;
  for (const name of ["sourceRoot", "packRoot", "evidenceDir", "outDir"])
    if (typeof input[name] !== "string" || input[name].length === 0) return `${name} must be a non-empty path`;
  return undefined;
}

function sameBindingEvidence(saved, expected) {
  if (!saved || typeof saved !== "object" || Array.isArray(saved)) return false;
  const { paths: savedPaths, ...savedRecord } = saved;
  const { paths: expectedPaths, ...expectedRecord } = expected;
  if (!isDeepStrictEqual(savedRecord, expectedRecord) || !Array.isArray(savedPaths)) return false;

  const remaining = new Map(expectedPaths.map((row) => [row.path, row]));
  if (remaining.size !== expectedPaths.length || savedPaths.length !== expectedPaths.length) return false;
  for (const row of savedPaths) {
    if (
      !row ||
      typeof row !== "object" ||
      Array.isArray(row) ||
      typeof row.path !== "string" ||
      !remaining.has(row.path) ||
      !isDeepStrictEqual(row, remaining.get(row.path))
    )
      return false;
    remaining.delete(row.path);
  }
  return remaining.size === 0;
}

function packageCall(input) {
  return {
    cwd: input.packRoot,
    command: process.execPath,
    args: [
      join(input.sourceRoot, "src/cli.ts"),
      "distribution",
      "package",
      "--tag",
      input.tag,
      "--out",
      input.outDir,
      "--json",
    ],
  };
}

/** Validate committed build inputs, persist and verify this attempt's evidence, then package once. */
export async function runHostedPackBuild(input, ports = {}) {
  const invalid = validateInput(input);
  if (invalid) return failure(`invalid input: ${invalid}`);
  if (!ports || typeof ports !== "object") return failure("ports are invalid");

  try {
    const git = ports.git ?? {
      sourceRepository: input.sourceRoot,
      packRepository: input.packRoot,
      ...createLocalGitObjectReader(),
    };
    const binding = await checkPackBuildInputBinding(input.sourceSha, input.packC1Sha, git);
    if (!binding.ok) return failure(`build input binding rejected: ${binding.reason}`);

    const evidencePath = join(input.evidenceDir, "build-input-binding.json");
    const evidence = {
      schema_version: EVIDENCE_SCHEMA,
      eventName: input.eventName,
      runId: input.runId,
      runAttempt: input.runAttempt,
      tag: input.tag,
      sourceSha: input.sourceSha,
      packC1Sha: input.packC1Sha,
      packC2Sha: input.packC2Sha,
      ok: true,
      count: binding.count,
      paths: binding.paths,
    };
    const bytes = `${JSON.stringify(evidence, null, 2)}\n`;
    const writeEvidence =
      ports.writeEvidence ?? ((path, contents) => writeFileSync(path, contents, { flag: "wx" }));
    const readEvidence = ports.readEvidence ?? ((path) => {
      try {
        return readFileSync(path);
      } catch (error) {
        if (error?.code === "ENOENT") return undefined;
        throw error;
      }
    });
    if (typeof writeEvidence !== "function" || typeof readEvidence !== "function")
      return failure("evidence ports are invalid");
    try {
      await writeEvidence(evidencePath, bytes);
    } catch (error) {
      return failure(`evidence write failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    let persisted;
    try {
      persisted = await readEvidence(evidencePath);
    } catch (error) {
      return failure(`evidence readback failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (persisted === undefined || persisted === null) return failure("evidence readback missing");
    let parsed;
    try {
      parsed = JSON.parse(Buffer.from(persisted).toString("utf8"));
    } catch {
      return failure("evidence readback is invalid JSON");
    }
    if (!sameBindingEvidence(parsed, evidence))
      return failure("evidence readback does not match this run and binding");

    const call = packageCall(input);
    const runPackage = ports.runPackage ?? ((request) => {
      const result = spawnSync(request.command, request.args, {
        cwd: request.cwd,
        encoding: "utf8",
        windowsHide: true,
        shell: false,
      });
      if (result.error) throw result.error;
      return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
    });
    if (typeof runPackage !== "function") return failure("package port is invalid");
    let result;
    try {
      result = await runPackage(call);
    } catch (error) {
      return failure(`package failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!result || result.status !== 0)
      return failure(`package failed${result?.stderr ? `: ${String(result.stderr).trim()}` : ""}`);
    return { ok: true, evidencePath, package: result };
  } catch (error) {
    return failure(`hosted pack build failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function main(argv) {
  if (argv.length !== 2 || argv[0] !== "--input")
    throw new Error("usage: node dev/scripts/hosted-pack-build.mjs --input <json>");
  let input;
  try {
    input = JSON.parse(readFileSync(argv[1], "utf8"));
  } catch (error) {
    throw new Error(`cannot read input JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  const result = await runHostedPackBuild(input);
  if (!result.ok) throw new Error(result.reason ?? "build rejected");
}

const entryPath = process.argv[1] ? pathToFileURL(process.argv[1]).href : "";
if (entryPath && import.meta.url === entryPath) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
