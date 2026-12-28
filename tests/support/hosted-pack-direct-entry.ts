import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { headSnapshotRoot } from "./workspace-roots.ts";

export const ENTRY = "dev/scripts/hosted-pack-build.mjs";
type Roots = { executionRoot: string; referenceRoot: string };
export type DirectEntry =
  | { kind: "missing" }
  | { kind: "present"; entry: string; dispose: () => void };

function git(root: string, args: string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true }).trim();
}

function committedRevision(root: string): string {
  return git(root, ["rev-parse", "--verify", "HEAD^{commit}"]);
}

function verifyExecution(roots: Roots): string {
  if (realpathSync(roots.executionRoot) === realpathSync(roots.referenceRoot))
    throw new Error("direct_entry_roots_must_be_independent");
  const revision = committedRevision(roots.referenceRoot);
  if (committedRevision(roots.executionRoot) !== revision)
    throw new Error("direct_entry_revision_mismatch");
  return revision;
}

/** Execute only an independently exported commit; authored imports cannot resolve to the execution checkout. */
export function resolveHostedPackDirectEntry(roots?: Roots): DirectEntry {
  const executionRoot = roots?.executionRoot ?? process.env.UT_TDD_TEST_EXECUTION_ROOT;
  if (!executionRoot) throw new Error("direct_entry_execution_snapshot_required");
  const referenceRoot = roots ? roots.referenceRoot : realpathSync(headSnapshotRoot());
  const revision = verifyExecution({ executionRoot, referenceRoot });
  if (!git(referenceRoot, ["ls-tree", "--name-only", revision, "--", ENTRY]))
    return { kind: "missing" };
  const dependencies = join(executionRoot, "node_modules");
  const root = mkdtempSync(join(tmpdir(), "ut-hosted-pack-entry-"));
  try {
    const archive = execFileSync("git", ["archive", "--format=tar", revision], {
      cwd: referenceRoot,
      maxBuffer: 256 * 1024 * 1024,
      windowsHide: true,
    });
    execFileSync("tar", ["-xf", "-", "-C", root], { input: archive, windowsHide: true });
    // Installed packages are runtime inputs; authored source always comes from the commit archive.
    if (existsSync(dependencies))
      cpSync(dependencies, join(root, "node_modules"), { recursive: true, dereference: true });
    return {
      kind: "present",
      entry: join(root, ENTRY),
      dispose: () => rmSync(root, { recursive: true, force: true }),
    };
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}
