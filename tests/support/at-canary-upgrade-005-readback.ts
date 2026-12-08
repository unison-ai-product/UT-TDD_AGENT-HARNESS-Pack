import { lstatSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import type { makeAt005Fixture } from "./at-canary-upgrade-005.ts";

export const E4_SLOTS = (["before", "cold", "warm1", "warm2"] as const).flatMap((phase) => [
  {
    phase,
    slot: "edit_allow",
    tool: "Edit",
    guard: "work-guard" as const,
    decision: "allow",
    toolUseId: `${phase}-tool-1`,
  },
  {
    phase,
    slot: "edit_deny",
    tool: "Edit",
    guard: "work-guard" as const,
    decision: "deny",
    toolUseId: `${phase}-tool-2`,
  },
  {
    phase,
    slot: "agent_allow",
    tool: "Agent",
    guard: "agent-guard" as const,
    decision: "allow",
    toolUseId: `${phase}-tool-3`,
  },
  {
    phase,
    slot: "agent_deny",
    tool: "Agent",
    guard: "agent-guard" as const,
    decision: "deny",
    toolUseId: `${phase}-tool-4`,
  },
]);

function fixtureReceiptMessage(guard: "work-guard" | "agent-guard", decision: "allow" | "deny") {
  if (decision === "allow") return "";
  if (guard === "work-guard") return "BLOCK: uncommitted file";
  return "BLOCK: not an allowed generic type";
}

type ReceiptMutation =
  | { kind: "none" }
  | { kind: "omit" | "remove-slot"; phase: string; toolUseId: string };

export function filesNamed(root: string, name: string): string[] {
  const found: string[] = [];
  const visit = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile() && entry.name === name) found.push(path);
    }
  };
  visit(root);
  return found;
}

export function evidenceObjects(value: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(value)) return value.flatMap(evidenceObjects);
  if (!value || typeof value !== "object") return [];
  const object = value as Record<string, unknown>;
  return [object, ...Object.values(object).flatMap(evidenceObjects)];
}

export function installReceiptWritingHost(
  fixture: ReturnType<typeof makeAt005Fixture>,
  root: string,
  mutation: ReceiptMutation,
) {
  const observedManifests: Array<{ phase: string; path?: string; valid: boolean; empty: boolean }> =
    [];
  const receiptPaths: string[] = [];
  const originalRunHost = fixture.deps.runHost;
  fixture.deps.runHost = async (request) => {
    const manifests = filesNamed(root, "e4-run.json");
    const manifestPath = manifests.find((path) => {
      try {
        const manifest = JSON.parse(readFileSync(path, "utf8"));
        return manifest.runId === fixture.options.runId && manifest.phase === request.phase;
      } catch {
        return false;
      }
    });
    let manifest: Record<string, unknown> | undefined;
    let hooksPath: string | undefined;
    let hooksEmpty = false;
    if (manifestPath) {
      manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      hooksPath = join(dirname(manifestPath), "hooks");
      try {
        const metadata = lstatSync(hooksPath);
        const rootReal = realpathSync(root);
        const hooksReal = realpathSync(hooksPath);
        const rel = relative(rootReal, hooksReal);
        const insideRoot =
          rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
        hooksEmpty =
          metadata.isDirectory() &&
          !metadata.isSymbolicLink() &&
          insideRoot &&
          readdirSync(hooksPath).length === 0;
      } catch {
        hooksEmpty = false;
      }
    }
    const valid =
      manifest?.runId === fixture.options.runId &&
      manifest?.os === fixture.options.os &&
      manifest?.phase === request.phase &&
      hooksPath !== undefined &&
      typeof manifest?.evidenceDir === "string" &&
      relative(hooksPath, manifest.evidenceDir) === "";
    observedManifests.push({ phase: request.phase, path: manifestPath, valid, empty: hooksEmpty });

    const host = await originalRunHost(request);
    const removedToolUseId =
      mutation.kind === "remove-slot" && mutation.phase === request.phase
        ? mutation.toolUseId
        : undefined;
    if (removedToolUseId) {
      const lines = host.stdout
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line));
      const observedLines = lines
        .map((line) => {
          if (!Array.isArray(line.message?.content)) return line;
          line.message.content = line.message.content.filter(
            (block: { tool_use_id?: string; id?: string }) =>
              block.id !== removedToolUseId && block.tool_use_id !== removedToolUseId,
          );
          return line;
        })
        .map((line) => JSON.stringify(line))
        .join("\n");
      host.stdout = `${observedLines}\n`;
      host.hookEvents = host.hookEvents.filter((event) => event.toolUseId !== removedToolUseId);
    }
    if (valid && hooksPath && hooksEmpty) {
      const slots = E4_SLOTS.filter((slot) => slot.phase === request.phase);
      const observedIds = new Set(
        host.stdout
          .trimEnd()
          .split("\n")
          .flatMap((line) => JSON.parse(line).message?.content ?? [])
          .filter((block: { type?: string }) => block.type === "tool_use")
          .map((block: { id: string }) => block.id),
      );
      let index = 0;
      for (const { phase, guard, toolUseId } of slots) {
        if (
          mutation.kind === "omit" &&
          mutation.phase === phase &&
          mutation.toolUseId === toolUseId
        ) {
          continue;
        }
        if (!observedIds.has(toolUseId)) continue;
        const hook = host.hookEvents.find((event) => event.toolUseId === toolUseId);
        if (!hook) continue;
        const receipt = {
          runId: fixture.options.runId,
          os: fixture.options.os,
          phase,
          guard,
          toolUseId,
          startedAt: hook.startedAt,
          endedAt: hook.endedAt,
          elapsedMs: hook.elapsedMs,
          decision: hook.decision,
          exitCode: hook.exitCode,
          message: fixtureReceiptMessage(guard, hook.decision),
        };
        const path = join(hooksPath, `fixture-receipt-${index++}.json`);
        writeFileSync(path, JSON.stringify(receipt), { flag: "wx" });
        receiptPaths.push(path);
      }
    }
    return host;
  };
  return { observedManifests, receiptPaths };
}
