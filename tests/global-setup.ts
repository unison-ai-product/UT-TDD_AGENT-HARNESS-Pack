import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestProject } from "vitest/node";
import { canonicalPath } from "../scripts/run-vitest-snapshot.ts";
import {
  assertGitWorkspaceUnchanged,
  captureGitWorkspaceFingerprint,
} from "./support/git-workspace-fingerprint.ts";
import { prebuildSharedFixtures } from "./support/pack-consumer-runtime.ts";
import { SHARED_FIXTURE_ROOT_ENV } from "./support/shared-clean-pack.ts";
import { shouldPrebuildSharedFixtures } from "./support/shared-fixture-selection.ts";

export default async function setup(project?: TestProject): Promise<() => void> {
  const repoRoot = process.cwd();
  if (
    !process.env.UT_TDD_TEST_EXECUTION_ROOT ||
    canonicalPath(process.env.UT_TDD_TEST_EXECUTION_ROOT) !== canonicalPath(repoRoot)
  ) {
    throw new Error("Vitest must run through the detached HEAD snapshot runner");
  }
  const fenceRoot = process.env.UT_TDD_TEST_FENCE_ROOT;
  const headRoot = process.env.UT_TDD_HEAD_SNAPSHOT_ROOT;
  if (!fenceRoot) throw new Error("Vitest test workspace fence root is required");
  if (!headRoot) throw new Error("Vitest detached HEAD read root is required");
  const before = captureGitWorkspaceFingerprint(fenceRoot, { volatileRuntimeIndex: true });
  const headBefore = captureGitWorkspaceFingerprint(headRoot);
  // #2583 A: clean Pack / sealed generation を shard で 1 回だけ作るための共有 root。
  // 中身は最初に必要とした worker が作る (lazy)。worker は spawn 時にこの env を継承する。
  const sharedFixtureRoot = mkdtempSync(join(tmpdir(), "ut-tdd-shared-fixture-"));
  process.env[SHARED_FIXTURE_ROOT_ENV] = sharedFixtureRoot;
  // 選択された test file に Pack consumer test がある run だけ先行 build する。選択を取れない場合は
  // build せず、consumer file の hook が ensureSharedFixture で lazy に作る (lock と .ready で 1 回)。
  if (shouldPrebuildSharedFixtures(project)) {
    // Vitest calls TestRun.start(specs) before global setup; that stores this run's selected
    // module IDs in pathsSet. getFilepaths() is still empty here because files are collected
    // by workers after global setup. Global setup itself runs once per project, so watch reruns
    // do not mix a later selection into this initial decision.
    await prebuildSharedFixtures();
  }
  return () => {
    rmSync(sharedFixtureRoot, { recursive: true, force: true, maxRetries: 5 });
    assertGitWorkspaceUnchanged(
      before,
      captureGitWorkspaceFingerprint(fenceRoot, { volatileRuntimeIndex: true }),
    );
    assertGitWorkspaceUnchanged(headBefore, captureGitWorkspaceFingerprint(headRoot));
  };
}
