import { execSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { describe } from "vitest";
import { treeMap } from "../src/restructure/independent-check-inputs.ts";
import { scanHead } from "../src/restructure/independent-head-scan.ts";
import { FAIL_CLOSED_URLS, scanOldPaths } from "../src/restructure/independent-raw-scan.ts";
import { greenOracle } from "./support/red-pair.ts";
import { rehashContractClass, sha256 } from "./support/restructure-check-report-fixture.ts";
import {
  addSidecar,
  assertAdmitted,
  assertRejected,
  type CheckResult,
  check6,
  check6Batch,
  checkReason,
  cloneReport,
  contractRows,
  fixtureFiles,
  makeHead,
  makeReport,
  makeScenario,
  noOpFiles,
  noOpSources,
  rootedTestPath,
  withScenario,
} from "./support/restructure-independent-check-red-helpers.ts";
import { GitRepo, type Move, scenario } from "./support/restructure-tree-hash-fixture.ts";

function canonicalRealpath(path: string): string {
  const realpath = process.platform === "win32" ? realpathSync.native : realpathSync;
  return realpath(path).replaceAll("\\", "/").replace(/\/$/, "");
}

function canonicalRootViaGit(repo: GitRepo): string {
  return canonicalRealpath(repo.git(["rev-parse", "--show-toplevel"]));
}

function rootAliasEvidence(repo: GitRepo, gitTop: string) {
  const legacyRoot = realpathSync(repo.dir).replaceAll("\\", "/").replace(/\/$/, "");
  const legacyTop = realpathSync(gitTop).replaceAll("\\", "/").replace(/\/$/, "");
  const rootStats = statSync(repo.dir);
  const topStats = statSync(gitTop);
  return {
    inputUsesShortName: /~\d/i.test(repo.dir),
    gitTopUsesShortName: /~\d/i.test(gitTop),
    legacyRealpathsMatch: legacyRoot === legacyTop,
    nativeRealpathsMatch: canonicalRealpath(repo.dir) === canonicalRealpath(gitTop),
    rootHasBackslash: repo.dir.includes("\\"),
    gitTopHasForwardSlash: gitTop.includes("/"),
    fileIdentityNonzero: Boolean(rootStats.dev && rootStats.ino && topStats.dev && topStats.ino),
    fileIdentityMatches: rootStats.dev === topStats.dev && rootStats.ino === topStats.ino,
  };
}

function removeShortPathParent(parent: string): void {
  const resolved = realpathSync.native(parent);
  const tempRoot = realpathSync.native(tmpdir());
  const relativePath = relative(tempRoot, resolved);
  if (
    !relativePath.startsWith("rtreehash-short-parent-") ||
    relativePath.includes("/") ||
    relativePath.includes("\\")
  ) {
    throw new Error("refusing to remove a path outside the unique short-path fixture parent");
  }
  rmSync(resolved, { recursive: true, force: true });
}

function initRootFixture() {
  if (process.platform !== "win32") {
    const repo = GitRepo.init();
    return { repo, shortPathParentUsed: false, cleanup: () => repo.cleanup() };
  }

  const longParent = mkdtempSync(join(tmpdir(), "rtreehash-short-parent-"));
  try {
    const shortParent = execSync('for %I in ("%UT_TDD_ROOT_PARENT%") do @echo %~sI', {
      shell: "cmd.exe",
      env: { ...process.env, UT_TDD_ROOT_PARENT: longParent },
      encoding: "utf8",
      windowsHide: true,
    }).trim();
    const normalize = (path: string) => path.replaceAll("\\", "/").replace(/\/$/, "");
    const shortStats = statSync(shortParent);
    const longStats = statSync(longParent);
    const shortPathParentUsed =
      normalize(shortParent) !== normalize(longParent) &&
      canonicalRealpath(shortParent) === canonicalRealpath(longParent) &&
      Boolean(shortStats.dev && shortStats.ino && longStats.dev && longStats.ino) &&
      shortStats.dev === longStats.dev &&
      shortStats.ino === longStats.ino;
    const repo = GitRepo.init([], shortPathParentUsed ? shortParent : longParent);
    return {
      repo,
      shortPathParentUsed,
      cleanup: () => {
        try {
          repo.cleanup();
        } finally {
          removeShortPathParent(longParent);
        }
      },
    };
  } catch (error) {
    removeShortPathParent(longParent);
    throw error;
  }
}

describe("Issue #2238 independent Check 6 public contract", () => {
  greenOracle(
    "CANDIDATE-U-RCODEMOD-071: count full relative paths and bind absolute paths to the trusted root",
    (t) => {
      const rootFixture = initRootFixture();
      try {
        const repo = rootFixture.repo;
        const gitTop = repo.git(["rev-parse", "--show-toplevel"]);
        const canonicalRoot = canonicalRootViaGit(repo);
        if (rootFixture.shortPathParentUsed)
          t.expect(rootAliasEvidence(repo, gitTop)).toMatchObject({
            inputUsesShortName: true,
            nativeRealpathsMatch: true,
            fileIdentityNonzero: true,
            fileIdentityMatches: true,
          });
        const rooted = `${canonicalRoot}/${rootedTestPath}`;
        const files = fixtureFiles({
          ...noOpFiles,
          "docs/rooted-paths.md": { content: `${rooted}\n` },
        });
        const fixture = scenario({
          repo,
          files,
          moves: [{ from: "tests", to: "dev/tests", kind: "dir" }],
          rewrites: {},
        });
        addSidecar(fixture);
        const head = makeHead(fixture);
        fixture.repo.git(["checkout", "--detach", head]);
        if (fixture.repo.git(["rev-parse", "HEAD"]) !== head)
          throw new Error("checkout is not exact H");
        const sources = [
          ...noOpSources(fixture, rootedTestPath, rootedTestPath),
          ...noOpSources(fixture, "docs/paths.md", rootedTestPath),
          {
            file: "docs/rooted-paths.md",
            offset: Buffer.byteLength(canonicalRoot) + 1,
            text: rootedTestPath,
          },
        ];
        const report = makeReport(fixture, head, sources);
        // HEAD を動かす前の 3 件 (正しい root / clone root / root 無し) は 1 回の子 process。
        const cloneRepo = GitRepo.init();
        try {
          const cloneFixture = scenario({
            repo: cloneRepo,
            files,
            moves: [{ from: "tests", to: "dev/tests", kind: "dir" }],
            rewrites: {},
          });
          addSidecar(cloneFixture);
          const cloneHead = makeHead(cloneFixture);
          if (cloneFixture.base !== fixture.base || cloneHead !== head) {
            throw new Error(
              "same-content clone fixture must reproduce the exact commit/tree objects",
            );
          }
          cloneRepo.git(["checkout", "--detach", cloneHead]);
          const cloneRoot = canonicalRootViaGit(cloneRepo);
          t.expect(cloneRoot === canonicalRoot).toBe(false);
          const rootStats = statSync(repo.dir);
          const cloneStats = statSync(cloneRepo.dir);
          if (rootStats.dev && rootStats.ino && cloneStats.dev && cloneStats.ino) {
            t.expect(rootStats.dev === cloneStats.dev && rootStats.ino === cloneStats.ino).toBe(
              false,
            );
          }
          const [result, cloneResult, noRoot] = check6Batch(t, fixture, [
            { head, reportData: report, options: { trustedRepoRoot: { path: repo.dir } } },
            { head, reportData: report, options: { trustedRepoRoot: { path: cloneRepo.dir } } },
            { head, reportData: report },
          ]) as [CheckResult, CheckResult, CheckResult];
          assertAdmitted(t, result);
          const evidence = result.checks?.["6"]?.evidence;
          const rootDigest = sha256(canonicalRoot);
          t.expect(evidence).toMatchObject({
            head_commit: head,
            head_tree: repo.git(["rev-parse", `${head}^{tree}`]),
            trusted_root_sha256: rootDigest,
          });
          t.expect(JSON.stringify(evidence)).not.toContain(canonicalRoot);
          t.expect(isAbsolute(repo.dir)).toBe(true);
          t.expect(cloneResult.checks?.["8"]?.status).toBe("pass");
          t.expect(cloneResult.checks?.["6"]?.status).toBe("fail");
          checkReason(t, cloneResult, "6", "absolute_path_unresolved");
          t.expect(
            (cloneResult.checks?.["6"]?.evidence as Record<string, unknown>)?.trusted_root_sha256,
          ).not.toBe(rootDigest);
          t.expect(noRoot.checks?.["8"]?.status).toBe("pass");
          t.expect(noRoot.checks?.["6"]?.status).toBe("fail");
          checkReason(t, noRoot, "6", "absolute_path_unresolved");
        } finally {
          cloneRepo.cleanup();
        }

        const alternateHead = repo.commit(
          repo.git(["rev-parse", `${head}^{tree}`]),
          [fixture.base],
          "different commit same tree",
        );
        repo.git(["checkout", "--detach", alternateHead]);
        const wrongRootHead = check6(t, fixture, head, report, {
          trustedRepoRoot: { path: repo.dir },
        });
        t.expect(wrongRootHead.checks?.["6"]?.status).toBe("fail");
        checkReason(t, wrongRootHead, "6", "trusted_root_identity_mismatch");
      } finally {
        rootFixture.cleanup();
      }
    },
  );

  greenOracle(
    "CANDIDATE-U-RCODEMOD-086: a candidate under a confusable root prefix fails closed",
    (t) => {
      const rootFixture = initRootFixture();
      try {
        const repo = rootFixture.repo;
        const gitTop = repo.git(["rev-parse", "--show-toplevel"]);
        const canonicalRoot = canonicalRootViaGit(repo);
        if (rootFixture.shortPathParentUsed)
          t.expect(rootAliasEvidence(repo, gitTop)).toMatchObject({
            inputUsesShortName: true,
            nativeRealpathsMatch: true,
            fileIdentityNonzero: true,
            fileIdentityMatches: true,
          });
        const confusableRootCandidate = `${canonicalRoot}2/${rootedTestPath}`;
        t.expect(
          scanOldPaths(
            Buffer.from(`${canonicalRoot}/unrelated/a.test.ts`),
            [{ from: rootedTestPath, to: `dev/${rootedTestPath}`, kind: "file" }],
            FAIL_CLOSED_URLS,
          ),
        ).toEqual([]);
        const fixture = scenario({
          repo,
          files: fixtureFiles({
            ...noOpFiles,
            "docs/rooted-paths.md": { content: `${confusableRootCandidate}\n` },
          }),
          moves: [{ from: "tests", to: "dev/tests", kind: "dir" }],
          rewrites: {},
        });
        addSidecar(fixture);
        const head = makeHead(fixture);
        repo.git(["checkout", "--detach", head]);
        if (repo.git(["rev-parse", "HEAD"]) !== head) throw new Error("checkout is not exact H");
        const report = makeReport(fixture, head);
        const result = check6(t, fixture, head, report, {
          trustedRepoRoot: { path: repo.dir },
        });

        t.expect(result.checks?.["8"]?.status).toBe("pass");
        t.expect(result.checks?.["6"]?.status).toBe("fail");
        checkReason(t, result, "6", "absolute_path_unresolved");

        const wrongRootHead = repo.commit(
          repo.git(["rev-parse", `${head}^{tree}`]),
          [fixture.base],
          "different commit same tree",
        );
        repo.git(["checkout", "--detach", wrongRootHead]);
        const wrongRootResult = check6(t, fixture, head, report, {
          trustedRepoRoot: { path: repo.dir },
        });
        t.expect(wrongRootResult.checks?.["6"]?.status).toBe("fail");
        checkReason(t, wrongRootResult, "6", "trusted_root_identity_mismatch");
      } finally {
        rootFixture.cleanup();
      }

      const driveRepo = GitRepo.init();
      const driveFixture = scenario({
        repo: driveRepo,
        files: fixtureFiles({
          ...noOpFiles,
          "docs/drive-root.md": { content: `${["C:", rootedTestPath].join("/")}\n` },
        }),
        moves: [{ from: "tests", to: "dev/tests", kind: "dir" }],
        rewrites: {},
      });
      try {
        addSidecar(driveFixture);
        const head = makeHead(driveFixture);
        const baseTree = treeMap(driveRepo.dir, driveFixture.base);
        const headTree = treeMap(driveRepo.dir, head);
        if (!baseTree || !headTree) throw new Error("drive-root fixture tree is unavailable");
        const result = scanHead({
          dir: driveRepo.dir,
          admitted: {
            urls: FAIL_CLOSED_URLS,
            moves: [{ from: "tests", to: "dev/tests", kind: "dir" }],
            noOps: [],
            reportPins: [],
            mPaths: [],
            resolution: { status: "empty", path: "", sha256: "", rows: [] },
          },
          t0: baseTree,
          source: baseTree,
          head: headTree,
          rootCanonical: "C:/",
        });
        t.expect([...result.reasons]).toContain("unpermitted_old_path_occurrence");
        t.expect([...result.reasons]).not.toContain("absolute_path_unresolved");
      } finally {
        driveRepo.cleanup();
      }
    },
  );

  greenOracle(
    "CANDIDATE-U-RCODEMOD-072: allow only an exact HEAD no-op span admitted by Check 8",
    (t) => {
      const source = `tests/prefix.ts\n// keep ${rootedTestPath} as prose\n`;
      const target = `dev/tests/prefix.ts\n// keep ${rootedTestPath} as prose\n`;
      withScenario(
        (fixture) => {
          addSidecar(fixture);
          const head = makeHead(fixture);
          const sourceOffset = Buffer.byteLength(source.slice(0, source.indexOf(rootedTestPath)));
          const headOffset = Buffer.byteLength(target.slice(0, target.indexOf(rootedTestPath)));
          if (sourceOffset === headOffset)
            throw new Error("preceding replacement must shift the no-op span");
          const report = makeReport(
            fixture,
            head,
            [
              {
                file: rootedTestPath,
                offset: sourceOffset,
                text: rootedTestPath,
                headOffset,
              },
            ],
            { rewrittenFileCount: 1 },
          );
          const result = check6(t, fixture, head, report);
          assertAdmitted(t, result);
          t.expect(contractRows(report)[0]).toMatchObject({
            head_offset: headOffset,
            head_end: headOffset + Buffer.byteLength(rootedTestPath),
          });
          t.expect(JSON.stringify(result.checks?.["6"]?.evidence)).toContain("head_offset");
        },
        {
          [rootedTestPath]: { content: source },
          "docs/paths.md": { content: `destination suffix dev/${rootedTestPath} is not a hit\n` },
        },
        { [`dev/${rootedTestPath}`]: target },
      );
    },
  );

  greenOracle(
    "CANDIDATE-U-RCODEMOD-073: isolate no-op span, mapping, class, and schema failures",
    (t) => {
      // 全 case は 1 つの fixture repo を共有し、検査 6 を 1 回の子 process で実行する。
      const singleFiles = { "docs/paths.md": { content: `${rootedTestPath}\n` } };
      withScenario((fixture) => {
        addSidecar(fixture);
        const head = makeHead(fixture);
        const source = noOpSources(fixture, "docs/paths.md", rootedTestPath);
        const good = makeReport(fixture, head, source);

        const shifted = cloneReport(good);
        const shiftedEntry = contractRows(shifted)[0] as Record<string, unknown>;
        shiftedEntry.head_offset = Number(shiftedEntry.head_offset) + 1;
        shiftedEntry.head_end = Number(shiftedEntry.head_end) + 1;
        rehashContractClass(shifted, "prose_bare");

        const alternateFiles = {
          ...fixture.expectedFiles,
          "docs/other.md": { content: `${rootedTestPath}\n` },
          "docs/paths.md": { content: `dev/${rootedTestPath}\n` },
        };
        const alternateHead = makeHead(fixture, alternateFiles);
        const firstSource = source[0];
        if (!firstSource) throw new Error("072 source occurrence is missing");
        const reassigned = makeReport(
          fixture,
          alternateHead,
          [{ ...firstSource, headFile: "docs/other.md", headOffset: 0 }],
          { rewrittenFileCount: 1 },
        );

        const widenedFixture = makeScenario(
          { "docs/paths.md": { content: `${rootedTestPath} \n` } },
          {},
          fixture.repo,
        );
        addSidecar(widenedFixture);
        const widenedHead = makeHead(widenedFixture);
        const widenedSource = noOpSources(widenedFixture, "docs/paths.md", `${rootedTestPath} `);
        const widenedReport = makeReport(widenedFixture, widenedHead, widenedSource);

        const duplicateFixture = makeScenario(
          { "docs/paths.md": { content: `${rootedTestPath}; ${rootedTestPath}\n` } },
          {},
          fixture.repo,
        );
        addSidecar(duplicateFixture);
        const duplicateHead = makeHead(duplicateFixture);
        const duplicateSources = noOpSources(duplicateFixture, "docs/paths.md", rootedTestPath);
        const duplicate = makeReport(duplicateFixture, duplicateHead, duplicateSources);
        const duplicateEntry = contractRows(duplicate)[1] as Record<string, unknown>;
        duplicateEntry.head_offset = contractRows(duplicate)[0]?.head_offset;
        duplicateEntry.head_end =
          Number(duplicateEntry.head_offset) + Buffer.byteLength(rootedTestPath);
        rehashContractClass(duplicate, "prose_bare");
        const omitted = makeReport(duplicateFixture, duplicateHead, duplicateSources.slice(0, 1));

        const wrongClass = cloneReport(good);
        (contractRows(wrongClass)[0] as Record<string, unknown>).class = "join_anchored";
        rehashContractClass(wrongClass, "prose_bare");

        const missingKey = cloneReport(good);
        delete missingKey.counts;

        const unknownKey = cloneReport(good);
        unknownKey.unrecognized = true;

        const [
          shiftedResult,
          reassignedResult,
          widenedResult,
          duplicateResult,
          omittedResult,
          wrongClassResult,
          missingResult,
          unknownResult,
        ] = check6Batch(t, fixture, [
          { head, reportData: shifted },
          { head: alternateHead, reportData: reassigned },
          { fixture: widenedFixture, head: widenedHead, reportData: widenedReport },
          { fixture: duplicateFixture, head: duplicateHead, reportData: duplicate },
          { fixture: duplicateFixture, head: duplicateHead, reportData: omitted },
          { head, reportData: wrongClass },
          { head, reportData: missingKey },
          { head, reportData: unknownKey },
        ]) as [
          CheckResult,
          CheckResult,
          CheckResult,
          CheckResult,
          CheckResult,
          CheckResult,
          CheckResult,
          CheckResult,
        ];

        assertRejected(t, shiftedResult, "no_op_head_span_bytes_mismatch");
        assertRejected(t, reassignedResult, "no_op_head_file_mismatch");

        t.expect(widenedResult.checks?.["8"]?.status).toBe("pass");
        t.expect(widenedResult.checks?.["6"]?.status).toBe("fail");
        checkReason(t, widenedResult, "6", "no_op_span_not_raw_path_occurrence");

        assertRejected(t, duplicateResult, "no_op_head_mapping_not_one_to_one");
        t.expect(omittedResult.checks?.["8"]?.status).toBe("pass");
        t.expect(omittedResult.checks?.["6"]?.status).toBe("fail");
        checkReason(t, omittedResult, "6", "unpermitted_old_path_occurrence");

        assertRejected(t, wrongClassResult, "no_op_class_invalid");

        assertRejected(t, missingResult, "report_unreadable");
        t.expect(missingResult.checks?.["8"]?.reasons).not.toContain(
          "report_input_identity_mismatch",
        );
        assertRejected(t, unknownResult, "report_unreadable");
        t.expect(unknownResult.checks?.["8"]?.reasons).not.toContain(
          "report_input_identity_mismatch",
        );
      }, singleFiles);
    },
  );

  greenOracle(
    "CANDIDATE-U-RCODEMOD-074: a fixed ref does not cover a bare old path on the same line",
    (t) => {
      const path = "docs/templates/prompts/a.md";
      const text = `https://github.com/unison-ai-product/ut-tdd_agent-harness/blob/${"a".repeat(40)}/${path} and ${path}\n`;
      const input = fixtureFiles({
        [path]: { content: "prompt\n" },
        "docs/readme.md": { content: text },
        "docs/x.md": { content: "xdocs/templates/prompts/a.md\n" },
        "docs/y.md": { content: "docs/templates/promptsx/a.md\n" },
      });
      const moves: Move[] = [
        { from: "docs/templates/prompts", to: "dev/docs/templates/prompts", kind: "dir" },
      ];
      const fixture = scenario({
        files: input,
        moves,
        rewrites: { "docs/readme.md": text.replace(` and ${path}`, ` and dev/${path}`) },
      });
      try {
        addSidecar(fixture);
        const head = makeHead(fixture);
        const report = makeReport(fixture, head, [], { rewrittenFileCount: 1 });
        assertAdmitted(t, check6(t, fixture, head, report));
        const residualFiles = { ...fixture.expectedFiles, "docs/readme.md": { content: text } };
        const residualHead = makeHead(fixture, residualFiles);
        const residualReport = makeReport(fixture, residualHead);
        const residual = check6(t, fixture, residualHead, residualReport);
        t.expect(residual.checks?.["8"]?.status).toBe("pass");
        t.expect(residual.checks?.["6"]?.status).toBe("fail");
        checkReason(t, residual, "6", "unpermitted_old_path_occurrence");
      } finally {
        fixture.repo.cleanup();
      }
    },
  );
});
