import { parse } from "yaml";
import { gitTextRaw } from "./git.ts";

const template = "docs/templates/github/common/pack-release-acceptance.yml";
type MapValue = Record<string, unknown>;
export type PreflightEvent = "push" | "workflow_dispatch";
type CheckoutBinding = { path: string; ref?: string; fetchDepth: number; stepIndex: number };
type AcquisitionStep = {
  jobId: string;
  stepIndex: number;
  body: string;
  shell: "bash";
  workingDirectory?: string;
  env: Record<string, string>;
};
export type PreflightResult =
  | { kind: "missing-template" | "missing-step" | "invalid-workflow"; detail: string }
  | {
      kind: "ready";
      event: PreflightEvent;
      body: string;
      shell: "bash";
      jobId: string;
      stepIndex: number;
      workingDirectory?: string;
      env: Record<string, string>;
      packCheckoutPath: string;
      sourceCheckoutPath: string;
      c1Expression: string;
      checkoutBindings: { pack: CheckoutBinding; source: CheckoutBinding };
      acquisitionSteps: AcquisitionStep[];
    };

function object(value: unknown): MapValue {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as MapValue) : {};
}
function defaultSuccess(item: MapValue): boolean {
  const condition = String(item.if ?? "")
    .trim()
    .replace(/^\$\{\{\s*|\s*\}\}$/g, "")
    .trim();
  return (!condition || condition === "success()") && !item["continue-on-error"];
}
function needs(job: MapValue): string[] {
  return typeof job.needs === "string"
    ? [job.needs]
    : Array.isArray(job.needs)
      ? job.needs.map(String)
      : [];
}
function depends(jobs: MapValue, child: string, parent: string, seen = new Set<string>()): boolean {
  if (seen.has(child)) return false;
  seen.add(child);
  const job = object(jobs[child]);
  if (!defaultSuccess(job)) return false;
  return needs(job).some((next) => next === parent || depends(jobs, next, parent, new Set(seen)));
}
function checkout(
  step: MapValue,
): { path: string; source: boolean; ref?: string; fetchDepth: number } | undefined {
  if (!defaultSuccess(step) || !/^actions\/checkout@[\w.-]+$/i.test(String(step.uses))) return;
  const withs = object(step.with);
  const dir = withs.path ?? ".";
  if (
    typeof dir !== "string" ||
    !/^(?:\.|[\w.-]+(?:\/[\w.-]+)*)$/.test(dir) ||
    dir.split("/").includes("..")
  )
    return;
  const repository = String(withs.repository ?? "").toLowerCase();
  if (repository && repository !== "unison-ai-product/ut-tdd_agent-harness") return;
  const depth = withs["fetch-depth"] ?? 1;
  if (
    (typeof depth !== "number" && typeof depth !== "string") ||
    !/^\d+$/.test(String(depth)) ||
    !Number.isSafeInteger(Number(depth))
  )
    return;
  if (withs.ref !== undefined && typeof withs.ref !== "string") return;
  return {
    path: dir,
    source: Boolean(repository),
    ref: withs.ref as string | undefined,
    fetchDepth: Number(depth),
  };
}
function executable(body: string): string {
  return body
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");
}
function candidate(body: string): boolean {
  const text = executable(body);
  return /\bgit\b[^\n]*trailers:key=Source-Commit/i.test(text);
}
function outputBound(
  expression: string,
  job: MapValue,
  jobs: MapValue,
  previous: MapValue[],
): boolean {
  const match = /^\$\{\{\s*(needs|steps)\.([\w-]+)\.outputs\.([\w-]+)\s*\}\}$/i.exec(expression);
  if (!match) return false;
  const [, kind, producer, field] = match;
  if (kind === "needs")
    return (
      needs(job).includes(producer) &&
      field in object(object(jobs[producer]).outputs) &&
      defaultSuccess(object(jobs[producer]))
    );
  return previous.some(
    (item) =>
      item.id === producer &&
      defaultSuccess(item) &&
      typeof item.run === "string" &&
      item.run.includes("GITHUB_OUTPUT") &&
      new RegExp(`\\b${field}=`).test(executable(item.run)),
  );
}
function unsafe(body: string): boolean {
  const text = executable(body);
  return (
    /(?:^|[;\n]|\bthen\s+|\bdo\s+)\s*(?:(?:node|npm|npx|bun|source)\b|\.\s|\.\/)/m.test(text) ||
    /\|\|\s*(?:true|:|exit\s+0)\b|\bif\s+(?:false|\[\s*1\s*=\s*0\s*\])|\bexit\s+0\b/i.test(text)
  );
}
function invalid(detail: string): PreflightResult {
  return { kind: "invalid-workflow", detail };
}

