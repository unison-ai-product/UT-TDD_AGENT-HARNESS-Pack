/**
 * Issue #2873 (親 #2793、#2861 r1 review の P2 follow-up)。L7-merge-readiness-required-check-test-design
 * の `CANDIDATE-U-MRDY-013` のうち「fork の PR を通す」「PR の code を checkout する」を構文として厳密に検査する。
 * 部分文字列の照合では `publish.if` を常に true にする変異が通るため、式の完全一致と、
 * event ごとの正負例 (式を評価した結果) の両方で固定する。読むのは detached HEAD の workflow だけ。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { headSnapshotRoot } from "./support/workspace-roots.ts";

type Step = { uses?: string; with?: Record<string, unknown> };
type Workflow = {
  on?: Record<string, unknown>;
  jobs?: Record<string, { if?: unknown; steps?: Step[] }>;
};

const WORKFLOW_TEXT = readFileSync(
  join(headSnapshotRoot(), ".github/workflows/merge-hold.yml"),
  "utf8",
);

const FORK_GUARD =
  "github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository";
// biome の noTemplateCurlyInString を避けて GitHub Actions の式を組み立てる。
const DEFAULT_BRANCH_REF = `$\{{ github.event.repository.default_branch }}`;
const EVENTS = ["issues", "pull_request", "workflow_dispatch"];

// ---- GitHub Actions 式の最小評価器 (||, &&, !, ==, !=, 括弧, 文字列, true/false, プロパティ参照) ----
type Value = string | boolean | null;
type Context = Record<string, Value>;

function tokenize(expression: string): string[] {
  const tokens = expression.match(/'(?:[^']|'')*'|\|\||&&|==|!=|!|\(|\)|[A-Za-z_][\w.-]*|\S/g);
  return tokens ?? [];
}

function evaluate(expression: string, context: Context): boolean {
  const tokens = tokenize(expression);
  let index = 0;
  const peek = (): string | undefined => tokens[index];
  const next = (): string => {
    const token = tokens[index++];
    if (token === undefined) throw new Error(`unexpected end: ${expression}`);
    return token;
  };
  const primary = (): Value => {
    const token = next();
    if (token === "!") return !truthy(primary());
    if (token === "(") {
      const value = or();
      if (next() !== ")") throw new Error(`unbalanced: ${expression}`);
      return value;
    }
    if (token.startsWith("'")) return token.slice(1, -1).replaceAll("''", "'");
    if (token === "true" || token === "false") return token === "true";
    if (/^[A-Za-z_]/.test(token)) {
      if (!(token in context)) throw new Error(`unknown context: ${token}`);
      return context[token] ?? null;
    }
    throw new Error(`unexpected token ${token}: ${expression}`);
  };
  const comparison = (): Value => {
    const left = primary();
    const op = peek();
    if (op !== "==" && op !== "!=") return left;
    next();
    const right = primary();
    return op === "==" ? left === right : left !== right;
  };
  const and = (): Value => {
    let value = comparison();
    while (peek() === "&&") {
      next();
      const right = comparison();
      value = truthy(value) && truthy(right);
    }
    return value;
  };
  const or = (): Value => {
    let value = and();
    while (peek() === "||") {
      next();
      const right = and();
      value = truthy(value) || truthy(right);
    }
    return value;
  };
  const result = or();
  if (index !== tokens.length) throw new Error(`trailing tokens: ${expression}`);
  return truthy(result);
}

function truthy(value: Value): boolean {
  return value !== null && value !== false && value !== "";
}

// job の if は `${{ }}` で囲まれていてもよい。if が無い job は常に動く。
function shouldRun(guard: unknown, context: Context): boolean {
  if (guard === undefined) return true;
  if (typeof guard === "boolean") return guard;
  const body = String(guard)
    .trim()
    .replace(/^\$\{\{([\s\S]*)\}\}$/, "$1");
  return evaluate(body, context);
}

const REPO = "unison-ai-product/UT-TDD_AGENT-HARNESS";
const cases: Array<{ name: string; context: Context; run: boolean }> = [
  {
    name: "同じリポジトリの PR",
    context: {
      "github.event_name": "pull_request",
      "github.event.pull_request.head.repo.full_name": REPO,
    },
    run: true,
  },
  {
    name: "fork の PR",
    context: {
      "github.event_name": "pull_request",
      "github.event.pull_request.head.repo.full_name": "someone/fork",
    },
    run: false,
  },
  {
    name: "head の repo が読めない PR (削除された fork)",
    context: {
      "github.event_name": "pull_request",
      "github.event.pull_request.head.repo.full_name": null,
    },
    run: false,
  },
  {
    name: "issues",
    context: {
      "github.event_name": "issues",
      "github.event.pull_request.head.repo.full_name": null,
    },
    run: true,
  },
  {
    name: "workflow_dispatch",
    context: {
      "github.event_name": "workflow_dispatch",
      "github.event.pull_request.head.repo.full_name": null,
    },
    run: true,
  },
];

/** merge-hold.yml の publish guard と checkout ref の契約違反を列挙する (空なら合格)。 */
function guardViolations(text: string): string[] {
  const doc = parseYaml(text) as Workflow;
  const violations: string[] = [];
  const events = Object.keys(doc.on ?? {}).sort();
  if (JSON.stringify(events) !== JSON.stringify(EVENTS))
    violations.push(`events:${events.join(",")}`);
  const jobs = doc.jobs ?? {};
  if (JSON.stringify(Object.keys(jobs)) !== JSON.stringify(["publish"])) violations.push("jobs");
  const publish = jobs.publish;
  if (publish?.if !== FORK_GUARD) violations.push(`if-not-exact:${String(publish?.if)}`);
  for (const { name, context, run } of cases) {
    const context2 = { ...context, "github.repository": REPO };
    let actual: boolean | string;
    try {
      actual = shouldRun(publish?.if, context2);
    } catch (error) {
      actual = `error:${(error as Error).message}`;
    }
    if (actual !== run) violations.push(`truth:${name}:expected=${run}:actual=${actual}`);
  }
  const checkouts = (publish?.steps ?? []).filter((step) =>
    step.uses?.startsWith("actions/checkout@"),
  );
  if (checkouts.length !== 1) violations.push(`checkout-count:${checkouts.length}`);
  for (const step of checkouts) {
    if (JSON.stringify(Object.keys(step.with ?? {})) !== JSON.stringify(["ref"]))
      violations.push(`checkout-with-keys:${Object.keys(step.with ?? {}).join(",")}`);
    if (step.with?.ref !== DEFAULT_BRANCH_REF)
      violations.push(`ref-not-exact:${String(step.with?.ref)}`);
  }
  return violations;
}

