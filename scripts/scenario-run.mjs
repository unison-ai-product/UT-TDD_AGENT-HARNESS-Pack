import "../src/runtime/windows-hide.ts";
// 共通の実証シナリオ ランナー (Issue #2470)。契約: dev/docs/design/harness/L6-function-design/scenario-run.md、
// oracle: CANDIDATE-U-SCNRUN-001〜014 (dev/docs/test-design/harness/L7-unit/L7-scenario-run-test-design.md)。
// step の生ログと終了コードを 1 つの run-id の下に残し、AC ごとのシートへ投影する。AC の合否は書かない (判定は非著者)。
// Usage: node dev/scripts/scenario-run.mjs --manifest <json> --evidence <既存の絶対 path、repo の外>
// Exit: 0 全 step が想定の終了コード、1 不一致あり、2 入力不正 (証跡を書かない)。
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { arch, platform, release } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { validateEvidenceRoot } from "../src/acceptance/e4-phase-evidence.ts";
import { hasHumanStepPhrase } from "../src/lint/acceptance-human-step.ts";
import { cleanGitEnvironment } from "../src/restructure/tree-hash-support.ts";
import { EXIT } from "./at-restructure-upgrade-083.mjs";

const SHA = /^[0-9a-f]{40}$/;

class Rejected extends Error {}

function reject(reason) {
  throw new Rejected(reason);
}

const isText = (value) => typeof value === "string";
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/** 型の不一致も L6 §4.1 の語彙で拒否する。理由は、値の置き場 (全体・step・条件) で決める。 */
function requireShape(ok, reason) {
  if (!ok) reject(reason);
}

function requireRecord(value, keys, reason) {
  requireShape(isRecord(value), reason);
  if (Object.keys(value).some((key) => !keys.includes(key))) reject("scenario_unknown_key");
}

function checkStep(step) {
  const reason = "scenario_step_empty";
  requireRecord(step, ["id", "cmd", "expectExit"], reason);
  requireShape(isText(step.id) && typeof step.expectExit === "number", reason);
  requireShape(Array.isArray(step.cmd) && step.cmd.length > 0 && step.cmd.every(isText), reason);
  if (step.cmd.some(hasHumanStepPhrase)) reject("scenario_human_step");
}

function checkCondition(entry, stepIds) {
  const reason = "scenario_condition_unobserved";
  requireRecord(entry, ["ac", "condition", "observes", "inapplicable"], reason);
  requireShape(isText(entry.ac) && isText(entry.condition) && Array.isArray(entry.observes), reason);
  if (entry.inapplicable !== undefined) {
    requireRecord(entry.inapplicable, ["reason"], reason);
    const note = entry.inapplicable.reason;
    requireShape(isText(note) && note.trim() !== "", reason);
  } else requireShape(entry.observes.length > 0, reason);
  if (entry.observes.some((id) => !stepIds.has(id))) reject("scenario_observes_unknown_step");
}

export function loadScenarioManifest(raw) {
  try {
    requireRecord(raw, ["scenario", "steps", "acs"], "scenario_unknown_key");
    requireShape(isText(raw.scenario), "scenario_unknown_key");
    requireShape(Array.isArray(raw.steps), "scenario_step_empty");
    requireShape(Array.isArray(raw.acs), "scenario_condition_unobserved");
    raw.steps.forEach(checkStep);
    const stepIds = new Set(raw.steps.map((step) => step.id));
    if (stepIds.size !== raw.steps.length) reject("scenario_step_duplicate");
    for (const entry of raw.acs) checkCondition(entry, stepIds);
    const conditions = new Set(raw.acs.map((entry) => JSON.stringify([entry.ac, entry.condition])));
    if (conditions.size !== raw.acs.length) reject("scenario_condition_duplicate");
    return { ok: true, manifest: raw };
  } catch (error) {
    if (error instanceof Rejected) return { ok: false, reason: error.message };
    throw error;
  }
}

