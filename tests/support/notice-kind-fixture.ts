import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { MemoryEntry } from "../../src/memory/index.ts";
import {
  buildClaudeProviderInboxEntry,
  type ClaudeProviderMemoryInboxEntry,
  claudeWorkspaceId,
} from "../../src/runtime/claude-memory-wake.ts";
import { resolveProjectMemoryRoot } from "../../src/runtime/project-memory-root.ts";

export function wakeRoot(root: string): string {
  const project = resolveProjectMemoryRoot(root);
  if (!project.ok) throw new Error(project.reason);
  return join(project.runtimeBusRoot, "claude-memory-wake");
}

export function projectIdOf(root: string): string {
  const project = resolveProjectMemoryRoot(root);
  if (!project.ok) throw new Error(project.reason);
  return project.projectId;
}

export function memoryFor(operation: string, body = "途中経過です"): MemoryEntry {
  return {
    memory_id: `memory:project:${operation}`,
    kind: "project",
    title: operation,
    body,
    tags: ["claude"],
    source_path: `.ut-tdd/memory/project-${operation}.md`,
    updated_at: "2026-12-11T00:00:00.000Z",
    content_hash: "b".repeat(64),
  };
}

export function noticeEntry(
  root: string,
  input: {
    operation: string;
    createdAt: string;
    kind?: "action" | "status";
    sender?: string;
    role?: string;
    body?: string;
    sessionId?: string;
  },
): ClaudeProviderMemoryInboxEntry {
  const status = input.kind === "status";
  return buildClaudeProviderInboxEntry({
    memory: memoryFor(input.operation, input.body),
    projectId: projectIdOf(root),
    workspaceId: claudeWorkspaceId(root),
    operationId: input.operation,
    producer: { provider: "codex", sessionId: input.sender ?? "codex-a" },
    target: status
      ? { scope: "lane", provider: "claude", ...(input.role ? { role: input.role } : {}) }
      : { scope: "session", provider: "claude", sessionId: input.sessionId ?? "claude-s" },
    noticeKind: input.kind,
    now: input.createdAt,
  });
}

export function auditLines(root: string): Record<string, unknown>[] {
  const path = join(root, ".ut-tdd", "logs", "claude-memory-wake.jsonl");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}
