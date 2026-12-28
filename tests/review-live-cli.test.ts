import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import { claudeReviewVerdictEditRule } from "../src/cli/delegation.ts";
import {
  executeLiveReviewDelegation,
  registerLiveReviewCommands,
  validateLiveReviewSubject,
} from "../src/cli/review-live.ts";
import {
  issueReviewRequest,
  type ReviewVerdictProjectionResult,
} from "../src/feedback/review-attestation.ts";
import type { ClaudeReviewInboxEntry } from "../src/runtime/claude-memory-wake.ts";
import { resolveProjectMemoryRoot } from "../src/runtime/project-memory-root.ts";
import { prepareReviewFixtureRoot, withReviewHome } from "./support/delegation-record-fixture.ts";
import { removeTestTree } from "./support/temp-tree.ts";

const head = "a".repeat(40);
const roots: string[] = [];

function fixture(): {
  root: string;
  envelopePath: string;
  memoryPath: string;
  envelope: ClaudeReviewInboxEntry;
} {
  const root = mkdtempSync(join(tmpdir(), "ut-review-live-cli-"));
  roots.push(prepareReviewFixtureRoot(root, "fixture/review-live-cli"));
  const memoryDirectory = join(root, ".ut-tdd", "memory");
  mkdirSync(memoryDirectory, { recursive: true });
  const memoryPath = join(memoryDirectory, "feedback-d3a.md");
  writeFileSync(
    memoryPath,
    [
      "---",
      "memory_id: memory:d3a",
      "kind: feedback",
      'title: "D3a"',
      "tags: []",
      "updated_at: 2026-08-14T00:00:00.000Z",
      "---",
      "review task",
    ].join("\n"),
    "utf8",
  );
  const request = {
    memoryId: "memory:d3a",
    pr: 319,
    exactHead: head,
    reviewRevision: "review-d3a-cli",
    authorFamily: "codex" as const,
    authorModel: "gpt-6-luna", // live consume は authorModel 必須 (#2480)。live-dispatch と同じ model
    requestedAt: "2026-08-14T00:00:00.000Z",
  };
  const issued = issueReviewRequest({ repoRoot: root, request });
  if (!issued.ok) throw new Error("fixture request failed");
  const canonicalRequest = issued.request;
  const envelope: ClaudeReviewInboxEntry = {
    schemaVersion: "ut-tdd.claude-inbox/v3",
    purpose: "review",
    id: "memory:d3a:review",
    memoryId: canonicalRequest.memoryId,
    body: "identity must not be read from this prose",
    originRuntime: "codex",
    operationId: "review-d3a-cli",
    targetWorkspaceId: "b".repeat(64),
    createdAt: canonicalRequest.requestedAt,
    requestDigest: issued.digest,
    requestPath: relative(root, issued.path).replaceAll("\\", "/"),
    memoryPath: relative(root, memoryPath).replaceAll("\\", "/"),
    pr: canonicalRequest.pr,
    exactHead: canonicalRequest.exactHead,
    reviewRevision: canonicalRequest.reviewRevision,
    authorFamily: canonicalRequest.authorFamily,
  };
  const envelopePath = join(root, "envelope.json");
  writeFileSync(envelopePath, JSON.stringify(envelope), "utf8");
  return { root, envelopePath, memoryPath, envelope };
}

function wakeInboxRoot(root: string): string {
  const project = resolveProjectMemoryRoot(root);
  if (!project.ok) throw new Error(project.reason);
  return join(project.runtimeBusRoot, "claude-memory-wake", "inbox");
}

afterEach(() => {
  while (roots.length > 0) removeTestTree(roots.pop() as string);
});

