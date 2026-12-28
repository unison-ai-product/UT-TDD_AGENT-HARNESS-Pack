import { join } from "node:path";
import { parse } from "yaml";
import { gitTextRaw, gitTextTrimmed } from "./git.ts";

const template = "docs/templates/github/common/pack-release-acceptance.yml";
export const entry = "dev/scripts/hosted-pack-build.mjs";
type Mapping = Record<string, unknown>;
type Topology = { kind: "ready"; buildJob: string; publishJob: string };
type Diagnostic = {
  kind: "missing-template" | "invalid-workflow" | "missing-entry";
  detail: string;
};

function mapping(value: unknown): Mapping {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Mapping)
    : {};
}

function condition(value: unknown): string {
  return value === undefined
    ? ""
    : String(value)
        .trim()
        .replace(/^\$\{\{\s*|\s*\}\}$/g, "")
        .trim();
}

function commonStep(step: Mapping): boolean {
  const gate = condition(step.if);
  return (!gate || gate === "success()") && !step["continue-on-error"];
}

function sourceCheckout(step: Mapping): string | undefined {
  const params = mapping(step.with);
  if (!commonStep(step) || !/^actions\/checkout@/i.test(String(step.uses))) return;
  if (String(params.repository).toLowerCase() !== "unison-ai-product/ut-tdd_agent-harness") return;
  if (
    typeof params.path !== "string" ||
    !/^[\w.-]+(?:\/[\w.-]+)*$/.test(params.path) ||
    params.path.split("/").some((part) => part === "." || part === "..")
  )
    return;
  if (
    typeof params.ref !== "string" ||
    !/^\$\{\{\s*(?:needs|steps)\.[\w-]+\.outputs\.[\w-]*source[-_]?sha\s*\}\}$/i.test(params.ref)
  )
    return;
  return params.path;
}

