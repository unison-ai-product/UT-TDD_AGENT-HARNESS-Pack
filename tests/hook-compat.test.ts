import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkGitHooksPath } from "../src/doctor/runtime-surface.ts";
import { ensureTrackedHooksPath, readCoreHooksPath } from "../src/git/hooks-path.ts";
import { logicalRootDirs, singleLogicalRoot } from "../src/git/logical-root-placement.ts";
import { loadRuntimePortabilityDocs } from "../src/lint/load-runtime-portability-docs.ts";
import { reportPlacementDrift } from "../src/placement/placement-drift.ts";
import {
  buildCleanDistributionPlan,
  cleanDistributionSourceResolver,
} from "../src/setup/distribution.ts";
import {
  materializeReleaseArtifacts,
  type ReleaseSourceEntry,
} from "../src/setup/release-materializer.ts";

/*
 * 移動の前に設定した core.hooksPath のまま hook が動くための、旧 path の入口 2 本 (Issue #2868)。
 * oracle: dev/docs/test-design/harness/L7-unit/L7-logical-path-roots-test-design.md の CANDIDATE-U-LOGPATH-052〜054。
 * path は論理名の root から組み立てる (移動の書き換えに掛けない)。
 */
const OLD = "scripts";
const NEW = ["dev", OLD].join("/");
const NAMES = ["commit-msg", "pre-push"];
const compat = NAMES.map((name) => `${OLD}/git-hooks/${name}`);
const moved = NAMES.map((name) => `${NEW}/git-hooks/${name}`);
const other = `${OLD}/git-hooks/other`;

function withHarness(files: readonly string[], run: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "ut-tdd-hook-compat-"));
  try {
    spawnSync("git", ["init", "-q"], { cwd: root });
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ utTdd: { artifactProfile: "source" } }),
    );
    for (const file of [...files, "dev/tests/a.test.ts"]) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), "#!/usr/bin/env bash\n");
    }
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("CANDIDATE-U-LOGPATH-052 互換の入口の組だけを旧 root に数えない", () => {
  const legacyMessage = (root: string) =>
    checkGitHooksPath(root, () => `${OLD}/git-hooks`).messages[0];

  it("組がそろえば移動先の root に決まり、移動先の hook が走査に残り、doctor は旧設定のまま使えると示す", () => {
    withHarness([...compat, ...moved], (root) => {
      expect(logicalRootDirs(root, OLD)).toEqual([NEW]);
      expect(singleLogicalRoot(root, OLD)).toBe(NEW);
      const paths = loadRuntimePortabilityDocs(root).map((doc) => doc.path);
      expect(paths).toEqual(expect.arrayContaining(moved));
      expect(paths.filter((path) => path.startsWith(`${OLD}/`))).toEqual([]);
      const message = legacyMessage(root);
      expect(message).toContain("動きます");
      expect(message).not.toContain("動きません");
      // 設定は worktree 間で共有される。変えると、移動前の配置の worktree の hook が止まる。
      expect(message).not.toContain("git config");
    });
  });

  it.each([
    ["未設定", null, "set", `${OLD}/git-hooks`],
    ["旧既定値", `${OLD}/git-hooks`, "already", `${OLD}/git-hooks`],
    ["新既定値", `${NEW}/git-hooks`, "already", `${NEW}/git-hooks`],
    ["別の値", "custom/hooks", "skipped", "custom/hooks"],
  ])("組があるときの setup: %s", (_name, before, status, after) => {
    withHarness([...compat, ...moved], (root) => {
      spawnSync("git", ["add", "."], { cwd: root });
      if (before !== null)
        spawnSync("git", ["config", "--local", "core.hooksPath", before], { cwd: root });
      const local = () => readCoreHooksPath(root);
      expect(ensureTrackedHooksPath(root).status).toBe(status);
      expect(local()).toBe(after);
      expect(ensureTrackedHooksPath(root).status).toBe(status === "set" ? "already" : status);
    });
  });

  it.each([...compat, ...moved])("%s が未追跡なら setup は設定しない", (untracked) => {
    withHarness([...compat, ...moved], (root) => {
      const tracked = [...compat, ...moved].filter((path) => path !== untracked);
      spawnSync("git", ["add", ...tracked], { cwd: root });
      expect(ensureTrackedHooksPath(root).status).toBe("skipped");
      expect(readCoreHooksPath(root)).toBeNull();
    });
  });

  it.each([...compat, ...moved])("%s の配下だけが追跡されていても setup は設定しない", (path) => {
    withHarness([...compat, ...moved], (root) => {
      rmSync(join(root, path));
      mkdirSync(join(root, path));
      writeFileSync(join(root, path, "nested.txt"), "nested\n");
      spawnSync("git", ["add", ...compat, ...moved], { cwd: root });
      rmSync(join(root, path), { recursive: true });
      writeFileSync(join(root, path), "#!/usr/bin/env bash\n");
      expect(ensureTrackedHooksPath(root).status).toBe("skipped");
      expect(readCoreHooksPath(root)).toBeNull();
    });
  });

  it.each([
    ["(b) 旧側に 3 本目がある", [...compat, other], moved, true],
    ["(b) 旧側の 3 本目が ASCII でない名前", [...compat, `${OLD}/git-hooks/追加.sh`], moved, true],
    ["(c) 旧側が 1 本だけ", compat.slice(0, 1), moved, true],
    ["(d) 転送先が 1 本欠ける", compat, moved.slice(0, 1), true],
    ["(d) 転送先の hook が無い", compat, [`${NEW}/other`], false],
  ])("%s なら旧 root に数える", (_name, legacy, targets, duplicated) => {
    withHarness([...legacy, ...targets], (root) => {
      expect(logicalRootDirs(root, OLD)).toEqual([OLD, NEW]);
      expect(() => singleLogicalRoot(root, OLD)).toThrow(/logical_root_ambiguous/);
      if (duplicated)
        expect(() => loadRuntimePortabilityDocs(root)).toThrow(/logical_root_duplicate/);
      else
        expect(loadRuntimePortabilityDocs(root).map((doc) => doc.path)).toEqual(
          expect.arrayContaining(compat),
        );
      // 配置が 1 つに決まらないので、doctor は動くとは案内しない。
      expect(() => legacyMessage(root)).toThrow(/logical_root_ambiguous/);
    });
  });
});

