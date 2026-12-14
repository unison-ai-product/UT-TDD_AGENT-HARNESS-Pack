import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { SystemGitCommandPort } from "../../src/github/git-diff.ts";
import type {
  CheckResult,
  MoveFixture,
  RestructureCodemodPort,
  RestructureMovePin,
} from "./design-protection-restructure-fixture.ts";
import { loadGate } from "./design-protection-restructure-gate.ts";
import { gitTextRaw as git } from "./git.ts";

function fixtureEffectiveTree(
  fixture: MoveFixture,
  overlay: readonly { path: string; mode: string; oid: string }[],
) {
  const entries = new Map<
    string,
    { mode: string; type: string; oid: string; path: string; pathBytes: Buffer }
  >();
  for (const record of git(fixture.root, "ls-tree", "-r", "-z", "--full-tree", fixture.original)
    .split("\0")
    .filter(Boolean)) {
    const [metadata, path] = record.split("\t");
    const [mode, type, oid] = metadata?.split(" ") ?? [];
    if (!mode || !type || !oid || !path) throw new Error(`invalid fixture tree record: ${record}`);
    entries.set(path, { mode, type, oid, path, pathBytes: Buffer.from(path, "utf8") });
  }
  const indexPath = join(fixture.root, ".git", "effective-tree.index");
  const env = { ...process.env, GIT_INDEX_FILE: indexPath };
  try {
    execFileSync("git", ["-C", fixture.root, "read-tree", fixture.original], { env });
    const indexInfo = Buffer.concat(
      overlay.map((entry) => Buffer.from(`${entry.mode} ${entry.oid}\t${entry.path}\0`, "utf8")),
    );
    execFileSync("git", ["-C", fixture.root, "update-index", "-z", "--index-info"], {
      env,
      input: indexInfo,
    });
    const oid = execFileSync("git", ["-C", fixture.root, "write-tree"], {
      env,
      encoding: "utf8",
    }).trim();
    for (const entry of overlay)
      entries.set(entry.path, {
        mode: entry.mode,
        type: "blob",
        oid: entry.oid,
        path: entry.path,
        pathBytes: Buffer.from(entry.path, "utf8"),
      });
    return { oid, entries };
  } finally {
    rmSync(indexPath, { force: true });
    rmSync(`${indexPath}.lock`, { force: true });
  }
}

export function fixtureCodemod(
  fixture: MoveFixture,
  requests: unknown[] = [],
  report = fixture.report,
): RestructureCodemodPort {
  return {
    buildExpectedTree: (request) => {
      requests.push(request);
      const effective = fixtureEffectiveTree(fixture, request.effectiveTree);
      const effectiveReport = {
        ...report,
        ...("effective_tree" in report ? {} : { effective_tree: effective.oid }),
      };
      return {
        ok: true,
        treeOid: fixture.expectedTree,
        report: effectiveReport,
        effectiveTreeOid: effective.oid,
        effectiveTreeEntries: effective.entries,
        comparisonCommitVerified: true,
      };
    },
  };
}

export async function evaluateMoveFixture(
  fixture: MoveFixture,
  headRef = fixture.head,
  requests: unknown[] = [],
  overrides: {
    baseRef?: string;
    paths?: { implementation: readonly string[]; protected: readonly string[] };
    pin?: RestructureMovePin | null;
    report?: MoveFixture["report"];
    codemodResult?: ReturnType<RestructureCodemodPort["buildExpectedTree"]>;
  } = {},
): Promise<CheckResult> {
  const codemod = fixtureCodemod(fixture, requests, overrides.report);
  return (await loadGate()).checkDesignProtection({
    baseRef: overrides.baseRef ?? fixture.base,
    headRef,
    git: new SystemGitCommandPort(fixture.root),
    paths: overrides.paths,
    pin:
      overrides.pin === undefined
        ? {
            moveTablePath: fixture.moveTablePath,
            moveTableSha256: fixture.moveTableSha256,
            handEditsPath: fixture.handEditsPath,
            handEditsSha256: fixture.handEditsSha256,
            codemodEntryPath: fixture.codemodEntryPath,
            resolutionsSha256: fixture.resolutionsSha256,
          }
        : overrides.pin,
    codemod: overrides.codemodResult
      ? {
          buildExpectedTree: (request) => {
            requests.push(request);
            return overrides.codemodResult as ReturnType<
              RestructureCodemodPort["buildExpectedTree"]
            >;
          },
        }
      : codemod,
  });
}
