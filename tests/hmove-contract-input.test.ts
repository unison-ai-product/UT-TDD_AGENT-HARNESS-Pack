import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { verifyHMoveContractInput } from "../src/restructure/hmove-contract-input.ts";
import { dualRootDirs } from "../src/shared/dual-root-docs.ts";
import { preMoveContractBytes } from "./support/hmove-static-route-fixture.ts";
import { GitRepo } from "./support/restructure-tree-hash-fixture.ts";

const tablePath =
  "docs/governance/candidates/v4-roadmap/migration/issue2234-move-table-production-r2.json";
// 移動前の契約の path。再編の変換でこの file の文字列が変わっても、移動前の名前を指す。
const contractPath = dualRootDirs("dev/docs/process/vmodel-contract.yaml")[0];
const tableBytes = readFileSync(tablePath);
const moveTable = JSON.parse(tableBytes.toString("utf8")) as {
  base_commit: string;
  moves: Array<{ from: string; to: string; kind: string }>;
};
const sourceBytes = preMoveContractBytes(moveTable);
const _tableDigest = `sha256:${createHash("sha256").update(tableBytes).digest("hex")}`;
const movedContractPath = movePath(contractPath);

function movePath(path: string): string {
  const move = moveTable.moves
    .filter((row) => path === row.from || (row.kind === "dir" && path.startsWith(`${row.from}/`)))
    .sort((a, b) => b.from.length - a.from.length)[0];
  return move ? `${move.to}${path.slice(move.from.length)}` : path;
}

function movedContractBytes(): Buffer {
  const text = sourceBytes.toString("utf8");
  const moved = text.replace(
    /^(\s*governance_artifact:\s*)(\S+)(\s*)$/gm,
    (_line, prefix: string, path: string, suffix: string) => {
      const target = movePath(path);
      return target === path ? `${prefix}${path}${suffix}` : `${prefix}${target}${suffix}`;
    },
  );
  return Buffer.from(moved, "utf8");
}

const expectedBytes = movedContractBytes();
const expectedText = expectedBytes.toString("utf8");
const transformedRefs = [...expectedText.matchAll(/^\s*governance_artifact:\s*(\S+)/gm)].map(
  (m) => m[1],
);

function fixture(
  contract: Buffer,
  options: {
    tableBase?: string;
    duplicateFrom?: string;
    hContractPath?: string;
  } = {},
) {
  const repo = GitRepo.init();
  const t0 = repo.commit(repo.tree({ [contractPath]: { content: sourceBytes } }), []);
  const parsed = JSON.parse(tableBytes.toString("utf8")) as Record<string, unknown>;
  parsed.base_commit = options.tableBase ?? t0;
  if (options.duplicateFrom) {
    const rows = parsed.moves as Array<Record<string, unknown>>;
    const row = rows.find((entry) => entry.from === options.duplicateFrom);
    if (row) {
      rows.push({ ...row });
    } else {
      rows.push(
        { from: options.duplicateFrom, to: "dev/docs/process/vmodel-contract.yaml", kind: "file" },
        {
          from: options.duplicateFrom,
          to: "dev/docs/process/vmodel-contract-alt.yaml",
          kind: "file",
        },
      );
    }
  }
  const fixtureTable = Buffer.from(`${JSON.stringify(parsed, null, 2)}\n`, "utf8");
  const fixtureDigest = `sha256:${createHash("sha256").update(fixtureTable).digest("hex")}`;
  const codemodCommit = repo.commit(
    repo.tree({ [tablePath]: { content: fixtureTable }, [contractPath]: { content: sourceBytes } }),
    [t0],
    "C: bind production-r2 moves to T0",
  );
  const hMove = repo.commit(
    repo.tree({
      [tablePath]: { content: fixtureTable },
      [options.hContractPath ?? movedContractPath]: { content: contract },
    }),
    [t0],
    "H_move: transform governance artifact references",
  );
  const treeDigest = repo.git(["rev-parse", `${hMove}^{tree}`]);
  return { repo, t0, codemodCommit, hMove, treeDigest, fixtureDigest };
}