const PLAIN_NAME = /^[A-Za-z0-9_.-]{1,64}$/;
const PLAIN_AC = /^AC-[0-9]{1,32}$/;

/**
 * 識別子は制限せず、path の 1 要素に使うときだけ名前を作る。通常の形はそのまま、それ以外は sha256 にする。
 * 大小の区別・予約名・長さは file system で違うので、名前だけで区別する AC は通常の形を狭く取る。
 */
function fileName(text, plain = PLAIN_NAME) {
  if (plain.test(text)) return text;
  return `sha256-${createHash("sha256").update(JSON.stringify(text)).digest("hex")}`;
}

const observationId = (index, stepId) => `${String(index + 1).padStart(2, "0")}-${stepId}`;

export function collectObservations(steps) {
  return steps.map((step, index) => ({
    obs_id: observationId(index, step.id),
    step: step.id,
    exit: step.exit,
    expect_exit: step.expectExit,
    matched: step.exit === step.expectExit,
  }));
}

export function projectAcSheets(manifest, observations) {
  const obsIds = new Map(observations.map((entry) => [entry.step, entry.obs_id]));
  const sheets = new Map();
  for (const { ac, condition, observes, inapplicable } of manifest.acs) {
    if (!sheets.has(ac)) sheets.set(ac, { ac, conditions: { __proto__: null }, judge: null });
    sheets.get(ac).conditions[condition] = inapplicable
      ? { observes: [], verdict: "N/A", reason: inapplicable.reason }
      : { observes: observes.map((id) => obsIds.get(id)), verdict: "NOT-RUN" };
  }
  return [...sheets.values()];
}

function resolveSha(resolveHead) {
  let sha;
  try {
    sha = resolveHead();
  } catch {
    reject("scenario_head_unresolved");
  }
  return isText(sha) && SHA.test(sha) ? sha : reject("scenario_head_unresolved");
}

/** `validateEvidenceRoot` は repo 内の絶対 path も通すので、repo の外であることを続けて確かめる (L6 §4.2)。 */
function resolveEvidenceRoot(evidenceRoot, repoRoot) {
  let canonical;
  let rel;
  try {
    canonical = validateEvidenceRoot(evidenceRoot);
    rel = relative(realpathSync.native(repoRoot), realpathSync.native(canonical));
  } catch {
    reject("scenario_evidence_root_invalid");
  }
  const outside = rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
  return outside ? canonical : reject("scenario_evidence_root_invalid");
}

function createRunDir(root, runId) {
  const runDir = join(root, fileName(runId));
  try {
    mkdirSync(runDir);
  } catch (error) {
    if (error.code === "EEXIST") reject("scenario_run_exists");
    throw error;
  }
  return runDir;
}

const writeNew = (path, text) => writeFileSync(path, text, { flag: "wx" });
const toJson = (value) => `${JSON.stringify(value, null, 2)}\n`;

/** 出力は file descriptor へ直接流し、加工も切り詰めもしない。起動不能や signal 終了の exit は null。 */
function executeStep(step, prefix, { repoRoot, now }) {
  const startedAt = now().toISOString();
  const stdout = openSync(`${prefix}.stdout`, "wx");
  const stderr = openSync(`${prefix}.stderr`, "wx");
  let child;
  try {
    child = spawnSync(step.cmd[0], step.cmd.slice(1), {
      cwd: repoRoot,
      stdio: ["ignore", stdout, stderr],
      windowsHide: true,
    });
  } catch (error) {
    // NUL を含む引数などは spawnSync が例外にする。起動の失敗として観測に残し、後続を続ける。
    child = { status: null, error };
  } finally {
    closeSync(stdout);
    closeSync(stderr);
  }
  writeNew(`${prefix}.exit`, `${child.status}\n`);
  const failure = child.error?.code ?? child.signal;
  const times = { id: step.id, started_at: startedAt, ended_at: now().toISOString() };
  return { exit: child.status, record: failure ? { ...times, failure } : times };
}