describe("review live CLI composition", () => {
  const executionCliPath = join(process.cwd(), "src", "cli.ts");

  it("U-RVATT-042 validates a real commit and exact PR HEAD before dispatch", () => {
    const calls: Array<{ command: string; args: readonly string[] }> = [];
    const run = (command: string, args: readonly string[]) => {
      calls.push({ command, args });
      if (command === "git") return { status: 0, stdout: "" };
      return { status: 0, stdout: `${head}\n` };
    };

    expect(validateLiveReviewSubject({ repoRoot: "repo", pr: 319, head, run })).toEqual({
      ok: true,
    });
    expect(calls).toEqual([
      { command: "git", args: ["cat-file", "-e", `${head}^{commit}`] },
      { command: "gh", args: ["pr", "view", "319", "--json", "headRefOid", "--jq", ".headRefOid"] },
    ]);
  });

  it.each([
    [{ status: 1, stdout: "" }, { status: 0, stdout: `${head}\n` }, "exact_head_not_found"],
    [{ status: 0, stdout: "" }, { status: 1, stdout: "" }, "pull_request_head_unavailable"],
    [
      { status: 0, stdout: "" },
      { status: 0, stdout: "not-a-sha\n" },
      "pull_request_head_unavailable",
    ],
    [
      { status: 0, stdout: "" },
      { status: 0, stdout: `${"b".repeat(40)}\n` },
      "pull_request_head_mismatch",
    ],
  ] as const)("U-RVATT-042 fails closed as %s", (gitResult, ghResult, reason) => {
    const run = vi.fn().mockReturnValueOnce(gitResult).mockReturnValueOnce(ghResult);
    expect(validateLiveReviewSubject({ repoRoot: "repo", pr: 319, head, run })).toEqual({
      ok: false,
      reason,
    });
  });

  it("U-MEMWAKE-007: routes the derived wake to the live workspace while preserving request identity", async () => {
    const { root, memoryPath } = fixture();
    execFileSync("git", ["init", "-q"], { cwd: root });
    const targetWorkspaceId = "f".repeat(64);
    const program = new Command().exitOverride();
    registerLiveReviewCommands(program.command("review"), {
      repoRoot: () => root,
      providerAvailable: () => true,
      validateReviewSubject: () => ({ ok: true }),
      resolveWakeTarget: () => ({
        ok: true,
        workspaceId: targetWorkspaceId,
        sessionId: "claude-session",
      }),
    });
    const originalWrite = process.stdout.write;
    const originalExitCode = process.exitCode;
    process.stdout.write = (() => true) as typeof process.stdout.write;
    try {
      await program.parseAsync([
        "node",
        "ut-tdd",
        "review",
        "live-dispatch",
        "--memory-id",
        "memory:d3a",
        "--memory-path",
        relative(root, memoryPath).replaceAll("\\", "/"),
        "--pr",
        "319",
        "--head",
        head,
        "--revision",
        "review-d3a-routing",
        "--author-family=codex",
        "--author-model=gpt-6-luna",
        "--json",
      ]);
    } finally {
      process.stdout.write = originalWrite;
      process.exitCode = originalExitCode;
    }
    const inbox = wakeInboxRoot(root);
    const files = readdirSync(inbox).filter((name) => name.endsWith(".json"));
    expect(files).toHaveLength(1);
    const envelope = JSON.parse(readFileSync(join(inbox, files[0]), "utf8")) as Record<
      string,
      unknown
    >;
    const requestFiles = readdirSync(join(root, ".ut-tdd", "review", "requests"));
    expect(requestFiles).toHaveLength(1);
    const requestPath = join(root, ".ut-tdd", "review", "requests", requestFiles[0]);
    const request = JSON.parse(readFileSync(requestPath, "utf8")) as Record<string, unknown>;
    expect(envelope).toMatchObject({
      targetWorkspaceId,
      exactHead: head,
      pr: 319,
      reviewRevision: request.reviewRevision,
    });
    const envelopeIdentity = statSync(envelope.requestPath as string, { bigint: true });
    const requestIdentity = statSync(requestPath, { bigint: true });
    expect({ dev: envelopeIdentity.dev, ino: envelopeIdentity.ino }).toEqual({
      dev: requestIdentity.dev,
      ino: requestIdentity.ino,
    });
  });

  it("U-MEMWAKE-007: keeps the canonical request as backlog when no live target exists", async () => {
    const { root, memoryPath } = fixture();
    execFileSync("git", ["init", "-q"], { cwd: root });
    const program = new Command().exitOverride();
    registerLiveReviewCommands(program.command("review"), {
      repoRoot: () => root,
      providerAvailable: () => true,
      validateReviewSubject: () => ({ ok: true }),
      resolveWakeTarget: () => ({ ok: false, reason: "no_live_claude_workspace" }),
    });
    const originalWrite = process.stdout.write;
    const originalExitCode = process.exitCode;
    process.stdout.write = (() => true) as typeof process.stdout.write;
    try {
      await program.parseAsync([
        "node",
        "ut-tdd",
        "review",
        "live-dispatch",
        "--memory-id",
        "memory:d3a",
        "--memory-path",
        relative(root, memoryPath).replaceAll("\\", "/"),
        "--pr",
        "319",
        "--head",
        head,
        "--revision",
        "review-d3a-no-target",
        "--author-family=codex",
        "--author-model=gpt-6-luna",
        "--json",
      ]);
    } finally {
      process.stdout.write = originalWrite;
      process.exitCode = originalExitCode;
    }
    const requests = readdirSync(join(root, ".ut-tdd", "review", "requests"));
    expect(requests).toHaveLength(1);
    expect(() => readdirSync(wakeInboxRoot(root))).toThrow();
  });

  it("U-RVATT-024: does not resolve Claude workspace for a Codex reviewer", async () => {
    const { root, memoryPath } = fixture();
    execFileSync("git", ["init", "-q"], { cwd: root });
    const resolveWakeTarget = vi.fn(() => ({
      ok: true as const,
      workspaceId: "f".repeat(64),
      sessionId: "claude-session",
    }));
    const program = new Command().exitOverride();
    registerLiveReviewCommands(program.command("review"), {
      repoRoot: () => root,
      providerAvailable: () => true,
      validateReviewSubject: () => ({ ok: true }),
      resolveWakeTarget,
    });
    const originalWrite = process.stdout.write;
    const originalExitCode = process.exitCode;
    process.stdout.write = (() => true) as typeof process.stdout.write;
    try {
      await program.parseAsync([
        "node",
        "ut-tdd",
        "review",
        "live-dispatch",
        "--memory-id",
        "memory:d3a",
        "--memory-path",
        relative(root, memoryPath).replaceAll("\\", "/"),
        "--pr",
        "319",
        "--head",
        head,
        "--revision",
        "review-d3a-codex-target",
        "--author-family=claude",
        "--author-model=claude-opus-5-5",
        "--json",
      ]);
    } finally {
      process.stdout.write = originalWrite;
      process.exitCode = originalExitCode;
    }
    expect(resolveWakeTarget).not.toHaveBeenCalled();
    expect(() => readdirSync(wakeInboxRoot(root))).toThrow();
    const requests = readdirSync(join(root, ".ut-tdd", "review", "requests"));
    expect(requests).toHaveLength(2);
    expect(
      requests.filter((name) => {
        const request = JSON.parse(
          readFileSync(join(root, ".ut-tdd", "review", "requests", name), "utf8"),
        ) as { authorFamily?: string };
        return request.authorFamily === "claude";
      }),
    ).toHaveLength(1);
  });

  it("U-RVATT-024: uses an injected Codex wake surface without touching Claude workspace", async () => {
    const { root, memoryPath } = fixture();
    execFileSync("git", ["init", "-q"], { cwd: root });
    const resolveWakeTarget = vi.fn(() => ({
      ok: true as const,
      workspaceId: "f".repeat(64),
      sessionId: "claude-session",
    }));
    const publishCodexReviewWake = vi.fn();
    const program = new Command().exitOverride();
    registerLiveReviewCommands(program.command("review"), {
      repoRoot: () => root,
      providerAvailable: () => true,
      validateReviewSubject: () => ({ ok: true }),
      resolveWakeTarget,
      publishCodexReviewWake,
    });
    const originalWrite = process.stdout.write;
    const originalExitCode = process.exitCode;
    process.stdout.write = (() => true) as typeof process.stdout.write;
    try {
      await program.parseAsync([
        "node",
        "ut-tdd",
        "review",
        "live-dispatch",
        "--memory-id",
        "memory:d3a",
        "--memory-path",
        relative(root, memoryPath).replaceAll("\\", "/"),
        "--pr",
        "319",
        "--head",
        head,
        "--revision",
        "review-d3a-codex-surface",
        "--author-family=claude",
        "--author-model=claude-opus-5-5",
        "--json",
      ]);
    } finally {
      process.stdout.write = originalWrite;
      process.exitCode = originalExitCode;
    }
    expect(resolveWakeTarget).not.toHaveBeenCalled();
    expect(publishCodexReviewWake).toHaveBeenCalledWith(
      realpathSync.native(root),
      expect.objectContaining({ purpose: "review", reviewer: "codex" }),
    );
    expect(() => readdirSync(wakeInboxRoot(root))).toThrow();
  });

  it("U-RVATT-031 grants Claude only the consumer-derived exact verdict path", () => {
    const root = join(tmpdir(), "ut-review-permission-root");
    const digest = "c".repeat(64);
    const verdict = join(
      root,
      ".ut-tdd",
      "review",
      "verdicts",
      digest,
      "attempts",
      "attempt-2",
      "verdict.txt",
    );

    expect(claudeReviewVerdictEditRule(root, verdict)).toBe(
      `Edit(.ut-tdd/review/verdicts/${digest}/attempts/attempt-2/verdict.txt)`,
    );
    expect(claudeReviewVerdictEditRule(root, join(root, "src", "cli.ts"))).toBeUndefined();
    expect(claudeReviewVerdictEditRule(root, join(root, "..", "verdict.txt"))).toBeUndefined();
  });

  it("U-RVATT-027 executes canonical task resolution and delegated-review argv before publishing", async () => {
    const { root, envelopePath, memoryPath, envelope } = fixture();
    const projection: Extract<ReviewVerdictProjectionResult, { ok: true }> = {
      ok: true,
      path: join(root, ".ut-tdd", "review", "receipts", "receipt.json"),
      digest: "receipt-digest",
      receipt: {
        memoryId: "memory:d3a",
        pr: 319,
        head,
        reviewRevision: envelope.reviewRevision,
        reviewerFamily: "claude",
        kind: "verdict",
        verdict: "PASS",
        blockingFindings: [],
        at: "2026-08-14T00:01:00.000Z",
      },
    };
    const runReview = vi.fn(
      (_input: { repoRoot: string; provider: "codex" | "claude"; args: readonly string[] }) =>
        projection,
    );
    const publishReceipt = vi.fn();
    const program = new Command().exitOverride();
    registerLiveReviewCommands(program.command("review"), {
      repoRoot: () => root,
      providerAvailable: () => true,
      runReview,
      publishReceipt,
    });
    const originalWrite = process.stdout.write;
    process.stdout.write = (() => true) as typeof process.stdout.write;
    try {
      await program.parseAsync([
        "node",
        "ut-tdd",
        "review",
        "live-consume",
        "--envelope",
        envelopePath,
        "--json",
      ]);
    } finally {
      process.stdout.write = originalWrite;
    }
    expect(runReview).toHaveBeenCalledTimes(1);
    const call = runReview.mock.calls[0]?.[0];
    expect(call).toEqual({
      repoRoot: expect.any(String),
      provider: "claude",
      args: expect.arrayContaining([
        "--review-head",
        head,
        "--review-author-family",
        "codex",
        "--execute",
      ]),
    });
    expect(realpathSync.native(call?.repoRoot as string)).toBe(realpathSync.native(root));
    const taskFileIndex = call?.args.indexOf("--task-file") ?? -1;
    expect(taskFileIndex).toBeGreaterThanOrEqual(0);
    expect(realpathSync.native(call?.args[taskFileIndex + 1] as string)).toBe(
      realpathSync.native(memoryPath),
    );
    expect(publishReceipt).toHaveBeenCalledWith(call?.repoRoot, projection);
  });

  it("U-RVATT-036 obtains receipt provider/model/role/time/exit facts through the real delegation CLI", () => {
    const { root, memoryPath } = fixture();
    const binRoot = mkdtempSync(join(tmpdir(), "ut-review-provider-"));
    roots.push(binRoot);
    const helper = join(binRoot, "write-verdict.cjs");
    writeFileSync(
      helper,
      String.raw`const fs = require("node:fs");
let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { prompt += chunk; });
process.stdin.on("end", () => {
  const fields = [
    "schema_version", "request_digest", "attempt", "pr", "exact_head",
    "review_revision", "reviewer_provider", "reviewer_model", "invocation_nonce",
  ].map((key) => {
    const match = prompt.match(new RegExp("^" + key + ":\\s*(.*)$", "m"));
    return key + ": " + (match ? match[1].trim() : "");
  }).join("\n");
  fs.writeFileSync(process.env.UT_TDD_REVIEW_VERDICT_FILE, fields + "\nATTACK: fixture counter-example attempt\nVERDICT: PASS\n", "utf8");
  process.stdout.write("VERDICT: PASS\n");
});
`,
      "utf8",
    );
    const stub = join(binRoot, process.platform === "win32" ? "claude.cmd" : "claude");
    writeFileSync(
      stub,
      process.platform === "win32"
        ? `@echo off\r\nif "%~1"=="--version" (echo claude 0.0.0-stub& exit /b 0)\r\nnode "${helper}"\r\nexit /b 0\r\n`
        : `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "claude 0.0.0-stub"; exit 0; fi\nexec node "${helper}"\n`,
      "utf8",
    );
    if (process.platform !== "win32") chmodSync(stub, 0o755);
    const previous = process.env.UT_TDD_CLAUDE_BIN;
    process.env.UT_TDD_CLAUDE_BIN = stub;
    try {
      const result = executeLiveReviewDelegation({
        repoRoot: withReviewHome(root),
        cliPath: join(process.cwd(), "src", "cli.ts"),
        provider: "claude",
        args: [
          "--role",
          "blind-reviewer",
          "--task-file",
          memoryPath,
          "--review-pr=319",
          "--review-author-model=gpt-6-luna",
          "--review-head",
          head,
          "--review-revision",
          "review-d3a-cli",
          "--review-author-family",
          "codex",
          "--review-memory-id",
          "memory:d3a",
          "--execute",
          "--json",
        ],
      });
      expect(result, JSON.stringify(result)).toMatchObject({
        ok: true,
        receipt: {
          memoryId: "memory:d3a",
          pr: 319,
          head,
          reviewRevision: expect.stringMatching(/^rv1-[a-f0-9]{64}$/),
          reviewerFamily: "claude",
          verdict: "PASS",
        },
      });
    } finally {
      if (previous === undefined) delete process.env.UT_TDD_CLAUDE_BIN;
      else process.env.UT_TDD_CLAUDE_BIN = previous;
    }
  }, 30_000);

  it("U-RVATT-029 lets a reviewer that never reads env write the verdict file from the injected literal path", () => {
    // 2026-08-14 実測: delegated Claude が `VERDICT: PASS` を stdout へ返しながら
    // UT_TDD_REVIEW_VERDICT_FILE の値を解決できず (permission が env / printenv / echo $VAR を
    // 拒否)、verdict file 0 → receipt 0 → wrapper deny という恒久 fail が起きた。
    // stub は env を参照せず literal path だけで書く。env 名だけ渡す実装へ戻ると receipt が立たない (RED)。
    const { root, memoryPath } = fixture();
    const binRoot = mkdtempSync(join(tmpdir(), "ut-review-provider-noenv-"));
    roots.push(binRoot);
    const helper = join(binRoot, "write-verdict.cjs");
    writeFileSync(
      helper,
      String.raw`const fs = require("node:fs");
let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  prompt += chunk;
});
process.stdin.on("end", () => {
  // 環境変数は一切参照しない。契約本文に埋め込まれた literal path だけを使う。
  const match = prompt.match(/([A-Za-z]:[\\/][^\s"'()]*verdict\.txt|\/[^\s"'()]*verdict\.txt)/);
  if (!match) {
    process.stdout.write("no literal verdict path in contract\n");
    process.exit(0);
  }
  const fields = [
    "schema_version", "request_digest", "attempt", "pr", "exact_head",
    "review_revision", "reviewer_provider", "reviewer_model", "invocation_nonce",
  ].map((key) => {
    const field = prompt.match(new RegExp("^" + key + ":\\s*(.*)$", "m"));
    return key + ": " + (field ? field[1].trim() : "");
  }).join("\n");
  fs.writeFileSync(match[1], fields + "\nATTACK: fixture counter-example attempt\nVERDICT: PASS\n", "utf8");
  process.stdout.write("VERDICT: PASS\n");
});
`,
      "utf8",
    );
    const stub = join(binRoot, process.platform === "win32" ? "claude.cmd" : "claude");
    writeFileSync(
      stub,
      process.platform === "win32"
        ? `@echo off\r\nif "%~1"=="--version" (echo claude 0.0.0-stub& exit /b 0)\r\nnode "${helper}"\r\nexit /b 0\r\n`
        : `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "claude 0.0.0-stub"; exit 0; fi\nexec node "${helper}"\n`,
      "utf8",
    );
    if (process.platform !== "win32") chmodSync(stub, 0o755);
    const previous = process.env.UT_TDD_CLAUDE_BIN;
    process.env.UT_TDD_CLAUDE_BIN = stub;
    try {
      const result = executeLiveReviewDelegation({
        repoRoot: withReviewHome(root),
        cliPath: join(process.cwd(), "src", "cli.ts"),
        provider: "claude",
        args: [
          "--role",
          "blind-reviewer",
          "--task-file",
          memoryPath,
          "--review-pr=319",
          "--review-author-model=gpt-6-luna",
          "--review-head",
          head,
          "--review-revision",
          "review-d3a-noenv",
          "--review-author-family",
          "codex",
          "--review-memory-id",
          "memory:d3a",
          "--execute",
          "--json",
        ],
      });
      expect(result, JSON.stringify(result)).toMatchObject({
        ok: true,
        receipt: { pr: 319, head, reviewerFamily: "claude", verdict: "PASS" },
      });
    } finally {
      if (previous === undefined) delete process.env.UT_TDD_CLAUDE_BIN;
      else process.env.UT_TDD_CLAUDE_BIN = previous;
    }
  }, 30_000);

  it.each([
    ["parent", ["review", "--json", "live-consume"]],
    ["child", ["review", "live-consume", "--json"]],
  ] as const)("U-RVATT-036 returns consumer deny JSON through the real CLI when --json is on the %s command", (_position, commandArgs) => {
    const { root, envelopePath } = fixture();
    execFileSync("git", ["init", "-q"], { cwd: root });
    const binRoot = mkdtempSync(join(tmpdir(), "ut-review-deny-provider-"));
    roots.push(binRoot);
    const stub = join(binRoot, process.platform === "win32" ? "claude.cmd" : "claude");
    writeFileSync(
      stub,
      process.platform === "win32"
        ? '@echo off\r\nif "%~1"=="--version" (echo claude 0.0.0-stub& exit /b 0)\r\nexit /b 1\r\n'
        : '#!/bin/sh\nif [ "$1" = "--version" ]; then echo claude 0.0.0-stub; exit 0; fi\nexit 1\n',
      "utf8",
    );
    if (process.platform !== "win32") chmodSync(stub, 0o755);

    const cliPath = executionCliPath;
    const result = spawnSync(
      process.execPath,
      [cliPath, ...commandArgs, "--envelope", envelopePath],
      {
        cwd: root,
        encoding: "utf8",
        timeout: 15_000,
        windowsHide: true,
        env: {
          ...process.env,
          UT_TDD_CLAUDE_BIN: stub,
          UT_TDD_CODEX_BIN: stub,
        },
      },
    );

    expect(result.status, result.stderr).toBe(1);
    expect(JSON.parse(result.stdout) as unknown).toEqual({
      ok: false,
      reason: "consumer_runtime_absent",
    });
  });

  it("U-RVATT-036 surfaces a nonzero delegation's typed verdict rejection reason on stderr", async () => {
    const { root, envelopePath } = fixture();
    execFileSync("git", ["init", "-q"], { cwd: root });
    const binRoot = mkdtempSync(join(tmpdir(), "ut-review-rejected-provider-"));
    roots.push(binRoot);
    const helper = join(binRoot, "write-rejected-verdict.cjs");
    writeFileSync(
      helper,
      String.raw`const fs = require("node:fs");
let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { prompt += chunk; });
process.stdin.on("end", () => {
  const fields = [
    "schema_version", "request_digest", "attempt", "pr", "exact_head",
    "review_revision", "reviewer_provider", "reviewer_model", "invocation_nonce",
  ].map((key) => {
    const match = prompt.match(new RegExp("^" + key + ":\\s*(.*)$", "m"));
    return key + ": " + (match ? match[1].trim() : "");
  }).join("\n");
  const rejectedFields = fields.replace(
    /^(request_digest: ).*$/m,
    "$1" + "b".repeat(64),
  );
  fs.writeFileSync(
    process.env.UT_TDD_REVIEW_VERDICT_FILE,
    rejectedFields + "\nVERDICT: PASS\nnegative: reviewer body detail\n",
    "utf8",
  );
  process.stdout.write("VERDICT: PASS\n");
});
`,
      "utf8",
    );
    const stub = join(binRoot, process.platform === "win32" ? "claude.cmd" : "claude");
    writeFileSync(
      stub,
      process.platform === "win32"
        ? `@echo off\r\nif "%~1"=="--version" (echo claude 0.0.0-stub& exit /b 0)\r\nnode "${helper}"\r\nexit /b 0\r\n`
        : `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "claude 0.0.0-stub"; exit 0; fi\nexec node "${helper}"\n`,
      "utf8",
    );
    if (process.platform !== "win32") chmodSync(stub, 0o755);
    const program = new Command().exitOverride();
    registerLiveReviewCommands(program.command("review"), {
      repoRoot: () => root,
      providerAvailable: () => true,
      runReview: ({ repoRoot, provider, args }) =>
        executeLiveReviewDelegation({
          repoRoot: withReviewHome(repoRoot),
          provider,
          args,
          cliPath: executionCliPath,
        }),
    });
    const stdout: string[] = [];
    const stderr: string[] = [];
    const originalStdoutWrite = process.stdout.write;
    const originalStderrWrite = process.stderr.write;
    const originalExitCode = process.exitCode;
    const previousClaudeBin = process.env.UT_TDD_CLAUDE_BIN;
    let observedExitCode: typeof process.exitCode;
    process.stdout.write = ((chunk: string | Uint8Array) => {
      stdout.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderr.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    process.env.UT_TDD_CLAUDE_BIN = stub;
    try {
      await program.parseAsync([
        "node",
        "ut-tdd",
        "review",
        "live-consume",
        "--envelope",
        envelopePath,
      ]);
    } finally {
      observedExitCode = process.exitCode;
      process.stdout.write = originalStdoutWrite;
      process.stderr.write = originalStderrWrite;
      process.exitCode = originalExitCode;
      if (previousClaudeBin === undefined) delete process.env.UT_TDD_CLAUDE_BIN;
      else process.env.UT_TDD_CLAUDE_BIN = previousClaudeBin;
    }
    expect(observedExitCode).toBe(1);
    expect(stdout).toEqual([]);
    expect(stderr.join("")).toContain("verdict_identity_mismatch");
  }, 30_000);

  it.each([
    [
      "success payload",
      JSON.stringify({ review: { ok: true, receipt: {} } }),
      "reviewer_execution_failed",
    ],
    ["empty stdout", "", "reviewer_execution_failed"],
    ["malformed stdout", "not-json", "reviewer_execution_failed"],
    [
      "unknown rejection",
      JSON.stringify({ review: { ok: false, reason: "unrecognized_reason" } }),
      "reviewer_execution_failed",
    ],
    [
      "reviewer exit nonzero",
      JSON.stringify({ review: { ok: false, reason: "reviewer_exit_nonzero" } }),
      "reviewer_exit_nonzero",
    ],
    [
      "verdict absent after provider failure",
      JSON.stringify({ review: { ok: false, reason: "verdict_absent_after_provider_failure" } }),
      "verdict_absent_after_provider_failure",
    ],
  ] as const)("U-RVATT-036 handles nonzero child %s fail-closed", (_name, childStdout, reason) => {
    const root = mkdtempSync(join(tmpdir(), "ut-review-nonzero-child-"));
    roots.push(root);
    const childPath = join(root, "child.cjs");
    writeFileSync(
      childPath,
      `process.stdout.write(${JSON.stringify(childStdout)});\nprocess.exitCode = 1;\n`,
      "utf8",
    );
    expect(
      executeLiveReviewDelegation({
        repoRoot: root,
        provider: "claude",
        args: [],
        cliPath: childPath,
      }),
    ).toEqual({ ok: false, reason });
  });

  it.each([
    ["parent", ["review", "--json", "live-dispatch"]],
    ["child", ["review", "live-dispatch", "--json"]],
  ] as const)("U-RVATT-042 emits parseable deny JSON through the real live-dispatch CLI with --json on the %s command", (_position, commandArgs) => {
    const { root, memoryPath } = fixture();
    execFileSync("git", ["init", "-q"], { cwd: root });
    const binRoot = mkdtempSync(join(tmpdir(), "ut-review-dispatch-provider-"));
    roots.push(binRoot);
    const stub = join(binRoot, process.platform === "win32" ? "provider.cmd" : "provider");
    writeFileSync(
      stub,
      process.platform === "win32"
        ? "@echo off\r\necho provider 0.0.0-stub\r\nexit /b 0\r\n"
        : "#!/bin/sh\necho provider 0.0.0-stub\nexit 0\n",
      "utf8",
    );
    if (process.platform !== "win32") chmodSync(stub, 0o755);

    const result = spawnSync(
      process.execPath,
      [
        join(process.cwd(), "src", "cli.ts"),
        ...commandArgs,
        "--memory-id",
        "memory:d3a",
        "--memory-path",
        relative(root, memoryPath).replaceAll("\\", "/"),
        "--pr",
        "319",
        "--head",
        head,
        "--revision",
        "review-d3a-json-deny",
        "--author-family=codex",
        "--author-model=gpt-6-luna",
      ],
      {
        cwd: root,
        encoding: "utf8",
        timeout: 15_000,
        windowsHide: true,
        env: {
          ...process.env,
          UT_TDD_CLAUDE_BIN: stub,
          UT_TDD_CODEX_BIN: stub,
        },
      },
    );

    expect(result.status, result.stderr).toBe(1);
    expect(JSON.parse(result.stdout) as unknown).toMatchObject({
      ok: false,
      reason: "exact_head_not_found",
    });
  });
});