describe("verifyHMoveContractInput with production-r2 governance artifact moves", () => {
  it("accepts the once-transformed contract bytes at the unchanged contract path", () => {
    expect(
      transformedRefs.filter((path) => path.startsWith("dev/docs/test-design/harness/")).length,
    ).toBe(5);
    const f = fixture(expectedBytes);
    try {
      const result = verifyHMoveContractInput({
        repoRoot: f.repo.dir,
        t0Commit: f.t0,
        codemodCommit: f.codemodCommit,
        moveTablePath: tablePath,
        moveTableDigest: f.fixtureDigest,
        hMoveCommit: f.hMove,
        hMoveTreeDigest: f.treeDigest,
        contractPath: movedContractPath,
        sourceBytes: expectedBytes,
      });
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(Object.keys(result.hMoveCheck).sort()).toEqual([
          "contractPath",
          "hMoveTreeDigest",
          "moveTableDigest",
          "sourceBytes",
          "t0Commit",
        ]);
        expect(Object.keys(result.hMoveContext).sort()).toEqual([
          "moveTableBytes",
          "moveTablePath",
          "repoRoot",
        ]);
      }
    } finally {
      f.repo.cleanup();
    }
  });

  it.each([
    ["pre-move bytes", "contract_transform_mismatch"],
    ["double-transformed bytes", "contract_transform_mismatch"],
    ["old H_move commit", "h_move_tree_mismatch"],
    ["wrong table digest", "move_table_digest_mismatch"],
    ["wrong tree digest", "h_move_tree_digest_invalid"],
  ] as const)("rejects %s with its specific code", (mutation, expectedCode) => {
    const doubled = Buffer.from(
      expectedText.replace(
        /dev\/docs\/test-design\/harness\//g,
        "dev/dev/docs/test-design/harness/",
      ),
      "utf8",
    );
    const f = fixture(
      mutation === "double-transformed bytes"
        ? doubled
        : mutation === "pre-move bytes"
          ? sourceBytes
          : expectedBytes,
    );
    try {
      const input = {
        repoRoot: f.repo.dir,
        t0Commit: f.t0,
        codemodCommit: f.codemodCommit,
        moveTablePath: tablePath,
        moveTableDigest: f.fixtureDigest,
        hMoveCommit: mutation === "old H_move commit" ? f.t0 : f.hMove,
        hMoveTreeDigest: f.treeDigest,
        contractPath: mutation === "pre-move bytes" ? contractPath : movedContractPath,
        sourceBytes:
          mutation === "double-transformed bytes"
            ? doubled
            : mutation === "pre-move bytes"
              ? sourceBytes
              : expectedBytes,
      };
      if (mutation === "wrong table digest") input.moveTableDigest = `sha256:${"0".repeat(64)}`;
      if (mutation === "wrong tree digest") input.hMoveTreeDigest = `sha1:${"0".repeat(40)}`;
      expect(verifyHMoveContractInput(input)).toEqual({ ok: false, code: expectedCode });
    } finally {
      f.repo.cleanup();
    }
  });

  it.each([
    ["table base_commit differs from T0", "move_table_t0_mismatch"],
    ["duplicate governance move row deletes one reference", "contract_transform_mismatch"],
    ["ambiguous contract path move rows", "contract_path_mismatch"],
    ["T0 names a different commit", "h_move_parent_mismatch"],
    ["tree digest names another real tree", "h_move_tree_mismatch"],
    ["contractPath names another path", "contract_path_mismatch"],
  ] as const)("rejects %s", (label, expectedCode) => {
    const moveFrom = "docs/test-design/harness/L8-integration-test-design.md"; // v3.1 の配置の path
    let candidateBytes = expectedBytes;
    if (label === "duplicate governance move row deletes one reference") {
      const lines = expectedText.split(/(?<=\n)/);
      const retained = lines.filter(
        (line) => line.trim() !== `governance_artifact: ${movePath(moveFrom)}`,
      );
      expect(retained).toHaveLength(lines.length - 1);
      candidateBytes = Buffer.from(retained.join(""), "utf8");
    }
    const f = fixture(candidateBytes, {
      ...(label === "table base_commit differs from T0" ? { tableBase: "0".repeat(40) } : {}),
      ...(label === "duplicate governance move row deletes one reference"
        ? { duplicateFrom: moveFrom }
        : {}),
      ...(label === "ambiguous contract path move rows"
        ? { duplicateFrom: "docs/process/vmodel-contract.yaml" }
        : {}),
      ...(label === "ambiguous contract path move rows"
        ? { hContractPath: "docs/process/vmodel-contract.yaml" }
        : {}),
    });
    try {
      const differentTree = f.repo.commit(f.repo.tree({ "other.txt": { content: "other\n" } }), []);
      const input = {
        repoRoot: f.repo.dir,
        t0Commit: label === "T0 names a different commit" ? differentTree : f.t0,
        codemodCommit: f.codemodCommit,
        moveTablePath: tablePath,
        moveTableDigest: f.fixtureDigest,
        hMoveCommit: f.hMove,
        hMoveTreeDigest:
          label === "tree digest names another real tree"
            ? f.repo.git(["rev-parse", `${differentTree}^{tree}`])
            : f.treeDigest,
        contractPath:
          label === "contractPath names another path"
            ? "docs/process/other-contract.yaml"
            : movedContractPath,
        sourceBytes: candidateBytes,
      };
      expect(verifyHMoveContractInput(input)).toEqual({ ok: false, code: expectedCode });
    } finally {
      f.repo.cleanup();
    }
  });

  it.each([
    ["relative repository root", "repoRoot"],
    ["move-table traversal", "moveTablePath"],
    ["contract-path traversal", "contractPath"],
  ] as const)("rejects %s context", (_label, field) => {
    const f = fixture(expectedBytes);
    try {
      const input = {
        repoRoot: f.repo.dir,
        t0Commit: f.t0,
        codemodCommit: f.codemodCommit,
        moveTablePath: tablePath,
        moveTableDigest: f.fixtureDigest,
        hMoveCommit: f.hMove,
        hMoveTreeDigest: f.treeDigest,
        contractPath: movedContractPath,
        sourceBytes: expectedBytes,
      };
      if (field === "repoRoot") input.repoRoot = "relative-repo";
      if (field === "moveTablePath") input.moveTablePath = "../moves.json";
      if (field === "contractPath") input.contractPath = "../contract.yaml";
      expect(verifyHMoveContractInput(input)).toEqual({ ok: false, code: "context_invalid" });
    } finally {
      f.repo.cleanup();
    }
  });
});
