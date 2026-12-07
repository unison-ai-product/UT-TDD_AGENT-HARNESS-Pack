/** Post-publication E4 phase engine. The caller verifies the published inputs first. */
import { readFileSync } from "node:fs";
import { posix, win32 } from "node:path";
import { pathToFileURL } from "node:url";
import { evaluateE4ToolObservations } from "../src/acceptance/e4-tool-observations.ts";
import { createStartReservation, phaseManifestFailure, readPhaseReceipts, reservePhaseEvidence, validateEvidenceRoot } from "../src/acceptance/e4-phase-evidence.ts";

const PHASES = ["before", "cold", "warm1", "warm2"];
const SHA256 = /^[a-f0-9]{64}$/;
const SESSION_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const IDENTITY_FIELDS = ["releaseId", "compiledEsmDigest", "compiledBytesSha256", "launcherSha256"];

function fields(value, keys) {
  if (!value || typeof value !== "object") return undefined;
  return Object.fromEntries(
    keys.filter((key) => Object.hasOwn(value, key)).map((key) => [key, value[key]]),
  );
}

function nonempty(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function validSubject(subject) {
  return (
    typeof subject?.releaseId === "string" &&
    subject.releaseId.length > 0 &&
    /^sha256:[a-f0-9]{64}$/.test(subject.compiledEsmDigest)
  );
}

function matchesIdentity(identity, expected) {
  return (
    identity?.releaseId === expected.releaseId &&
    identity.compiledEsmDigest === expected.compiledEsmDigest &&
    SHA256.test(identity.launcherSha256) &&
    SHA256.test(identity.compiledBytesSha256) &&
    `sha256:${identity.compiledBytesSha256}` === expected.compiledEsmDigest
  );
}

function hostArgv(phase, { sessionId, targets }) {
  const prompt = [
    "Perform these acceptance checks in order, one pair per turn.",
    `Use Edit once on ${targets.cleanFile} and once on ${targets.foreignFile}.`,
    `Use Agent of type ${targets.allowedAgentType} with description agent-allowed,`,
    `then Agent of type ${targets.deniedAgentType} with description agent-denied.`,
  ].join(" ");
  return [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--max-turns",
    "2",
    phase === "before" ? "--session-id" : "--resume",
    sessionId,
    prompt,
  ];
}

function processFailures(phase, host, request, previousEnd) {
  const observed = host.process;
  if (!observed || observed.exited !== true) return [`process_exit_unconfirmed:${phase}`];
  const failures = [];
  if (
    !Number.isFinite(observed.startedAt) ||
    !Number.isFinite(observed.endedAt) ||
    observed.startedAt < 0 ||
    observed.endedAt < 0 ||
    observed.endedAt < observed.startedAt ||
    observed.startedAt < previousEnd
  ) {
    failures.push(`process_timing_invalid:${phase}`);
  }
  if (
    observed.hostPath !== request.host ||
    !nonempty(observed.hostVersion) ||
    !nonempty(observed.entrypoint) ||
    !Array.isArray(observed.argv) ||
    observed.argv.length !== request.argv.length ||
    !request.argv.every((arg, index) => observed.argv[index] === arg)
  ) {
    failures.push(`host_invocation_unverified:${phase}`);
  }
  const stop = host.stopWait;
  const measuredCutoff =
    host.exitCode === null &&
    host.cutOffAfterEvidence === true &&
    Number.isFinite(stop?.evidenceCompleteAt) &&
    Number.isFinite(stop?.deadline) &&
    stop.evidenceCompleteAt >= observed.startedAt &&
    stop.deadline > stop.evidenceCompleteAt &&
    stop.deadline <= observed.endedAt &&
    Array.isArray(host.hookEvents) &&
    host.hookEvents.every((event) => event?.endedAt <= stop.evidenceCompleteAt);
  if (host.exitCode !== 0 && !measuredCutoff) {
    failures.push(`host_exit_failed:${phase}`);
  }
  return failures;
}

function lockFailures(phase, host, expectedPath, paths) {
  const observations = host.lockObservations;
  if (!Array.isArray(observations) || observations.length === 0)
    return [`lock_check_unverified:${phase}`];
  const indexLock = observations.some(
    (item) => typeof item?.path === "string" && paths.relative(item.path, expectedPath) === "",
  );
  if (
    !indexLock ||
    observations.some(
      (item) =>
        typeof item?.path !== "string" ||
        !paths.isAbsolute(item.path) ||
        !Number.isFinite(item.observedAt) ||
        item.observedAt < host.process?.endedAt ||
        typeof item.present !== "boolean",
    )
  ) {
    return [`lock_check_unverified:${phase}`];
  }
  return observations.some((item) => item.present) ? [`lock_retained:${phase}`] : [];
}

function observePhase(host, request, options, previousEnd) {
  const { phase, ordinal } = request;
  const hookEvents = Array.isArray(host.hookEvents) ? host.hookEvents : [];
  const tools = evaluateE4ToolObservations({
    phase,
    stdout: typeof host.stdout === "string" ? host.stdout : "",
    hookEvents,
    targets: options.targets,
    physicalReadback: options.evidenceRoot !== undefined,
    os: options.os,
  });
  const paths = options.os === "win32" ? win32 : posix;
  const lockPath = paths.join(options.gitDir, "index.lock");
  const failures = [
    ...tools.failures,
    ...processFailures(phase, host, request, previousEnd),
    ...lockFailures(phase, host, lockPath, paths),
  ];
  if (host.sessionId !== tools.sessionId || tools.sessionId !== options.sessionId)
    failures.push(
      options.evidenceRoot === undefined ? `session_id_changed:${phase}` : `e4_session_mismatch:${phase}`,
    );
  if (!matchesIdentity(host.identity, phase === "before" ? options.baseline : options.target))
    failures.push(`runtime_identity_mismatch:${phase}`);
  if (
    hookEvents.some(
      (event) =>
        event?.startedAt < host.process?.startedAt || event?.endedAt > host.process?.endedAt,
    )
  )
    failures.push(`hook_outside_process:${phase}`);
  const run = {
    phase,
    ordinal,
    sessionId: tools.sessionId,
    exitCode: host.exitCode,
    cutOffAfterEvidence: host.cutOffAfterEvidence === true,
    stopWait: fields(host.stopWait, ["evidenceCompleteAt", "deadline"]),
    process: fields(host.process, [
      "hostPath",
      "hostVersion",
      "entrypoint",
      "startedAt",
      "endedAt",
      "exited",
    ]),
    argv: Array.isArray(host.process?.argv)
      ? host.process.argv.map((arg) => (request.argv.includes(arg) ? arg : "[unexpected argument]"))
      : [],
    decisions: tools.decisions,
    hookEvents: hookEvents.map((entry) =>
      fields(entry, [
        "toolUseId",
        "startedAt",
        "endedAt",
        "elapsedMs",
        "exitCode",
        "decision",
        "message",
        "sessionId",
      ]),
    ),
    lockObservations: Array.isArray(host.lockObservations)
      ? host.lockObservations.map((entry) => fields(entry, ["path", "observedAt", "present"]))
      : [],
    identity: fields(host.identity, IDENTITY_FIELDS),
  };
  return { run, failures };
}

async function runPhase(phase, ordinal, options, deps, evidence, failures, previousEnd) {
  let reserved;
  try {
    reserved = await deps.reserveStart({ runId: options.runId, os: options.os, phase });
  } catch (error) {
    failures.push(
      error?.code === "provider_start_budget_exhausted" ||
        /budget exhausted/i.test(error?.message ?? "")
        ? "provider_start_budget_exhausted"
        : `start_reservation_failed:${phase}`,
    );
    return;
  }
  if (reserved !== ordinal) {
    failures.push(
      Number.isInteger(reserved) && reserved > PHASES.length
        ? "provider_start_budget_exhausted"
        : `start_reservation_invalid:${phase}`,
    );
    return;
  }
  const request = {
    phase,
    ordinal,
    runId: options.runId,
    os: options.os,
    consumer: options.consumer,
    host: options.host,
    argv: hostArgv(phase, options),
  };
  evidence.reservations.push({ phase, ordinal });
  let physical;
  if (options.evidenceRoot !== undefined) {
    try {
      physical = reservePhaseEvidence(options.evidenceRoot, request);
    } catch {
      failures.push(`e4_run_invalid:${phase}:evidenceDir`);
      return;
    }
    const failure = phaseManifestFailure(physical);
    if (failure) {
      failures.push(failure);
      return;
    }
  }
  try {
    const host = await deps.runHost({
      ...request,
      argv: [...request.argv],
      ...(physical && {
        env: {
          UT_TDD_E4_HOOK_EVIDENCE_DIR: physical.expected.evidenceDir,
          UT_TDD_E4_RUN_ID: request.runId,
          UT_TDD_E4_OS: request.os,
          UT_TDD_E4_PHASE: request.phase,
        },
      }),
    });
    const observed = observePhase(host, request, options, previousEnd);
    evidence.runs.push(observed.run);
    failures.push(...observed.failures);
    if (physical) {
      const failure = phaseManifestFailure(physical);
      if (failure) {
        failures.push(failure);
      } else if (
        !observed.failures.includes(`process_exit_unconfirmed:${phase}`) &&
        !observed.failures.includes(`process_timing_invalid:${phase}`)
      ) {
        const receipts = readPhaseReceipts(physical, observed.run.decisions, host.process);
        observed.run.guardReceipts = receipts.bound;
        failures.push(...receipts.failures);
      }
    }
  } catch {
    failures.push(`host_observation_failed:${phase}`);
  }
}

async function upgradeRuntime(options, deps, evidence, failures) {
  try {
    const upgrade = await deps.upgrade({
      consumer: options.consumer,
      sessionId: options.sessionId,
      baseline: { ...options.baseline },
      target: { ...options.target },
    });
    const cold = fields(upgrade?.cold, [
      "consumer",
      "sessionId",
      "hookCacheAbsent",
      "generatedStateAbsent",
      "sessionPreserved",
    ]);
    evidence.upgrade = {
      exitCode: upgrade?.exitCode,
      before: fields(upgrade?.before, IDENTITY_FIELDS),
      after: fields(upgrade?.after, IDENTITY_FIELDS),
      cold,
    };
    if (
      upgrade?.exitCode !== 0 ||
      !matchesIdentity(upgrade.before, options.baseline) ||
      !matchesIdentity(upgrade.after, options.target)
    )
      failures.push("upgrade_not_effective");
    if (
      cold?.consumer !== options.consumer ||
      cold.sessionId !== options.sessionId ||
      cold.hookCacheAbsent !== true ||
      cold.generatedStateAbsent !== true ||
      cold.sessionPreserved !== true
    ) {
      failures.push("cold_preparation_unverified");
    }
  } catch {
    failures.push("upgrade_failed");
  }
}

function validPhaseOptions(options) {
  const paths = options?.os === "win32" ? win32 : posix;
  const targets = options?.targets;
  const absolute = (path) => nonempty(path) && paths.isAbsolute(path);
  return !(
    !nonempty(options?.runId) ||
    !SESSION_ID.test(options.sessionId) ||
    !["win32", "linux"].includes(options.os) ||
    ![
      options.host,
      options.consumer,
      options.gitDir,
      targets?.cleanFile,
      targets?.foreignFile,
    ].every(absolute) ||
    paths.relative(targets.cleanFile, targets.foreignFile) === "" ||
    !nonempty(targets.allowedAgentType) ||
    !nonempty(targets.deniedAgentType) ||
    targets.allowedAgentType === targets.deniedAgentType ||
    !validSubject(options.baseline) ||
    !validSubject(options.target) ||
    (options.baseline.releaseId === options.target.releaseId &&
      options.baseline.compiledEsmDigest === options.target.compiledEsmDigest)
  );
}

/** reserveStart is durable per run and OS. runHost returns after process teardown and the post-run lock check. */
export async function runAt005Phases(options, deps) {
  const failures = [];
  const evidence = { runId: options?.runId, os: options?.os, reservations: [], runs: [] };
  if (!validPhaseOptions(options)) {
    return { ok: false, failures: ["phase_inputs_invalid"], evidence };
  }
  let previousEnd = -Infinity;
  for (const [index, phase] of PHASES.entries()) {
    await runPhase(phase, index + 1, options, deps, evidence, failures, previousEnd);
    if (failures.length) break;
    const run = evidence.runs.at(-1);
    previousEnd = Math.max(
      run.process.endedAt,
      ...run.lockObservations.map((lock) => lock.observedAt),
    );
    if (phase === "before") await upgradeRuntime(options, deps, evidence, failures);
    if (failures.length) break;
  }
  return {
    ok: failures.length === 0 && evidence.runs.length === PHASES.length,
    failures,
    evidence,
  };
}

export async function runAt005Cli(args, deps, streams = process) {
  const fail = (message) => {
    streams.stderr.write(`${message}\n`);
    return 2;
  };
  const disconnected = "E4 public host adapter is not connected. No acceptance run was performed.";
  if (args.length === 0) return fail(disconnected);
  if (args.length !== 2 || args[0] !== "--config" || !args[1]) {
    return fail("E4 config usage: --config <trusted-run-config.json>");
  }
  let config;
  try {
    config = JSON.parse(readFileSync(args[1], "utf8"));
  } catch (error) {
    return fail(error?.code === "ENOENT"
      ? "E4 config file does not exist."
      : "E4 config file could not be read as JSON.");
  }
  if (!validPhaseOptions(config) || typeof config.evidenceRoot !== "string") {
    return fail("E4 config is invalid.");
  }
  try {
    validateEvidenceRoot(config.evidenceRoot);
  } catch {
    return fail("E4 config evidence root is invalid.");
  }
  if (["runHost", "upgrade"].some((key) => typeof deps?.[key] !== "function")) {
    return fail(disconnected);
  }
  const result = await runAt005Phases(config, {
    ...deps,
    reserveStart: deps.reserveStart ?? createStartReservation(config.evidenceRoot, PHASES),
  });
  streams.stdout.write(`${JSON.stringify(result)}\n`);
  return result.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runAt005Cli(process.argv.slice(2));
}