/** Conservative topology extractor; semantic Git rejection is verified by executing body separately. */
export function inspectSourcePreflightWorkflow(
  text: string,
  event: PreflightEvent,
): PreflightResult {
  let parsed: unknown;
  try {
    parsed = parse(text);
  } catch {
    return invalid("workflow YAML is malformed");
  }
  const workflow = object(parsed);
  const triggers = object(workflow.on);
  const push = object(triggers.push);
  if (
    !("workflow_dispatch" in triggers) ||
    !Array.isArray(push.tags) ||
    !push.tags.includes("v*-canary.*")
  )
    return invalid("both canary push and dispatch are required");
  const jobs = object(workflow.jobs);
  const found: { jobId: string; index: number; step: MapValue; steps: MapValue[] }[] = [];
  for (const [jobId, raw] of Object.entries(jobs)) {
    const job = object(raw);
    if (!Array.isArray(job.steps)) continue;
    const steps = job.steps.map(object);
    steps.forEach((step, index) => {
      if (typeof step.run === "string" && candidate(step.run))
        found.push({ jobId, index, step, steps });
    });
  }
  if (found.length === 0)
    return { kind: "missing-step", detail: "inline Git trailer and source checkout preflight" };
  if (found.length !== 1) return invalid("ambiguous preflight step");
  const { jobId, index, step, steps } = found[0];
  const job = object(jobs[jobId]);
  if (
    !defaultSuccess(job) ||
    !defaultSuccess(step) ||
    unsafe(String(step.run)) ||
    /(?:^|[;\n])\s*(?:gh|curl|wget)\b/m.test(executable(String(step.run))) ||
    /\$\{\{\s*secrets\./i.test(String(step.run))
  )
    return invalid("conditional, masked or unsafe preflight");
  for (const [otherId, raw] of Object.entries(jobs)) {
    if (otherId === jobId || depends(jobs, otherId, jobId)) continue;
    const other = object(raw);
    if (
      Array.isArray(other.steps) &&
      other.steps.map(object).some((s) => typeof s.run === "string" && unsafe(s.run))
    )
      return invalid("Node or source can run before preflight in another job");
    if (
      depends(jobs, jobId, otherId) &&
      Array.isArray(other.steps) &&
      other.steps
        .map(object)
        .some((s) => typeof s.run === "string" && /\bgit\b[^\n]*\bfetch\b/.test(executable(s.run)))
    )
      return invalid("acquisition in another job is unsupported");
  }
  if (String(step.shell ?? "bash") !== "bash") return invalid("unsupported preflight shell");
  const checkouts = steps
    .slice(0, index)
    .map((item, stepIndex) => {
      const binding = checkout(item);
      return binding && { ...binding, stepIndex };
    })
    .filter((x) => x !== undefined);
  const packs = checkouts.filter((x) => !x.source);
  const sources = checkouts.filter((x) => x.source);
  if (packs.length !== 1 || sources.length !== 1)
    return invalid("ambiguous Pack/source checkout paths");
  if (
    typeof sources[0].ref !== "string" ||
    !outputBound(sources[0].ref, job, jobs, steps.slice(0, index))
  )
    return invalid("source checkout ref is not bound to a declared prior output");
  if (steps.slice(0, index).some((s) => s.uses && !checkout(s)))
    return invalid("unsupported action before preflight");
  if (steps.slice(0, index).some((s) => typeof s.run === "string" && unsafe(s.run)))
    return invalid("source or Node runs before preflight");
  const acquisitionSteps: AcquisitionStep[] = [];
  for (const [stepIndex, earlier] of steps.slice(0, index).entries()) {
    if (typeof earlier.run !== "string" || !/\bgit\b[^\n]*\bfetch\b/.test(executable(earlier.run)))
      continue;
    if (
      !defaultSuccess(earlier) ||
      String(earlier.shell ?? "bash") !== "bash" ||
      (earlier["working-directory"] !== undefined &&
        typeof earlier["working-directory"] !== "string")
    )
      return invalid("unsupported conditional or shell on acquisition step");
    const acquisitionEnv = Object.fromEntries(
      Object.entries(object(earlier.env)).map(([key, value]) => [key, String(value)]),
    );
    if (Object.values(acquisitionEnv).some((value) => /\$\{\{\s*secrets\./i.test(value)))
      return invalid("acquisition step receives a secret");
    acquisitionSteps.push({
      jobId,
      stepIndex,
      body: earlier.run,
      shell: "bash",
      workingDirectory: earlier["working-directory"] as string | undefined,
      env: acquisitionEnv,
    });
  }
  const builds = Object.entries(jobs).filter(
    ([, raw]) =>
      Array.isArray(object(raw).steps) &&
      (object(raw).steps as unknown[]).some((s) =>
        /\bnode\b[^\n]*hosted-pack-build\.mjs\b/.test(String(object(s).run ?? "")),
      ),
  );
  if (builds.length !== 1) return invalid("expected one hosted build");
  const [buildId, buildRaw] = builds[0];
  const build = object(buildRaw);
  const buildSteps = (build.steps as unknown[]).map(object);
  const buildIndex = buildSteps.findIndex((s) =>
    /\bnode\b[^\n]*hosted-pack-build\.mjs\b/.test(String(s.run ?? "")),
  );
  if (
    !defaultSuccess(build) ||
    !defaultSuccess(buildSteps[buildIndex]) ||
    (buildId === jobId ? buildIndex <= index : !depends(jobs, buildId, jobId))
  )
    return invalid("build is not gated by successful preflight");
  const publications = Object.entries(jobs).filter(
    ([, raw]) => object(object(raw).permissions).contents === "write",
  );
  if (publications.length !== 1 || !depends(jobs, publications[0][0], buildId))
    return invalid("publication is not gated by successful build");
  const publishJob = object(publications[0][1]);
  if (
    !Array.isArray(publishJob.steps) ||
    !publishJob.steps
      .map(object)
      .some(
        (item) =>
          defaultSuccess(item) &&
          typeof item.run === "string" &&
          /^\s*gh\s+release\s+(?:create|upload|edit)\b/m.test(executable(item.run)),
      )
  )
    return invalid("cannot resolve a Release operation in publication job");
  if (
    workflow.env ||
    job.env ||
    object(object(workflow.defaults).run)["working-directory"] ||
    object(object(job.defaults).run)["working-directory"]
  )
    return invalid("inherited preflight environment or working directory unsupported");
  const env = Object.fromEntries(
    Object.entries(object(step.env)).map(([key, value]) => [key, String(value)]),
  );
  if (Object.values(env).some((value) => /\$\{\{\s*secrets\./i.test(value)))
    return invalid("preflight receives a secret");
  const candidates = [...Object.values(env), String(step.run)].flatMap(
    (value) =>
      value.match(/\$\{\{\s*(?:needs|steps)\.[\w-]+\.outputs\.[\w-]*c1[\w-]*\s*\}\}/gi) ?? [],
  );
  const c1 = [...new Set(candidates)];
  if (c1.length !== 1) return invalid("ambiguous C1 output binding");
  if (!outputBound(c1[0], job, jobs, steps.slice(0, index)))
    return invalid("C1 output producer is not declared and reachable");
  if (step["working-directory"] !== undefined && typeof step["working-directory"] !== "string")
    return invalid("unsupported working directory");
  return {
    kind: "ready",
    event,
    body: String(step.run),
    shell: "bash",
    jobId,
    stepIndex: index,
    workingDirectory: step["working-directory"] as string | undefined,
    env,
    packCheckoutPath: packs[0].path,
    sourceCheckoutPath: sources[0].path,
    c1Expression: c1[0],
    checkoutBindings: {
      pack: {
        path: packs[0].path,
        ref: packs[0].ref,
        fetchDepth: packs[0].fetchDepth,
        stepIndex: packs[0].stepIndex,
      },
      source: {
        path: sources[0].path,
        ref: sources[0].ref,
        fetchDepth: sources[0].fetchDepth,
        stepIndex: sources[0].stepIndex,
      },
    },
    acquisitionSteps,
  };
}

export function readSourcePreflightWorkflow(root: string, event: PreflightEvent): PreflightResult {
  if (!gitTextRaw(root, "ls-tree", "HEAD", "--", template))
    return { kind: "missing-template", detail: template };
  return inspectSourcePreflightWorkflow(gitTextRaw(root, "show", `HEAD:${template}`), event);
}