function runVerified(manifest, ports) {
  const sha = resolveSha(ports.resolveHead);
  const root = resolveEvidenceRoot(ports.evidenceRoot, ports.repoRoot);
  const stamp = ports.now().toISOString().slice(0, 19).replace(/[-:]/g, "");
  const runId = `${manifest.scenario}-${stamp}-${sha.slice(0, 9)}`;
  const runDir = createRunDir(root, runId);
  mkdirSync(join(runDir, "steps"));
  mkdirSync(join(runDir, "ac"));
  const executed = manifest.steps.map((step, index) => ({
    id: step.id,
    expectExit: step.expectExit,
    ...executeStep(step, join(runDir, "steps", observationId(index, fileName(step.id))), ports),
  }));
  const observations = collectObservations(executed);
  writeNew(
    join(runDir, "observations.jsonl"),
    observations.map((entry) => `${JSON.stringify(entry)}\n`).join(""),
  );
  for (const sheet of projectAcSheets(manifest, observations)) {
    writeNew(join(runDir, "ac", `${fileName(sheet.ac, PLAIN_AC)}.json`), toJson(sheet));
  }
  const environment = { node: process.version, os: `${platform()} ${release()} ${arch()}` };
  const steps = executed.map((entry) => entry.record);
  writeNew(
    join(runDir, "run.json"),
    toJson({ run_id: runId, sha, ...environment, scenario: manifest.scenario, steps }),
  );
  const exit = observations.every((entry) => entry.matched) ? EXIT.PASS : EXIT.CHECK;
  return { exit, runId, runDir };
}

/** ports: { repoRoot, evidenceRoot, resolveHead(), now() }。入力不正は EXIT.INPUT と reason を返し、何も書かない。 */
export function runScenario(manifest, ports) {
  try {
    return runVerified(manifest, ports);
  } catch (error) {
    if (error instanceof Rejected) return { exit: EXIT.INPUT, reason: error.message };
    throw error;
  }
}

function git(cwd, ...args) {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: cleanGitEnvironment(),
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  }).trim();
}

/** 追跡 file が HEAD と違う tree の実行は、HEAD の証跡にならないので SHA を返さない。 */
function exactHead(repoRoot) {
  if (git(repoRoot, "status", "--porcelain", "--untracked-files=no") !== "") {
    throw new Error("tracked files differ from HEAD");
  }
  return git(repoRoot, "rev-parse", "HEAD");
}

function parseArgs(argv) {
  const usage = "usage: --manifest <json> --evidence <existing absolute dir outside the repo>";
  const options = new Map();
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    if (!["--manifest", "--evidence"].includes(flag) || options.has(flag)) reject(usage);
    options.set(flag, argv[index + 1]);
  }
  const [manifestPath, evidenceRoot] = [options.get("--manifest"), options.get("--evidence")];
  if (!manifestPath || !evidenceRoot) reject(usage);
  return { manifestPath, evidenceRoot };
}

export function main(argv, cwd = process.cwd()) {
  const log = (message) => process.stderr.write(`[scenario-run] ${message}\n`);
  try {
    const { manifestPath, evidenceRoot } = parseArgs(argv);
    const loaded = loadScenarioManifest(JSON.parse(readFileSync(resolve(cwd, manifestPath), "utf8")));
    if (!loaded.ok) reject(loaded.reason);
    const repoRoot = git(cwd, "rev-parse", "--show-toplevel");
    const result = runScenario(loaded.manifest, {
      repoRoot,
      evidenceRoot,
      resolveHead: () => exactHead(repoRoot),
      now: () => new Date(),
    });
    log(result.reason ?? `exit ${result.exit}: ${result.runDir}`);
    return result.exit;
  } catch (error) {
    log(error.message);
    return EXIT.INPUT;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}
