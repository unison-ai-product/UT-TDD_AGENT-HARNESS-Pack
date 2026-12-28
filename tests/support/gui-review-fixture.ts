import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { expect, vi } from "vitest";
import { registerLiveReviewCommands } from "../../src/cli/review-live.ts";
import {
  issueReviewRequest,
  type ReviewAttestationRequest,
} from "../../src/feedback/review-attestation.ts";
import { evaluateMergeGate, loadReviewInputs } from "../../src/feedback/review-merge-gate.ts";
import { readReviewCustodyAudit } from "../../src/feedback/review-verdict-custody.ts";
import { withReviewHome } from "./review-home-fixture.ts";
import { removeTestTree } from "./temp-tree.ts";

// `review submit` (#907) の test が共有する repo・home・session 記録・command の呼び出し。

export type Family = "codex" | "claude";
export type Lane = Family | "antigravity";

export const HEAD = "a".repeat(40);
export const PR = 907;
export const CLAUDE_ID = "11111111-2222-4333-8444-555555555555";
export const CODEX_ID = "01a2a5e2-0eef-7290-9b68-a382146c8a85";
export const ANTIGRAVITY_ID = "0b6f7a52-1c3d-4e8f-9a10-5d2c7e4b8f31";
export const PASS =
  "ATTACK: replayed an old head -> denied\nVERDICT: PASS\nREFACTOR: not-applicable\n";
export const FLAG =
  "VERDICT: FLAG\nFINDING[correctness]: the guard fails open\nREFACTOR: not-applicable\n";
const SESSION_KEYS = [
  "CLAUDECODE",
  "CLAUDE_CODE_SESSION_ID",
  "CODEX_THREAD_ID",
  "ANTIGRAVITY_CONVERSATION_ID",
] as const;
export const roots: string[] = [];

export function home(): string {
  return process.env.USERPROFILE ?? "";
}

/** 実物と同じ形の session 記録を一時 home に置く。 */
export function writeSession(family: Family, models: readonly string[]): void {
  if (family === "claude") {
    const directory = join(home(), ".claude", "projects", "opened-in-gui");
    mkdirSync(directory, { recursive: true });
    const line = (model: string, isSidechain = false) =>
      JSON.stringify({ type: "assistant", isSidechain, message: { model } });
    writeFileSync(
      join(directory, `${CLAUDE_ID}.jsonl`),
      [
        JSON.stringify({ type: "queue-operation" }),
        ...models.map((model) => line(model)),
        line("claude-haiku-4-5", true),
        line("<synthetic>"),
      ].join("\n"),
    );
    return;
  }
  const directory = join(home(), ".codex", "sessions", "2026", "12", "24");
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, `rollout-2026-12-24T10-00-00-${CODEX_ID}.jsonl`),
    [
      JSON.stringify({
        type: "session_meta",
        payload: { id: CODEX_ID, originator: "codex_vscode" },
      }),
      ...models.map((model) => JSON.stringify({ type: "turn_context", payload: { model } })),
    ].join("\n"),
  );
}

/** Antigravity の GUI の会話の記録。undefined は model の欄が無い応答。 */
export function writeAntigravitySession(models: readonly (string | undefined)[]): void {
  const directory = join(
    home(),
    ".gemini/antigravity/brain",
    ANTIGRAVITY_ID,
    ".system_generated/logs",
  );
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, "transcript.jsonl"),
    [
      { type: "USER_INPUT", source: "USER_EXPLICIT", content: "review" },
      ...models.map((model) => ({ type: "PLANNER_RESPONSE", source: "MODEL", model })),
      { type: "GENERIC", source: "MODEL", content: "ran a command" },
    ]
      .map((line) => JSON.stringify(line))
      .join("\n"),
  );
}

export function openSession(...families: Lane[]): void {
  for (const key of SESSION_KEYS) vi.stubEnv(key, undefined);
  if (families.includes("claude")) {
    vi.stubEnv("CLAUDECODE", "1");
    vi.stubEnv("CLAUDE_CODE_SESSION_ID", CLAUDE_ID);
  }
  if (families.includes("codex")) vi.stubEnv("CODEX_THREAD_ID", CODEX_ID);
  if (families.includes("antigravity")) vi.stubEnv("ANTIGRAVITY_CONVERSATION_ID", ANTIGRAVITY_ID);
}

