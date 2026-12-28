import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { gitTextTrimmed as git } from "./support/git.ts";
import { heavyAfterAll, heavyBeforeAll } from "./support/hook-bounds.ts";
import {
  createCleanPack,
  createReadOnlyCleanPack,
  fixtureRoots,
  materializeCleanPack,
} from "./support/pack-consumer-runtime.ts";
import { needsSharedFixturePrebuild } from "./support/shared-fixture-selection.ts";

function removePrivatePackFixtures(
  roots: readonly string[],
  sharedRoot: string | undefined,
  tempDirectory: string = tmpdir(),
): void {
  const tempRoot = realpathSync.native(tempDirectory);
  const samePath = (left: string, right: string) =>
    process.platform === "win32"
      ? left.toLocaleLowerCase("en-US") === right.toLocaleLowerCase("en-US")
      : left === right;
  const failures: unknown[] = [];
  for (const root of roots) {
    try {
      let rootStat: ReturnType<typeof lstatSync>;
      try {
        rootStat = lstatSync(root);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory())
        throw new Error(`refusing to remove non-directory or linked Pack fixture root: ${root}`);

      const canonical = realpathSync.native(root);
      const canonicalParent = realpathSync.native(dirname(root));
      const canonicalShared = sharedRoot ? realpathSync.native(sharedRoot) : undefined;
      if (canonicalShared && samePath(canonical, canonicalShared))
        throw new Error("shared Pack template is not disposable");
      const name = basename(canonical);
      const allowedName =
        name.startsWith("ut-tdd-fresh-pack-") || name.startsWith("ut-tdd-pack-parity-pack-");
      if (
        !allowedName ||
        !samePath(canonicalParent, tempRoot) ||
        !samePath(dirname(canonical), canonicalParent)
      ) {
        throw new Error(`refusing to remove non-private Pack fixture root: ${root}`);
      }

      rmSync(canonical, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      if (existsSync(canonical))
        throw new Error(`private Pack fixture remains after removal: ${root}`);
    } catch (error) {
      failures.push(error);
    }
  }

  if (failures.length > 0)
    throw new AggregateError(failures, "failed to remove all private Pack fixture roots");
}

describe("private Pack fixture cleanup path aliases", () => {
  it.skipIf(process.platform !== "win32")(
    "accepts an aliased private temp parent and protects shared and linked roots",
    () => {
      const canonicalTemp = realpathSync.native(tmpdir());
      const fixtureRoot = mkdtempSync(join(canonicalTemp, "ut-tdd-cleanup-alias-test-"));
      const tempDirectory = join(fixtureRoot, "private-temp");
      const alias = join(fixtureRoot, "temp-alias");
      const privateRoot = join(alias, "ut-tdd-fresh-pack-private");
      const sharedRoot = join(tempDirectory, "ut-tdd-fresh-pack-shared-sentinel");
      const linkedRoot = join(tempDirectory, "ut-tdd-fresh-pack-linked");
      try {
        mkdirSync(tempDirectory);
        symlinkSync(tempDirectory, alias, "junction");
        mkdirSync(privateRoot);
        mkdirSync(sharedRoot);
        writeFileSync(join(privateRoot, "private.txt"), "private\n");
        writeFileSync(join(sharedRoot, "sentinel.txt"), "keep\n");
        removePrivatePackFixtures([privateRoot], sharedRoot, tempDirectory);
        expect(existsSync(privateRoot)).toBe(false);
        expect(readFileSync(join(sharedRoot, "sentinel.txt"), "utf8")).toBe("keep\n");

        expect(() => removePrivatePackFixtures([sharedRoot], sharedRoot, tempDirectory)).toThrow(
          "failed to remove all private Pack fixture roots",
        );
        symlinkSync(sharedRoot, linkedRoot, "junction");
        expect(() => removePrivatePackFixtures([linkedRoot], sharedRoot, tempDirectory)).toThrow(
          "failed to remove all private Pack fixture roots",
        );
        expect(readFileSync(join(sharedRoot, "sentinel.txt"), "utf8")).toBe("keep\n");
      } finally {
        if (existsSync(linkedRoot)) unlinkSync(linkedRoot);
        if (existsSync(alias)) unlinkSync(alias);
        rmSync(fixtureRoot, { recursive: true, force: true });
      }
    },
  );
});

// #2583 A: 共有 clean Pack は旧 per-file 作成と等価で、private clone は互いに隔離される。
describe("shared clean Pack fixture (#2583 A)", () => {
  let fresh: string;
  let cloneA: string;
  let cloneB: string;
  let shared: string;
  let fixtureRootStart: number | undefined;

  heavyBeforeAll(["pack", 420_000], () => {
    fixtureRootStart = fixtureRoots.length;
    fresh = mkdtempSync(join(tmpdir(), "ut-tdd-fresh-pack-"));
    fixtureRoots.push(fresh);
    materializeCleanPack(fresh);
    shared = createReadOnlyCleanPack();
    cloneA = createCleanPack();
    cloneB = createCleanPack();
  });

  heavyAfterAll(["teardown", 180_000], () => {
    if (fixtureRootStart === undefined) return;
    removePrivatePackFixtures(fixtureRoots.splice(fixtureRootStart), shared);
  });

  it("CANDIDATE-SHARED-CLEAN-PACK-001: shared and private packs have the same file set and HEAD tree as a freshly materialized pack", () => {
    const files = (root: string) => git(root, ["ls-files"]).split("\n").sort();
    const tree = (root: string) => git(root, ["rev-parse", "HEAD^{tree}"]);
    expect(files(fresh).length).toBeGreaterThan(100);
    for (const root of [shared, cloneA, cloneB]) {
      expect(files(root)).toEqual(files(fresh));
      expect(tree(root)).toBe(tree(fresh));
      expect(git(root, ["status", "--porcelain"])).toBe("");
      expect(git(root, ["remote", "get-url", "origin"])).toBe(
        "git@github.com:unison-ai-product/UT-TDD_AGENT-HARNESS-Pack.git",
      );
    }
    expect(existsSync(join(shared, "node_modules"))).toBe(true);
    expect(existsSync(join(cloneA, "node_modules"))).toBe(true);
  });

  it("CANDIDATE-SHARED-CLEAN-PACK-002: a mutating test cannot affect the shared template or another clone", () => {
    const before = git(shared, ["rev-parse", "HEAD"]);
    const readmeBefore = readFileSync(join(cloneB, "package.json"), "utf8");
    writeFileSync(join(cloneA, "package.json"), '{"mutated":true}\n');
    writeFileSync(join(cloneA, "intruder.txt"), "x\n");
    git(cloneA, ["add", "."]);
    git(cloneA, ["commit", "-qm", "test: mutate private pack"]);
    expect(git(cloneA, ["rev-parse", "HEAD"])).not.toBe(before);
    expect(git(shared, ["rev-parse", "HEAD"])).toBe(before);
    expect(git(cloneB, ["rev-parse", "HEAD"])).toBe(before);
    expect(readFileSync(join(cloneB, "package.json"), "utf8")).toBe(readmeBefore);
    expect(existsSync(join(cloneB, "intruder.txt"))).toBe(false);
    expect(existsSync(join(shared, "intruder.txt"))).toBe(false);
    expect(git(shared, ["status", "--porcelain"])).toBe("");
  });

  it("CANDIDATE-SHARED-CLEAN-PACK-003: createReadOnlyCleanPack returns the same template on every call", () => {
    expect(createReadOnlyCleanPack()).toBe(shared);
    expect(cloneA).not.toBe(cloneB);
    expect(cloneA).not.toBe(shared);
  });
});

// #2583 A (lazy 化): 先行 build は Pack consumer test を含む run だけが払う。
describe("shared fixture prebuild selection (#2583 A)", () => {
  it("CANDIDATE-SHARED-CLEAN-PACK-004: prebuild is requested only when a selected file uses the Pack fixture", () => {
    expect(needsSharedFixturePrebuild(["dev/tests/consumer-worktree-setup-red.test.ts"])).toBe(
      true,
    );
    expect(needsSharedFixturePrebuild(["dev/tests/shared-clean-pack.test.ts"])).toBe(true);
    expect(needsSharedFixturePrebuild(["dev/tests/ac-pr-merge-entry-evidence.test.ts"])).toBe(
      false,
    );
    expect(needsSharedFixturePrebuild(["dev/tests/does-not-exist.test.ts"])).toBe(false);
    expect(needsSharedFixturePrebuild([])).toBe(false);
  });
});
