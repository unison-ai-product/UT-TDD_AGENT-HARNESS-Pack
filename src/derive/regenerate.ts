/**
 * 派生する一覧の再生成 (UTV4-FR-080 / UTV4-AC-096)。契約は
 * dev/docs/design/harness/L6-function-design/derived-regeneration.md。
 *
 * 決定性 (L6 §4): 出力は source のバイトと generator の版だけで決まる。この module は環境変数・cwd・
 * 時刻・乱数・OS・locale に触れない。読み取りは注入した reader (`input.read`) だけ、書き込みは
 * 注入した io (`applyRegeneratePlan` の第 2 引数) だけで行う。
 */
import { createHash } from "node:crypto";
import { analyzeRegenerateCiWiring } from "./ci-wiring.ts";

export { analyzeRegenerateCiWiring };

export interface RegisteredEntry {
  id: string;
  output: string;
  sources: string[];
  generator: string;
  format: "markdown";
  [extra: string]: unknown;
}
export type Generator = (sources: { path: string; text: string }[]) => string;
export interface CommandSurface {
  cli: { name: string; derivedWriter: boolean }[];
  scripts: { path: string; text: string }[];
  packageScripts: Record<string, string>;
  workflows: { name: string; text: string }[];
}
export interface RegenerateInput {
  registry: RegisteredEntry[];
  read: (path: string) => string | null;
  /** 実体 path (symlink / junction の先) が repo 外に出るか。注入しなければ検査しない。 */
  escapes?: (path: string) => boolean;
  generators: Record<string, Generator>;
  commandSurface: CommandSurface;
  scan: { path: string; head: string }[];
  only?: string;
}
export interface Finding {
  rule: string;
  subject: string;
  reason?: string;
}
export interface PlanEntry {
  id: string;
  output: string;
  expected: string;
  actual: string | null;
  status: "unchanged" | "differs" | "absent" | "protected";
}
export interface RegeneratePlan {
  entries: PlanEntry[];
  findings: Finding[];
  writable: boolean;
}
export interface RegenerateIo {
  writeFile: (path: string, text: string) => void;
}
export interface RegenerateResult {
  schema_version: "regenerate-result.v1";
  mode: "write" | "check";
  changed: { id: string; output: string; overwrittenManualEdit: boolean }[];
  unchanged: string[];
  findings: Finding[];
  ok: boolean;
}
export type MarkerParse =
  | { kind: "none" }
  | { kind: "candidate-no-forbid" }
  | { kind: "identity-invalid" }
  | { kind: "complete"; id: string; generator: string; digest: string };

const MARKER_LINES = 5;
const EXECUTION_FIELDS = ["command", "script", "run", "exec", "cmd", "shell"];
const OUTPUT_LEVEL_RULES = new Set([
  "derived-stale",
  "derived-source-identity-missing",
  "derived-source-identity-mismatch",
]);

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const toLf = (text: string): string => text.replace(/\r\n/g, "\n");

/** code point 昇順 (localeCompare を使わない)。 */
export function compareCodePoints(a: string, b: string): number {
  const left = Array.from(a);
  const right = Array.from(b);
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const diff = (left[index]?.codePointAt(0) ?? 0) - (right[index]?.codePointAt(0) ?? 0);
    if (diff !== 0) return diff;
  }
  return left.length - right.length;
}

function sortFindings(findings: Finding[]): Finding[] {
  return [...findings].sort(
    (a, b) => compareCodePoints(a.rule, b.rule) || compareCodePoints(a.subject, b.subject),
  );
}

// ---- 印 (L6 §3) ----

export function parseDerivedMarker(head: string): MarkerParse {
  const lines = head.split("\n").slice(0, MARKER_LINES);
  const line = lines.find((candidate) => candidate.includes("ut-tdd:derived"));
  if (line === undefined) return { kind: "none" };
  if (!line.includes("編集禁止")) return { kind: "candidate-no-forbid" };
  const id = /\| id=(\S+) \|/.exec(line)?.[1];
  const generator = /\| generator=(\S+@\d+) \|/.exec(line)?.[1];
  const digest = /\| source_digest=sha256:([0-9a-f]{64})(?= \|)/.exec(line)?.[1];
  if (!line.includes("ut-tdd:derived v1 |") || !id || !generator || !digest)
    return { kind: "identity-invalid" };
  return { kind: "complete", id, generator, digest };
}

export function isDerivedFile(path: string, registry: RegisteredEntry[], head: string): boolean {
  return (
    registry.some((entry) => entry.output === path) || parseDerivedMarker(head).kind !== "none"
  );
}

