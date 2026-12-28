import { existsSync, readdirSync, readFileSync } from "node:fs";
import type { TestContext } from "vitest";

export function registeredPackTests(ctx: TestContext, id: string) {
  return (ctx.task.suite?.tasks ?? [])
    .filter((task) => task.type === "test")
    .filter((task) => task.name.startsWith(`${id}:`));
}

export function walkPackBytes(root: string): Map<string, string> {
  const out = new Map<string, string>();
  if (!existsSync(root)) return out;
  const visit = (directory: string, prefix: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === ".git") continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const abs = `${directory}/${entry.name}`;
      if (entry.isDirectory()) visit(abs, rel);
      else out.set(rel, readFileSync(abs).toString("latin1"));
    }
  };
  visit(root, "");
  return out;
}
