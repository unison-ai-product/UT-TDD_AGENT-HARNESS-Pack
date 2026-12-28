/**
 * CLI の Codex 起動経路 (委譲 / advisor / task route) を最新世代の解決へつなぐ (Issue #2939)。
 * 契約: dev/docs/design/harness/L6-function-design/codex-model-series-resolution.md §4.1
 */
import { resolveRepositoryRoot } from "../feedback/repository-root.ts";
import type { AdapterPlan } from "../runtime/adapter.ts";
import {
  resolveCodexLaunchModel,
  unresolvedCodexModelLine,
} from "../runtime/codex-model/launch.ts";
import type { CodexModelPorts } from "../runtime/codex-model/resolution.ts";
import type { ExecutionMode } from "../runtime/detect.ts";
import { type RoutingDecision, routeToAdapterPlan } from "../task/tier-router.ts";
import {
  type AdvisorDecision,
  type AdvisorInput,
  buildAdvisorDecision,
} from "../team/advisor-policy.ts";
import {
  type DelegationRouting,
  type DelegationRoutingInput,
  resolveDelegationRouting,
} from "../team/delegation-routing.ts";

export type DelegationLaunchInput = DelegationRoutingInput & {
  execute: boolean;
  codexModelPorts?: CodexModelPorts;
};

type ResolvedRouting = Extract<DelegationRouting, { ok: true }>;

type DelegationLaunch =
  | {
      readonly ok: true;
      readonly routing: ResolvedRouting;
      readonly resolvedModel: string | undefined;
      readonly auditLines: readonly string[];
    }
  | { readonly ok: false; readonly message: string };

function routingAuditLine(routing: ResolvedRouting): string {
  return (
    `delegation-routing: model=${routing.model} (${routing.model_source}) ` +
    `effort=${routing.effort} (${routing.effort_source})` +
    (routing.review_lane ? ` lane=${routing.review_lane}` : "") +
    (routing.task_intent ? ` intent=${routing.task_intent}` : "")
  );
}

/**
 * role の routing の直後に、codex の実起動なら 1 回だけ解決する。以降の判定・引数・記録は
 * 返した `routing.model` を使う。dry-run は Codex を呼ばず、系列名のまま未解決と示す。
 */
function routeLaunch(input: DelegationLaunchInput): DelegationLaunch {
  const routing = resolveDelegationRouting(input);
  if (!routing.ok) return routing;
  if (input.provider !== "codex" || !input.execute) {
    const unresolved = input.provider === "codex" ? [unresolvedCodexModelLine(routing.model)] : [];
    return {
      ok: true,
      routing,
      resolvedModel: undefined,
      auditLines: [routingAuditLine(routing), ...unresolved],
    };
  }
  const repoRoot = resolveRepositoryRoot(process.cwd());
  const launch = resolveCodexLaunchModel(routing.model, repoRoot, input.codexModelPorts);
  if (!launch.ok) return launch;
  const resolved = { ...routing, model: launch.model };
  process.stderr.write(`${launch.audit}\n`);
  return {
    ok: true,
    routing: resolved,
    resolvedModel: launch.model,
    auditLines: [routingAuditLine(resolved), launch.audit],
  };
}

/** 失敗は理由を出して exit 1 にし、undefined を返す。 */
export function routeDelegation(input: DelegationLaunchInput) {
  const launch = routeLaunch(input);
  if (launch.ok) return launch;
  process.stderr.write(`${launch.message}\n`);
  process.exitCode = 1;
  return undefined;
}

/** advisor の dry-run 表示。codex は系列名のまま未解決と示す。 */
export function writeAdvisorDryRun(decision: AdvisorDecision): void {
  process.stdout.write(
    `advisor: provider=${decision.provider} model=${decision.model} effort=${decision.effort} mode=${decision.consultation_mode} decision=${decision.decision_kind} intent=${decision.task_intent} lower=${decision.current_model_lower_than_advisor} dry-run\n`,
  );
  process.stdout.write(`  - ${decision.reason}\n`);
  process.stdout.write(
    `  - dispatch: command=${decision.adapterPlan.command} args=[${decision.adapterPlan.args.join(" ")}]\n`,
  );
  if (decision.provider === "codex") {
    process.stdout.write(`  - ${unresolvedCodexModelLine(decision.model)}\n`);
  }
  if (decision.fallback) {
    process.stdout.write(
      `  - fallback on response error: provider=${decision.fallback.provider} model=${decision.fallback.model} effort=${decision.fallback.effort} mode=${decision.fallback.consultation_mode}\n`,
    );
  }
}

/** task route の dispatch 計画。codex は表示する起動引数も解決後の ID にする。 */
export function taskRoutePlan(
  decision: RoutingDecision,
  text: string,
  mode: ExecutionMode,
): AdapterPlan | null {
  const resolvedModel =
    decision.provider === "codex" && decision.model ? launchCodexModel(decision.model) : undefined;
  return routeToAdapterPlan(decision, text, { mode, resolvedModel });
}

/** 起動する直前に解決し、audit を stderr へ出す。失敗は理由を出して undefined。 */
export function launchCodexModel(requested: string): string | undefined {
  const launch = resolveCodexLaunchModel(requested, resolveRepositoryRoot(process.cwd()));
  process.stderr.write(`${launch.ok ? launch.audit : launch.message}\n`);
  return launch.ok ? launch.model : undefined;
}

/** advisor の一次が codex の実起動なら、解決した ID で組み直す。失敗は undefined。 */
export function advisorPrimaryDecision(input: AdvisorInput): AdvisorDecision | undefined {
  const decision = buildAdvisorDecision(input);
  if (!input.execute || decision.provider !== "codex") return decision;
  const model = launchCodexModel(decision.model);
  if (!model) return undefined;
  return { ...buildAdvisorDecision({ ...input, resolvedModel: model }), model };
}

/** fallback の codex は、実際に起動するときにだけ解決する。 */
export function advisorFallbackDecision(
  decision: AdvisorDecision,
  input: AdvisorInput,
): AdvisorDecision {
  if (decision.fallback?.provider !== "codex") return decision;
  const model = launchCodexModel(decision.fallback.model);
  // 解決できなければ、系列名のままの計画を起動しない。
  if (!model) {
    const adapterPlan = { ...decision.fallback.adapterPlan, available: false };
    return { ...decision, fallback: { ...decision.fallback, adapterPlan } };
  }
  const resolved = buildAdvisorDecision({ ...input, resolvedModel: model }).fallback;
  return resolved ? { ...decision, fallback: { ...resolved, model } } : decision;
}