function sourceDigest(generator: string, sources: { path: string; text: string }[]): string {
  const lines = sources.map((source) => `${source.path}\t${sha256(toLf(source.text))}\n`).join("");
  return sha256(`${generator}\n${lines}`);
}

function markerLine(entry: RegisteredEntry, digest: string): string {
  return `<!-- ut-tdd:derived v1 | id=${entry.id} | generator=${entry.generator} | source_digest=sha256:${digest} | 編集禁止: \`ut-tdd regenerate\` で再生成する -->`;
}

function renderDerived(entry: RegisteredEntry, digest: string, body: string): string {
  return `${markerLine(entry, digest)}\n\n${toLf(body).replace(/\n+$/, "")}\n`;
}

// ---- 検査 (L6 §5、§6) ----

/** Windows / macOS の大小文字を区別しない file system での同一視 (重複・連鎖・禁止領域の検査用)。 */
const caseKey = (path: string): string => path.toLowerCase();

function isInvalidPath(path: string): boolean {
  return (
    path.startsWith("/") ||
    path.includes("\\") ||
    /^[A-Za-z]:/.test(path) ||
    path.split("/").some((part) => part === ".." || part === "." || part === "") ||
    caseKey(path).startsWith(".ut-tdd/") ||
    caseKey(path).startsWith("node_modules/")
  );
}

function generatorOf(input: RegenerateInput, name: string): Generator | undefined {
  return Object.hasOwn(input.generators, name) ? input.generators[name] : undefined;
}

function entryFindings(input: RegenerateInput): Finding[] {
  const findings: Finding[] = [];
  const outputs = new Map<string, number>();
  for (const entry of input.registry)
    outputs.set(caseKey(entry.output), (outputs.get(caseKey(entry.output)) ?? 0) + 1);
  const outputSet = new Set(input.registry.map((entry) => caseKey(entry.output)));
  for (const entry of input.registry) {
    if (EXECUTION_FIELDS.some((field) => field in entry))
      findings.push({ rule: "derived-multiple-commands", subject: entry.id });
    if (
      [entry.output, ...entry.sources].some(isInvalidPath) ||
      [entry.output, ...entry.sources].some((path) => input.escapes?.(path) === true)
    )
      findings.push({ rule: "derived-path-invalid", subject: entry.id });
    if ((outputs.get(caseKey(entry.output)) ?? 0) > 1)
      findings.push({ rule: "derived-duplicate-output", subject: entry.output });
    if (generatorOf(input, entry.generator) === undefined)
      findings.push({ rule: "derived-generator-unknown", subject: entry.id });
    if (entry.sources.some((source) => input.read(source) === null))
      findings.push({ rule: "derived-source-missing", subject: entry.id });
    if (entry.sources.some((source) => outputSet.has(caseKey(source))))
      findings.push({ rule: "derived-source-is-derived", subject: entry.id });
  }
  return findings;
}

function surfaceFindings(input: RegenerateInput): Finding[] {
  const findings: Finding[] = [];
  const { cli, scripts, packageScripts, workflows } = input.commandSurface;
  for (const command of cli)
    if (command.derivedWriter && command.name !== "regenerate")
      findings.push({ rule: "derived-multiple-commands", subject: command.name });
  const direct = (text: string) => text.includes("src/derive/generators");
  for (const script of scripts)
    if (direct(script.text))
      findings.push({ rule: "derived-multiple-commands", subject: script.path });
  for (const workflow of workflows)
    if (direct(workflow.text))
      findings.push({ rule: "derived-multiple-commands", subject: workflow.name });
  for (const [name, text] of Object.entries(packageScripts))
    if (direct(text)) findings.push({ rule: "derived-multiple-commands", subject: name });
  return findings;
}

function readSources(input: RegenerateInput, entry: RegisteredEntry) {
  const sources: { path: string; text: string }[] = [];
  for (const path of [...entry.sources].sort(compareCodePoints)) {
    const text = input.read(path);
    if (text === null) return null;
    sources.push({ path, text: toLf(text) });
  }
  return sources;
}

interface Built {
  entry: RegisteredEntry;
  expected: string;
  digest: string;
}

function build(input: RegenerateInput, entry: RegisteredEntry, findings: Finding[]): Built | null {
  const generate = generatorOf(input, entry.generator);
  const sources = readSources(input, entry);
  if (generate === undefined || sources === null) return null;
  const first = generate(sources);
  if (generate(sources) !== first) {
    findings.push({ rule: "derived-nondeterministic", subject: entry.id });
    return null;
  }
  const digest = sourceDigest(entry.generator, sources);
  return { entry, expected: renderDerived(entry, digest, first), digest };
}

