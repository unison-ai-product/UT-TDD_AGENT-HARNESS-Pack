import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, toNamespacedPath } from "node:path";
import { removeTestTree } from "./temp-tree.ts";

export function createWakeGenerationFixture(): string {
  return mkdtempSync(join(tmpdir(), "ut-tdd-claude-generation-upgrade-"));
}

export function removeWakeGenerationFixture(root: string): void {
  const canonicalRoot = realpathSync(root);
  rmSync(toNamespacedPath(`${canonicalRoot}.activation.db`), { force: true });
  removeTestTree(root);
}
