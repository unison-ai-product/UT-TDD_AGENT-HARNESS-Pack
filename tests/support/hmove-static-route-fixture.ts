import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  type HMoveContractCheckInput,
  type HMoveEvidenceContext,
  verifyHMoveContractInput,
} from "../../src/restructure/hmove-contract-input.ts";
import { dualRootDirs } from "../../src/shared/dual-root-docs.ts";
import { gitTextRaw } from "./git.ts";
import { GitRepo } from "./restructure-tree-hash-fixture.ts";
import { headSnapshotRoot } from "./workspace-roots.ts";

const TABLE_PATH =
  "docs/governance/candidates/v4-roadmap/migration/issue2234-move-table-production-r2.json";
// 移動前の契約の path。移動後の名前に書き換わっても、旧配置を引く。
const CONTRACT_PATH = dualRootDirs("dev/docs/process/vmodel-contract.yaml")[0];

/**
 * H_move の入力になる移動前の契約 (schema v1)。移動後の repo には残らないので、移動表の
 * `base_commit` の tree から読む。移動の前後で同じ byte を返す。
 */
export function preMoveContractBytes(moveTable: { base_commit: string }): Buffer {
  return Buffer.from(
    gitTextRaw(headSnapshotRoot(), "show", `${moveTable.base_commit}:${CONTRACT_PATH}`),
    "utf8",
  );
}

function withApprovalMarkers(source: Buffer): Buffer {
  let activeGate = "";
  return Buffer.from(
    source
      .toString("utf8")
      .split(/(?<=\n)/)
      .map((line) => {
        const gate = /^ {2}- layer: L(8|9|10)\s*$/.exec(line);
        if (gate) activeGate = `G${gate[1]}`;
        else if (/^ {2}- layer: /.test(line)) activeGate = "";
        if (activeGate && /^ {4}approval_role:/.test(line)) {
          const marker = `H-MOVE-ROUTE-${activeGate}`;
          activeGate = "";
          return `    approval_role: ${marker}\n`;
        }
        return line;
      })
      .join(""),
    "utf8",
  );
}

export interface HMoveStaticRouteFixture {
  hMoveCheck: HMoveContractCheckInput;
  hMoveContext: HMoveEvidenceContext;
  codemodCommit: string;
  hMoveCommit: string;
  repo: GitRepo;
  cleanup: () => void;
}

function movedPath(path: string, moves: Array<{ from: string; to: string; kind: string }>): string {
  const matches = moves
    .filter(
      (move) => path === move.from || (move.kind === "dir" && path.startsWith(`${move.from}/`)),
    )
    .sort((left, right) => right.from.length - left.from.length);
  if (matches.length > 1 && matches[0]?.from.length === matches[1]?.from.length)
    throw new Error(`ambiguous fixture path: ${path}`);
  const move = matches[0];
  return move ? `${move.to}${path.slice(move.from.length)}` : path;
}

export function createHMoveStaticRouteFixture(options: {
  repoRoot: string;
  evidencePaths?: string[];
  missingEvidencePath?: string;
  contractSource?: Buffer;
}): HMoveStaticRouteFixture {
  const repo = GitRepo.init();
  const sourceTable = JSON.parse(readFileSync(resolve(options.repoRoot, TABLE_PATH), "utf8")) as {
    base_commit: string;
    moves: Array<{ from: string; to: string; kind: string }>;
  };
  const sourceBytes = options.contractSource
    ? Buffer.from(options.contractSource)
    : withApprovalMarkers(preMoveContractBytes(sourceTable));
  const t0 = repo.commit(repo.tree({ [CONTRACT_PATH]: { content: sourceBytes } }), []);
  const contractMove = {
    from: "docs/route-contract-reference.md",
    to: "dev/docs/route-contract-reference.md",
    kind: "file" as const,
  };
  const moves = [...sourceTable.moves, contractMove];
  const tableDoc = { ...sourceTable, base_commit: t0, moves };
  const tableBytes = Buffer.from(`${JSON.stringify(tableDoc, null, 2)}\n`, "utf8");
  const moveTableDigest = `sha256:${createHash("sha256").update(tableBytes).digest("hex")}`;
  const codemodCommit = repo.commit(
    repo.tree({ [TABLE_PATH]: { content: tableBytes } }),
    [t0],
    "bind move table to T0",
  );
  const transformedSource = Buffer.from(
    sourceBytes
      .toString("utf8")
      .split(/(?<=\n)/)
      .map((line) => {
        const reference = /^(\s*governance_artifact:\s*)([^\s#]+)(\s*(?:#.*)?(?:\r?\n)?)$/.exec(
          line,
        );
        if (!reference) return line;
        return `${reference[1]}${movedPath(reference[2] as string, moves)}${reference[3]}`;
      })
      .join(""),
    "utf8",
  );
  const treeFiles: Record<string, { content: Buffer | string }> = {
    [TABLE_PATH]: { content: tableBytes },
    [CONTRACT_PATH]: { content: transformedSource },
  };
  for (const path of options.evidencePaths ?? []) {
    if (path === options.missingEvidencePath) continue;
    treeFiles[movedPath(path, sourceTable.moves)] = { content: "route evidence\n" };
  }
  const hMoveTree = repo.tree(treeFiles);
  const hMoveCommit = repo.commit(hMoveTree, [t0], "exact H_move tree");
  const hMoveTreeDigest = repo.git(["rev-parse", `${hMoveCommit}^{tree}`]);
  const verified = verifyHMoveContractInput({
    repoRoot: repo.dir,
    t0Commit: t0,
    codemodCommit,
    moveTablePath: TABLE_PATH,
    moveTableDigest,
    hMoveCommit,
    hMoveTreeDigest,
    contractPath: CONTRACT_PATH,
    sourceBytes: transformedSource,
  });
  if (!verified.ok) {
    repo.cleanup();
    throw new Error(`route fixture verification failed: ${verified.code}`);
  }
  return {
    hMoveCheck: verified.hMoveCheck,
    hMoveContext: verified.hMoveContext,
    codemodCommit,
    hMoveCommit,
    repo,
    cleanup: () => repo.cleanup(),
  };
}