function mutate(from: string, to: string): string {
  if (!WORKFLOW_TEXT.includes(from)) throw new Error(`mutation anchor missing: ${from}`);
  return WORKFLOW_TEXT.replace(from, to);
}

describe("merge-hold.yml の publish guard (CANDIDATE-U-MRDY-013、Issue #2873)", () => {
  it("CANDIDATE-U-MRDY-013 publish.if は fork guard の式と完全一致し、with.ref は既定ブランチと完全一致する", () => {
    const doc = parseYaml(WORKFLOW_TEXT) as Workflow;
    expect(doc.jobs?.publish?.if).toBe(FORK_GUARD);
    const checkout = doc.jobs?.publish?.steps?.find((step) =>
      step.uses?.startsWith("actions/checkout@"),
    );
    expect(checkout?.with).toEqual({ ref: DEFAULT_BRANCH_REF });
    expect(guardViolations(WORKFLOW_TEXT)).toEqual([]);
  });

  it("CANDIDATE-U-MRDY-013 event ごとの正負例: 同じリポジトリの PR・issues・workflow_dispatch だけが動き、fork の PR は動かない", () => {
    const guard = (parseYaml(WORKFLOW_TEXT) as Workflow).jobs?.publish?.if;
    for (const { name, context, run } of cases) {
      expect({ name, run: shouldRun(guard, { ...context, "github.repository": REPO }) }).toEqual({
        name,
        run,
      });
    }
  });

  const guardLine = `    if: ${FORK_GUARD}\n`;
  const mutations: Array<{ name: string; text: () => string }> = [
    { name: "if を削除する (常に true)", text: () => mutate(guardLine, "") },
    { name: "if: true にする", text: () => mutate(guardLine, "    if: true\n") },
    { name: "|| true を足す", text: () => mutate(FORK_GUARD, `${FORK_GUARD} || true`) },
    {
      name: "|| を && に変える",
      text: () => mutate(FORK_GUARD, FORK_GUARD.replace(" || ", " && ")),
    },
    {
      name: "fork 条件を削除する",
      text: () => mutate(FORK_GUARD, "github.event_name != 'pull_request'"),
    },
    {
      name: "event 条件を削除する",
      text: () =>
        mutate(FORK_GUARD, "github.event.pull_request.head.repo.full_name == github.repository"),
    },
    {
      name: "fork 比較を != に反転する",
      text: () => mutate(FORK_GUARD, FORK_GUARD.replace("full_name == ", "full_name != ")),
    },
    {
      name: "event 比較を pull_request_target にずらす",
      text: () => mutate(FORK_GUARD, FORK_GUARD.replace("'pull_request'", "'pull_request_target'")),
    },
    {
      name: "pull_request_target を trigger に足す",
      text: () =>
        mutate("  workflow_dispatch:\n", "  workflow_dispatch:\n  pull_request_target:\n"),
    },
    {
      name: "ref を PR の head にする",
      text: () => mutate(DEFAULT_BRANCH_REF, `$\{{ github.event.pull_request.head.sha }}`),
    },
    {
      name: "ref を緩める (既定ブランチ以外の値を連結)",
      text: () => mutate(DEFAULT_BRANCH_REF, `${DEFAULT_BRANCH_REF}-x`),
    },
    {
      name: "ref を削除する (pull_request の既定 merge ref)",
      text: () => mutate(`        with:\n          ref: ${DEFAULT_BRANCH_REF}\n`, ""),
    },
    {
      name: "checkout に repository を足す",
      text: () =>
        mutate(
          `          ref: ${DEFAULT_BRANCH_REF}\n`,
          `          ref: ${DEFAULT_BRANCH_REF}\n          repository: $\{{ github.event.pull_request.head.repo.full_name }}\n`,
        ),
    },
  ];

  it.each(mutations)("CANDIDATE-U-MRDY-013 緩める変異を検出する: $name", ({ text }) => {
    const mutated = text();
    expect(mutated).not.toBe(WORKFLOW_TEXT);
    expect(guardViolations(mutated)).not.toEqual([]);
  });

  it("CANDIDATE-U-MRDY-013 常に true の guard は fork の PR で動くと判定される (評価器が変異を見逃さない)", () => {
    const fork = cases.find((c) => c.name === "fork の PR");
    expect(fork).toBeDefined();
    const context = { ...(fork as (typeof cases)[number]).context, "github.repository": REPO };
    expect(shouldRun(undefined, context)).toBe(true);
    expect(shouldRun(true, context)).toBe(true);
    expect(shouldRun(`${FORK_GUARD} || true`, context)).toBe(true);
    expect(shouldRun(FORK_GUARD, context)).toBe(false);
  });
});
