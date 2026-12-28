import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { routeDelegation } from "../src/cli/codex-launch.ts";
import { registerDelegationCommands } from "../src/cli/delegation.ts";
import { readReviewCustodyAudit } from "../src/feedback/review-verdict-custody.ts";
import { buildAdapterPlan } from "../src/runtime/adapter.ts";
import { computeCodexCostUsd } from "../src/state-db/token-tracker.ts";
import { deriveAuthorModel, writeDelegationRecord } from "../src/team/delegation-record.ts";
import {
  createCodexSandbox,
  LIST_A,
  memoryPorts,
  refreshedOutput,
} from "./support/codex-model-fixture.ts";
import { passingReviewer, type SpawnCall } from "./support/passing-reviewer.ts";
import { ensureTrackedProjectIdentity } from "./support/project-identity-fixture.ts";
import { useFakeProviderBins, withReviewHome } from "./support/review-home-fixture.ts";
import { removeTestTree } from "./support/temp-tree.ts";

vi.mock("../src/runtime/detect.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime/detect.ts")>()),
  detectMode: () => ({
    mode: "hybrid" as const,
    claude: true,
    codex: true,
    currentRuntime: "claude" as const,
    availableRuntimes: ["claude", "codex"],
    missingRuntimes: [],
  }),
}));

const delegation = { provider: "codex", role: "blind-reviewer", task: "t" } as const;

const deriveFrom = (models: readonly string[]) => {
  const root = mkdtempSync(join(tmpdir(), "ut-cxser-author-"));
  const head = "a".repeat(40);
  for (const model of models) {
    writeDelegationRecord({
      repoRoot: root,
      provider: "codex",
      role: "se",
      model,
      reviewLane: false,
      headAtStart: head,
      headAtEnd: head,
      startedAt: "2026-12-22T00:00:00.000Z",
      completedAt: "2026-12-22T00:01:00.000Z",
      exitCode: 0,
    });
  }
  const result = deriveAuthorModel({ repoRoot: root, authorFamily: "codex", exactHead: head });
  removeTestTree(root);
  return result;
};

/** 取得のたびに一覧が新しくなる port。段階ごとに解決し直すと ID が食い違う。 */
const changingPorts = () =>
  memoryPorts({
    outputs: [
      refreshedOutput(LIST_A),
      ...["gpt-7-sol", "gpt-8-sol", "gpt-9-sol"].map((slug) =>
        refreshedOutput([...LIST_A, { slug, visibility: "list" }]),
      ),
    ],
  });

/** 委譲 CLI を通して review を実行し、provider に渡った引数と custody に残った記録を返す。 */
const runReview = (ports: ReturnType<typeof memoryPorts>) => {
  const root = mkdtempSync(join(tmpdir(), "ut-cxser-review-"));
  onTestFinished(() => removeTestTree(root));
  execFileSync("git", ["init", "-q"], { cwd: root, windowsHide: true });
  withReviewHome(root);
  useFakeProviderBins();
  const calls: SpawnCall[] = [];
  const program = new Command().exitOverride();
  registerDelegationCommands(program, {
    gitHead: () => "aaaaaaa",
    resolveTaskText: (opts) => opts.task ?? null,
    runSessionStartSideEffects: () => {},
    taskFileOptionDescription: "read task text from file",
    writeHandoverWarnings: () => {},
    codexModelPorts: ports,
    spawnSync: (_command, args, options) => {
      const { input, env } = options as SpawnCall;
      calls.push({ args: args as readonly string[], input, env });
      return passingReviewer(calls.at(-1) as SpawnCall);
    },
  });
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  const previousExitCode = process.exitCode;
  try {
    program.parse([
      ...["node", "ut-tdd", "codex", "--role", "blind-reviewer", "--task", "t", "--execute"],
      ...["--review-pr", "465", "--review-head", "a".repeat(40), "--review-revision", "r1"],
      ...["--review-author-family", "claude", "--review-author-model", "sonnet"],
    ]);
    const errors = stderr.mock.calls.map(([chunk]) => String(chunk)).join("");
    expect(process.exitCode, errors).toBe(0);
    const receipts = join(root, ".ut-tdd", "review", "receipts");
    return {
      calls,
      errors,
      events: readReviewCustodyAudit(root),
      receipts: readdirSync(receipts).map((name) =>
        createHash("sha256")
          .update(readFileSync(join(receipts, name)))
          .digest("hex"),
      ),
    };
  } finally {
    process.exitCode = previousExitCode;
    for (const spy of [stdout, stderr, cwd]) spy.mockRestore();
  }
};