function classify(
  built: Built,
  actual: string | null,
): { status: PlanEntry["status"]; finding?: Finding } {
  const subject = built.entry.output;
  if (actual === null)
    return {
      status: "absent",
      finding: { rule: "derived-stale", subject, reason: "output-absent" },
    };
  const parsed = parseDerivedMarker(actual.replace(/\r\n/g, "\n"));
  if (parsed.kind === "none" || parsed.kind === "candidate-no-forbid")
    return { status: "protected", finding: { rule: "derived-marker-missing", subject } };
  if (parsed.kind === "identity-invalid")
    return { status: "differs", finding: { rule: "derived-source-identity-missing", subject } };
  if (
    parsed.id !== built.entry.id ||
    parsed.generator !== built.entry.generator ||
    parsed.digest !== built.digest
  )
    return { status: "differs", finding: { rule: "derived-source-identity-mismatch", subject } };
  if (actual !== built.expected)
    return { status: "differs", finding: { rule: "derived-stale", subject } };
  return { status: "unchanged" };
}

function unregistered(input: RegenerateInput): Finding[] {
  const registered = new Set(input.registry.map((entry) => entry.output));
  const found: Finding[] = [];
  for (const file of input.scan) {
    if (registered.has(file.path)) continue;
    const kind = parseDerivedMarker(file.head).kind;
    if (kind === "complete" || kind === "identity-invalid")
      found.push({ rule: "derived-unregistered", subject: file.path });
  }
  return found;
}

export function planRegenerate(input: RegenerateInput): RegeneratePlan {
  const findings = [...entryFindings(input), ...surfaceFindings(input), ...unregistered(input)];
  const entries: PlanEntry[] = [];
  const scoped = input.registry.filter(
    (entry) => input.only === undefined || entry.id === input.only,
  );
  for (const entry of scoped) {
    const built = build(input, entry, findings);
    if (built === null) continue;
    const actual = input.read(entry.output);
    const verdict = classify(built, actual);
    if (verdict.finding) findings.push(verdict.finding);
    entries.push({
      id: entry.id,
      output: entry.output,
      expected: built.expected,
      actual,
      status: verdict.status,
    });
  }
  // `--only` でも、登録簿・entry の違反の検査は全 entry に対して行う (nondeterministic を含む)。
  for (const entry of input.registry) if (!scoped.includes(entry)) build(input, entry, findings);
  const writable = findings.every(
    (finding) => OUTPUT_LEVEL_RULES.has(finding.rule) || finding.rule === "derived-marker-missing",
  );
  entries.sort((a, b) => compareCodePoints(a.output, b.output));
  return { entries, findings: sortFindings(findings), writable };
}

function resultOf(parts: {
  mode: "write" | "check";
  plan: RegeneratePlan;
  changedEntries: PlanEntry[];
  findings: Finding[];
}): RegenerateResult {
  const { mode, plan, changedEntries, findings } = parts;
  const byOutput = (a: { output: string }, b: { output: string }) =>
    compareCodePoints(a.output, b.output);
  return {
    schema_version: "regenerate-result.v1",
    mode,
    changed: changedEntries
      .map((entry) => ({
        id: entry.id,
        output: entry.output,
        overwrittenManualEdit: entry.actual !== null,
      }))
      .sort(byOutput),
    unchanged: plan.entries
      .filter((entry) => entry.status === "unchanged")
      .map((entry) => entry.output)
      .sort(compareCodePoints),
    findings: sortFindings(findings),
    ok: findings.length === 0,
  };
}

const isChangeable = (entry: PlanEntry) => entry.status === "differs" || entry.status === "absent";

export function checkRegeneratePlan(plan: RegeneratePlan): RegenerateResult {
  return resultOf({
    mode: "check",
    plan,
    changedEntries: plan.entries.filter(isChangeable),
    findings: plan.findings,
  });
}

export function applyRegeneratePlan(plan: RegeneratePlan, io: RegenerateIo): RegenerateResult {
  const remaining = plan.findings.filter((finding) => !OUTPUT_LEVEL_RULES.has(finding.rule));
  if (!plan.writable)
    return resultOf({ mode: "write", plan, changedEntries: [], findings: remaining });
  const changed = plan.entries.filter(isChangeable);
  for (const entry of changed) io.writeFile(entry.output, entry.expected);
  return resultOf({ mode: "write", plan, changedEntries: changed, findings: remaining });
}

export function exitCodeOf(result: RegenerateResult): 0 | 1 {
  return result.ok ? 0 : 1;
}
