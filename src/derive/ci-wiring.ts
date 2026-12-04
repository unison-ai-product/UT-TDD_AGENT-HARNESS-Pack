/**
 * CI の配線の検査 (UTV4-FR-080 / UTV4-AC-096 (a) の「CI が fail する」、L6 §6.1)。
 * workflow の YAML だけから判定する純粋な解析で、集約 job の script を実行する部分だけが注入した
 * `runScript` を呼ぶ。実 repo は読まない。
 */
import { parse } from "yaml";

export interface CiFinding {
  rule: string;
  subject: string;
}
type Json = Record<string, unknown>;
interface CheckStep {
  workflow: string;
  jobId: string;
  job: Json;
  step: Json;
  args: string[];
}
type Workflow = { name: string; text: string };

const AGGREGATE_JOB = "harness-check";
const RESULT_REF = /^\$\{\{\s*needs\.([\w-]+)\.result\s*\}\}$/;
const ALWAYS = /^(?:\$\{\{\s*always\(\)\s*\}\}|always\(\))$/;
const SWALLOW = /(?:\|\|\s*(?:true|:|exit\s+0)|;\s*(?:true|:)\s*$|\bset\s+\+e\b)/m;

const asRecord = (value: unknown): Json =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {};
/** 未指定か明示的な false だけを「失敗を伝える」とみなす (式・true は fail-closed で検出する)。 */
const isFalse = (value: unknown): boolean =>
  value === undefined || value === false || value === "false";

function steps(job: Json): Json[] {
  return Array.isArray(job.steps) ? job.steps.map(asRecord) : [];
}

function stringEnv(value: unknown): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, entry] of Object.entries(asRecord(value))) env[key] = String(entry);
  return env;
}

function needsOf(job: Json): string[] {
  if (Array.isArray(job.needs)) return job.needs.map(String);
  return typeof job.needs === "string" ? [job.needs] : [];
}

/** 引用符・コメント・継続行を解釈して、区切り (; | & 改行) ごとの単語列に分ける。 */
function shellSegments(script: string): string[][] {
  const segments: string[][] = [];
  let words: string[] = [];
  let word: string | null = null;
  let quote: string | null = null;
  const endWord = () => {
    if (word !== null) words.push(word);
    word = null;
  };
  const endSegment = () => {
    endWord();
    if (words.length > 0) segments.push(words);
    words = [];
  };
  const text = script.replace(/\\\r?\n/g, " ");
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index] ?? "";
    if (quote !== null) {
      if (ch === quote) quote = null;
      else if (ch === "\\" && quote === '"' && index + 1 < text.length) {
        index += 1;
        word = (word ?? "") + (text[index] ?? "");
      } else word = (word ?? "") + ch;
    } else if (ch === "\\" && index + 1 < text.length) {
      index += 1;
      word = (word ?? "") + (text[index] ?? "");
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      word = word ?? "";
    } else if (ch === "#" && word === null) {
      const newline = text.indexOf("\n", index);
      index = newline === -1 ? text.length : newline - 1;
    } else if (";|&\n".includes(ch)) endSegment();
    else if (/\s/.test(ch)) endWord();
    else if (word === null && (ch === "(" || ch === "{")) continue;
    else word = (word ?? "") + ch;
  }
  endSegment();
  return segments;
}

/** ut-tdd regenerate の呼び出しごとの引数 (単語列) を取り出す。 */
function regenInvocations(run: string): string[][] {
  const found: string[][] = [];
  for (const segment of shellSegments(run)) {
    const words = segment.slice(segment.findIndex((word) => !/^[A-Za-z_]\w*=/.test(word)));
    const [first, second] = words;
    let start = -1;
    if (first === "ut-tdd") start = 1;
    else if (first === "npx" && second === "ut-tdd") start = 2;
    else if ((first === "node" || first === "tsx") && second?.endsWith("src/cli.ts")) start = 2;
    if (start > 0 && words[start] === "regenerate") found.push(words.slice(start + 1));
  }
  return found;
}

const hasCheck = (args: string[]): boolean => args.includes("--check");
const hasOnly = (args: string[]): boolean =>
  args.some((arg) => arg === "--only" || arg.startsWith("--only="));

function regenSteps(workflows: Workflow[]): { checks: CheckStep[]; writes: CheckStep[] } {
  const checks: CheckStep[] = [];
  const writes: CheckStep[] = [];
  for (const workflow of workflows) {
    const jobs = asRecord(asRecord(parse(workflow.text)).jobs);
    for (const [jobId, raw] of Object.entries(jobs)) {
      const job = asRecord(raw);
      for (const step of steps(job)) {
        for (const args of typeof step.run === "string" ? regenInvocations(step.run) : []) {
          const target = hasCheck(args) ? checks : writes;
          target.push({ workflow: workflow.name, jobId, job, step, args });
        }
      }
    }
  }
  return { checks, writes };
}