/** home と session 記録を用意した repo。root の作り方は呼び出し側が渡す。 */
export function prepareGuiReviewRoot(prepare: (root: string) => void): string {
  const root = mkdtempSync(join(tmpdir(), "ut-gui-review-"));
  roots.push(root);
  prepare(root);
  withReviewHome(root);
  writeSession("claude", ["claude-opus-5-6"]);
  writeSession("codex", ["gpt-6-luna", "gpt-6.1-sol"]);
  return root;
}

export function issue(
  root: string,
  authorFamily: ReviewAttestationRequest["authorFamily"],
  over: Partial<ReviewAttestationRequest> = {},
) {
  const issued = issueReviewRequest({
    repoRoot: root,
    strict: true,
    request: {
      memoryId: "memory:gui-review",
      pr: PR,
      exactHead: HEAD,
      reviewRevision: "gui-review-1",
      authorFamily,
      requestedAt: "2026-12-24T00:00:00.000Z",
      ...over,
    },
  });
  if (!issued.ok) throw new Error(issued.reason);
  return issued;
}

export const runReview = vi.fn(() => {
  throw new Error("a second reviewer process must not start");
});

export async function cli(root: string, args: readonly string[], currentHead = HEAD) {
  let stdout = "";
  let stderr = "";
  const publishReceipt = vi.fn();
  const program = new Command().exitOverride();
  registerLiveReviewCommands(program.command("review"), {
    repoRoot: () => root,
    providerAvailable: () => true,
    validateReviewSubject: (_root, _pr, head) =>
      head === currentHead ? { ok: true } : { ok: false, reason: "pull_request_head_mismatch" },
    // 開いている Claude の会話がある状態にする。実機の会話の有無に結果を依存させない。
    resolveWakeTarget: () => ({ ok: true, workspaceId: "f".repeat(64), sessionId: CLAUDE_ID }),
    runReview,
    publishReceipt,
  });
  const out = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    stdout += String(chunk);
    return true;
  });
  const err = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr += String(chunk);
    return true;
  });
  const saved = process.exitCode;
  process.exitCode = undefined;
  try {
    await program.parseAsync(["node", "ut-tdd", "review", ...args]);
    return { code: process.exitCode ?? 0, stdout, stderr, publishReceipt };
  } finally {
    process.exitCode = saved;
    out.mockRestore();
    err.mockRestore();
  }
}

export function submit(
  root: string,
  body?: string,
  currentHead = HEAD,
  selection: readonly string[] = [],
) {
  const args = ["submit", "--pr", String(PR), "--head", HEAD, ...selection];
  if (body !== undefined) {
    const file = join(home(), "verdict-draft.txt");
    writeFileSync(file, body);
    args.push("--verdict-file", file);
  }
  return cli(root, args, currentHead);
}

export function files(root: string, category: "requests" | "receipts" | "verdicts"): string[] {
  const directory = join(root, ".ut-tdd", "review", category);
  return existsSync(directory) ? readdirSync(directory) : [];
}

export function gate(root: string) {
  return evaluateMergeGate({
    pr: PR,
    ...loadReviewInputs(root),
    facts: {
      pr: PR,
      headSha: HEAD,
      evaluatedHeadSha: HEAD,
      state: "OPEN",
      checksGreen: true,
      isDraft: false,
      mergeable: "MERGEABLE",
    },
    now: new Date(Date.now() + 1_000).toISOString(),
  });
}

export function expectUntouched(root: string): void {
  expect(files(root, "receipts")).toEqual([]);
  expect(files(root, "verdicts")).toEqual([]);
  expect(readReviewCustodyAudit(root)).toEqual([]);
}

export function cleanupGuiReviewRoots(): void {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) removeTestTree(root);
}

/** `live-dispatch` が読む依頼の本文を置き、依頼を出す。 */
export function dispatch(root: string, authorFamily: string, extra: readonly string[] = []) {
  const directory = join(root, ".ut-tdd", "memory");
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, "feedback-gui.md"),
    '---\nmemory_id: memory:gui\nkind: feedback\ntitle: "gui"\ntags: []\nupdated_at: 2026-12-24T00:00:00.000Z\n---\nreview task\n',
  );
  return cli(root, [
    "live-dispatch",
    "--memory-id=memory:gui",
    "--memory-path=.ut-tdd/memory/feedback-gui.md",
    `--pr=${PR}`,
    `--head=${HEAD}`,
    "--revision=gui-1",
    `--author-family=${authorFamily}`,
    ...extra,
  ]);
}