describe("U-CXSER: 解決した ID の使い回しと記録 (#2939)", () => {
  it("CANDIDATE-U-CXSER-011: execute の 1 要求は 1 回だけ解決し、引数と audit が同じ ID になる", () => {
    const ports = memoryPorts({
      outputs: [
        refreshedOutput(LIST_A),
        refreshedOutput([...LIST_A, { slug: "gpt-7-sol", visibility: "list" }]),
      ],
    });
    const launch = routeDelegation({ ...delegation, execute: true, codexModelPorts: ports });
    const id = "gpt-6.2-sol";
    expect(ports.calls.fetch).toBe(1);
    expect([launch?.routing.model, launch?.resolvedModel]).toEqual([id, id]);
    expect(launch?.auditLines.join("\n")).toContain(`model=${id} `);
    const plan = buildAdapterPlan(
      {
        ...delegation,
        model: launch?.routing.model,
        resolvedModel: launch?.resolvedModel,
        execute: true,
      },
      "codex-only",
    );
    expect(plan.args).toContain(id);
    expect(plan.model).toBe(id);
  });

  it("CANDIDATE-U-CXSER-011: review の引数・attempt・verdict・receipt・audit が同じ ID になる", () => {
    const ports = changingPorts();
    const { calls, errors, events, receipts } = runReview(ports);
    const id = "gpt-6.2-sol";
    expect(ports.calls.fetch).toBe(1);
    expect(calls).toHaveLength(1);
    const [call] = calls as [SpawnCall];
    expect(call.args.join(" ")).toContain(id);
    expect(call.args.join(" ")).not.toMatch(/gpt-[789]-sol/);
    const prompt = [...call.args, String(call.input ?? "")].join("\n");
    expect(/reviewer_model:\s*(\S+)/.exec(prompt)?.[1]).toBe(id);
    const completed = events.find(({ kind }) => kind === "attempt_completed");
    const verdict = readFileSync(completed?.verdictPath ?? "", "utf8");
    expect(verdict).toContain(`reviewer_model: ${id}\n`);
    expect(events.map(({ kind, model }) => [kind, model])).toContainEqual([
      "attempt_completed",
      id,
    ]);
    expect(events.every(({ model }) => model === undefined || model === id)).toBe(true);
    // receipt の本文は model を持たない。ID を持つ完了の記録に、file の digest で結び付く。
    expect(receipts).toEqual([completed?.receiptFileDigest]);
    expect(errors).toContain(`model=${id} `);
    expect(errors).not.toMatch(/gpt-[789]-sol/);
  });

  it("CANDIDATE-U-CXSER-013: dry-run は取得の port を呼ばず、系列名と未解決を出す", () => {
    const ports = memoryPorts({ outputs: [refreshedOutput(LIST_A)] });
    const launch = routeDelegation({ ...delegation, execute: false, codexModelPorts: ports });
    expect(ports.calls.fetch).toBe(0);
    expect(launch?.routing.model).toBe("sol");
    expect(launch?.auditLines).toContain("codex_model_resolution: series=sol unresolved");
  });

  it("CANDIDATE-U-CXSER-013: advisor の dry-run も Codex を起動せず、系列名と未解決を出す", () => {
    const box = createCodexSandbox((repo) => ensureTrackedProjectIdentity(repo));
    onTestFinished(() => box.dispose());
    box.setEngine({ refreshed: true, models: LIST_A });
    // 1 回だけ置く。起動のたびに置くと、実行中の node への hard link を上書きしようとして ETXTBSY になる。
    const bin = box.installEngine(
      join(box.root, "bin", process.platform === "win32" ? "codex.exe" : "codex"),
    );
    const advisor = (...extra: string[]) =>
      spawnSync(
        process.execPath,
        [
          join(process.cwd(), "src", "cli.ts"),
          ...["advisor", "--task", "t", "--provider", "codex", "--mode", "codex-only", ...extra],
        ],
        {
          cwd: box.repo,
          env: { ...box.env, UT_TDD_CODEX_BIN: bin },
          encoding: "utf8",
          windowsHide: true,
        },
      );
    const dry = advisor();
    expect(dry.status, dry.stderr).toBe(0);
    expect(dry.stdout).toContain("model=sol ");
    expect(dry.stdout).toContain("codex_model_resolution: series=sol unresolved");
    expect(dry.stdout + dry.stderr).not.toMatch(/gpt-\d/);
    expect(box.calls()).toEqual([]);
    // 対照: 同じ stub は、実際に起動すれば一覧の取得を記録する。
    advisor("--execute");
    expect(box.calls()[0]?.args).toEqual(["debug", "models"]);
  }, 120_000);

  it("CANDIDATE-U-CXSER-016: 世代の違いは最新を著者とし、系列の違いは曖昧で止める", () => {
    expect(deriveFrom(["gpt-6.1-sol", "gpt-6.2-sol"])).toEqual({ ok: true, model: "gpt-6.2-sol" });
    expect(deriveFrom(["gpt-6.2-sol", "gpt-6-luna"])).toEqual({
      ok: false,
      reason: "review_author_model_record_ambiguous",
    });
  });

  it("CANDIDATE-U-CXSER-019: 価格表に無い世代へ、同じ系列の単価を流用しない", () => {
    const usage = { inputTokens: 1000, outputTokens: 1000, cachedInputTokens: 0 };
    expect(computeCodexCostUsd({ model: "gpt-6.1-sol", ...usage })).not.toBeNull();
    expect(computeCodexCostUsd({ model: "gpt-6.2-sol", ...usage })).toBeNull();
  });
});