describe("CANDIDATE-U-LOGPATH-053 置き場の検査は入口の 2 path の完全一致だけを許す", () => {
  it("2 path は misplaced に出ず、ほかの path は出る", () => {
    const report = reportPlacementDrift({
      trackedFiles: [...compat, other, `${compat[0]}.bak`],
      registry: { classify: () => ({ status: "unplaced", suggestedPaths: [] }) },
    });
    expect(report.findings.map((finding) => finding.path)).toEqual([`${compat[0]}.bak`, other]);
  });
});

describe("CANDIDATE-U-LOGPATH-054 入口の 2 本は配布しない", () => {
  const required = buildCleanDistributionPlan({ paths: [] }).missingRequired;
  const entries = (paths: readonly string[]): ReleaseSourceEntry[] =>
    [...new Set([...required, ...paths])].map((path) => ({
      path,
      mode: "100644" as const,
      content: Buffer.from(
        path === "package.json" ? '{"name":"fixture","scripts":{"test":"vitest run"}}' : path,
      ),
    }));
  const materialize = (paths: readonly string[]) =>
    materializeReleaseArtifacts({ materializerVersion: "1", entries: entries(paths) });

  it("移動先の実体だけを、配布名で配る", () => {
    const result = materialize([...compat, ...moved]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    for (const [index, name] of compat.entries()) {
      const entry = result.entries.find((candidate) => candidate.path === name);
      expect(Buffer.from(entry?.content ?? []).toString()).toBe(moved[index]);
      expect(cleanDistributionSourceResolver([...compat, ...moved])(name)).toBe(moved[index]);
    }
  });

  it("移動前の配置では、旧側の正規の hook を配る", () => {
    const result = materialize(compat);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    for (const name of compat) {
      const entry = result.entries.find((candidate) => candidate.path === name);
      expect(Buffer.from(entry?.content ?? []).toString()).toBe(name);
    }
  });

  it("旧側の同じ path の entry が 2 回ある入力は拒否する", () => {
    const input = entries([...compat, ...moved]);
    const duplicate = input.find((entry) => entry.path === compat[0]) as ReleaseSourceEntry;
    expect(
      materializeReleaseArtifacts({ materializerVersion: "1", entries: [...input, duplicate] }),
    ).toEqual({ ok: false, error: "invalid_distribution_plan" });
  });

  it("入口の組でない衝突は、今までどおり拒否する", () => {
    // 旧側の 2 本がそろっていても、移動先の実体が片方しか無ければ外さない。
    expect(materialize([...compat, moved[0] as string])).toEqual({
      ok: false,
      error: "invalid_distribution_plan",
    });
    expect(materialize([compat[0] as string, ...moved])).toEqual({
      ok: false,
      error: "invalid_distribution_plan",
    });
    expect(materialize([...compat, ...moved, "docs/skills/same.md", "skills/same.md"])).toEqual({
      ok: false,
      error: "invalid_distribution_plan",
    });
  });
});