function commandCheckout(step: Mapping): string | undefined {
  if (!commonStep(step) || typeof step.run !== "string" || step["working-directory"]) return;
  // Match the dedicated command as a whole. Shell comments, echoes and dead branches cannot select it.
  const command = step.run.trim().replaceAll("\\", "/");
  const call =
    /^(?:&\s+)?node\s+(?:"([^"]+)"|'([^']+)'|([^\s"';&|]+))\s+--input\s+(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"';&|]+))$/.exec(
      command,
    );
  if (!call) return;
  const input = call[4] ?? call[5] ?? call[6];
  if (!/\.json$/i.test(input) || /[;&|`]/.test(input)) return;
  const script = (call[1] ?? call[2] ?? call[3]).replace(
    /^(?:\.\/|\$\{\{\s*github\.workspace\s*\}\}\/|\$(?:env:)?GITHUB_WORKSPACE\/)/i,
    "",
  );
  const suffix = `/${entry}`;
  if (script.endsWith(suffix)) return script.slice(0, -suffix.length);
}

function sharedBuild(job: Mapping, jobs: Mapping): boolean {
  if (
    !commonStep(job) ||
    !Array.isArray(job.steps) ||
    mapping(mapping(job.defaults).run)["working-directory"]
  )
    return false;
  const steps = job.steps.map(mapping);
  const calls = steps.flatMap((step, index) => {
    const checkout = commandCheckout(step);
    return checkout ? [{ checkout, index }] : [];
  });
  if (calls.length !== 1) return false;
  const [{ checkout, index }] = calls;
  const preceding = steps.slice(0, index);
  if (
    preceding.some(
      (step) =>
        commonStep(step) &&
        typeof step.run === "string" &&
        /^(?:exit(?:\s+[1-9]\d*)?|false|throw\b.*)\s*$/m.test(step.run),
    )
  )
    return false;
  const sameDestination = preceding.filter(
    (step) =>
      /^actions\/checkout@/i.test(String(step.uses)) && mapping(step.with).path === checkout,
  );
  if (sameDestination.length !== 1 || sourceCheckout(sameDestination[0]) !== checkout) return false;
  const pinned = condition(mapping(sameDestination[0].with).ref);
  const [scope, producer, , output] = pinned.split(".");
  if (scope === "steps")
    return preceding
      .slice(0, preceding.indexOf(sameDestination[0]))
      .some((step) => step.id === producer && commonStep(step));
  const needs = Array.isArray(job.needs) ? job.needs : [job.needs];
  return (
    needs.includes(producer) && Object.hasOwn(mapping(mapping(jobs[producer]).outputs), output)
  );
}

// GitHub's implicit success condition propagates a failed or skipped prerequisite. When
// a job overrides it with a status function, require an explicit success conjunct on this edge.
function requiresSuccess(job: Mapping, parent: string): boolean {
  const gate = condition(job.if);
  if (/\|\|/.test(gate) && /\b(?:always|failure|cancelled|success)\s*\(/i.test(gate)) return false;
  if (!/\b(?:always|failure|cancelled|success)\s*\(/i.test(gate)) return true;
  return gate.split("&&").some((clause) => {
    const term = clause.trim();
    return term === "success()" || term === `needs.${parent}.result == 'success'`;
  });
}

function dependsOnBuild(jobs: Mapping, start: string, build: string): boolean {
  function visit(id: string, path: ReadonlySet<string>): boolean {
    if (id === build) return true;
    if (path.has(id) || !Object.hasOwn(jobs, id)) return false;
    const job = mapping(jobs[id]);
    const needs = Array.isArray(job.needs) ? job.needs : [job.needs];
    return needs.some(
      (parent) =>
        typeof parent === "string" &&
        requiresSuccess(job, parent) &&
        visit(parent, new Set([...path, id])),
    );
  }
  return visit(start, new Set());
}

export function inspectHostedBuildWorkflow(yaml: string): Topology | Diagnostic {
  const workflow = mapping(parse(yaml));
  const events = mapping(workflow.on);
  const tags = mapping(events.push).tags;
  const invalid = (detail: string) => ({ kind: "invalid-workflow" as const, detail });
  if (
    !Array.isArray(tags) ||
    !tags.includes("v*-canary.*") ||
    !Object.hasOwn(events, "workflow_dispatch")
  )
    return invalid("missing canary push or workflow_dispatch trigger");
  if (
    tags.some((tag) => typeof tag !== "string" || tag.startsWith("!")) ||
    mapping(mapping(workflow.defaults).run)["working-directory"]
  )
    return invalid("cannot resolve both event paths relative to the checkout");
  const jobs = mapping(workflow.jobs);
  const all = Object.entries(jobs).map(([id, value]) => ({ id, job: mapping(value) }));
  // A second event-specific invocation alongside the common step is still a second build path.
  const invocations = all
    .flatMap(({ job }) => (Array.isArray(job.steps) ? job.steps.map(mapping) : []))
    .filter((step) => commandCheckout({ ...step, if: undefined, "continue-on-error": false }));
  const builds = all.filter(({ job }) => sharedBuild(job, jobs));
  if (invocations.length !== 1 || builds.length !== 1)
    return invalid("cannot resolve one shared pinned source build step");
  const publications = all.filter(({ job }) => mapping(job.permissions).contents === "write");
  if (
    publications.length !== 1 ||
    publications[0].id === builds[0].id ||
    !dependsOnBuild(jobs, publications[0].id, builds[0].id)
  )
    return invalid("publication must depend on successful build");
  const publicationSteps = publications[0].job.steps;
  if (
    !Array.isArray(publicationSteps) ||
    !publicationSteps
      .map(mapping)
      .some(
        (step) =>
          (typeof step.run === "string" &&
            /^\s*gh\s+release\s+(?:create|upload|edit)\b/m.test(step.run)) ||
          /^(?:softprops\/action-gh-release|ncipollo\/release-action)@/i.test(String(step.uses)),
      )
  )
    return invalid("cannot locate the Release operation in the dependent publication job");
  return { kind: "ready", buildJob: builds[0].id, publishJob: publications[0].id };
}

export function readHostedBuildWorkflow(
  root: string,
): (Topology & { entryPath: string }) | Diagnostic {
  if (!gitTextRaw(root, "ls-tree", "HEAD", "--", template))
    return { kind: "missing-template", detail: template };
  const topology = inspectHostedBuildWorkflow(gitTextRaw(root, "show", `HEAD:${template}`));
  if (topology.kind !== "ready") return topology;
  if (!gitTextRaw(root, "ls-tree", "HEAD", "--", entry))
    return { kind: "missing-entry", detail: entry };
  // Import from the test checkout with its installed dependencies after binding the bytes to HEAD.
  const runtimeRoot = process.env.UT_TDD_TEST_EXECUTION_ROOT;
  if (!runtimeRoot) throw new Error("The test execution snapshot is required");
  if (
    gitTextTrimmed(runtimeRoot, ["rev-parse", "HEAD"]) !==
    gitTextTrimmed(root, ["rev-parse", "HEAD"])
  )
    throw new Error("execution checkout does not match the selected commit");
  const committed = gitTextTrimmed(root, ["rev-parse", `HEAD:${entry}`]);
  if (gitTextTrimmed(runtimeRoot, ["hash-object", `--path=${entry}`, "--", entry]) !== committed)
    throw new Error("execution checkout does not contain the selected committed entry");
  return { ...topology, entryPath: join(runtimeRoot, entry) };
}