function propagationFindings(check: CheckStep, workflow: Workflow[]) {
  const findings: CiFinding[] = [];
  const { jobId, job, step, args } = check;
  const add = (rule: string) => findings.push({ rule, subject: jobId });
  const run = String(step.run);
  if (hasOnly(args)) add("derived-ci-partial");
  if (!isFalse(step["continue-on-error"]) || !isFalse(job["continue-on-error"]))
    add("derived-ci-continue-on-error");
  const jobIf = typeof job.if === "string" ? job.if.trim() : undefined;
  const jobSkippable = job.if !== undefined && (jobIf === undefined || !ALWAYS.test(jobIf));
  if (step.if !== undefined || jobSkippable) add("derived-ci-skippable");
  const document = asRecord(
    parse(workflow.find((item) => item.name === check.workflow)?.text ?? ""),
  );
  const aggregate = asRecord(asRecord(document.jobs)[AGGREGATE_JOB]);
  if (!needsOf(aggregate).includes(jobId)) add("derived-ci-not-required");
  if (SWALLOW.test(run)) add("derived-ci-swallowed");
  return { findings, aggregate, document };
}

function aggregateFindings(parts: {
  check: CheckStep;
  aggregate: Json;
  document: Json;
  runScript: (script: string, env: Record<string, string>) => number;
}): CiFinding[] {
  const { check, aggregate, document, runScript } = parts;
  const envOf = (step: Json): Record<string, string> => ({
    ...stringEnv(document.env),
    ...stringEnv(aggregate.env),
    ...stringEnv(step.env),
  });
  const runSteps = steps(aggregate).filter((step) => typeof step.run === "string");
  const refersToCheck = (step: Json) =>
    Object.values(envOf(step)).some((value) => RESULT_REF.exec(value)?.[1] === check.jobId);
  const findings: CiFinding[] = [];
  if (!runSteps.some(refersToCheck))
    findings.push({ rule: "derived-ci-aggregate-ignores", subject: AGGREGATE_JOB });
  if (
    runSteps.some((step) =>
      Object.values(envOf(step)).some((value) => value.includes("${{") && !RESULT_REF.test(value)),
    )
  )
    findings.push({ rule: "derived-ci-unsupported-expression", subject: AGGREGATE_JOB });
  if (findings.length > 0) return findings;
  // step は順に実行され、最初に 0 以外で終わった step で job が失敗する。
  const runsAlways = (step: Json) =>
    (step.if === undefined || ALWAYS.test(String(step.if).trim())) &&
    isFalse(step["continue-on-error"]) &&
    isFalse(aggregate["continue-on-error"]);
  const propagates = runSteps.filter(runsAlways).some((step) => {
    const runEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(envOf(step))) {
      const ref = RESULT_REF.exec(value)?.[1];
      runEnv[key] = ref === undefined ? value : ref === check.jobId ? "failure" : "success";
    }
    return runScript(String(step.run), runEnv) !== 0;
  });
  if (!propagates)
    findings.push({ rule: "derived-ci-aggregate-passes-on-failure", subject: AGGREGATE_JOB });
  return findings;
}

export function analyzeRegenerateCiWiring(
  workflows: Workflow[],
  runScript: (script: string, env: Record<string, string>) => number,
): CiFinding[] {
  const { checks, writes } = regenSteps(workflows);
  const findings: CiFinding[] = writes.map((item) => ({
    rule: "derived-ci-write-mode",
    subject: item.jobId,
  }));
  const [first] = checks;
  if (checks.length === 0)
    findings.push({ rule: "derived-ci-missing", subject: workflows[0]?.name ?? "" });
  if (checks.length > 1) {
    findings.push({ rule: "derived-ci-multiple-check", subject: workflows[0]?.name ?? "" });
    for (const item of checks)
      if (hasOnly(item.args)) findings.push({ rule: "derived-ci-partial", subject: item.jobId });
  }
  if (checks.length !== 1 || first === undefined) return findings;
  const propagation = propagationFindings(first, workflows);
  findings.push(...propagation.findings);
  findings.push(
    ...aggregateFindings({
      check: first,
      aggregate: propagation.aggregate,
      document: propagation.document,
      runScript,
    }),
  );
  return findings;
}
