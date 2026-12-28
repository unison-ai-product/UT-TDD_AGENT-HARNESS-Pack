import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runHookReadOnlyGit } from "../git/hook-read-only-git.ts";

export function runtimeSourceRevision(): string {
  const override = process.env.UT_TDD_RUNTIME_SOURCE_REVISION?.trim();
  if (override) return override;
  const moduleRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  for (const cwd of [moduleRoot, process.cwd()]) {
    try {
      return runHookReadOnlyGit(["rev-parse", "HEAD"], {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      }).trim();
    } catch {
      // A sealed consumer supplies the revision through the runtime receipt override.
    }
  }
  throw new Error("claude_wake_runtime_revision_required");
}
