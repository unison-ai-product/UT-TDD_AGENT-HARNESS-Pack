import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  createHMoveEvidencePathResolver,
  verifyHMoveContractInput,
} from "../src/restructure/hmove-contract-input.ts";
import { GitRepo } from "./support/restructure-tree-hash-fixture.ts";

function check(rows: Array<{ from: string; to: string; kind: "file" | "dir" }>, files: string[]) {
  const repo = GitRepo.init();
  const contractPath = "docs/process/vmodel-contract.yaml";
  const tablePath = "moves.json";
  const contractSource = Buffer.from(
    "schema_version: ut-tdd.vmodel-contract/v1\ngovernance_artifact: docs/contract-reference.md\n",
    "utf8",
  );
  const moves = [
    ...rows,
    {
      from: "docs/contract-reference.md",
      to: "dev/docs/contract-reference.md",
      kind: "file" as const,
    },
  ];
  const t0 = repo.commit(repo.tree({ [contractPath]: { content: contractSource } }), []);
  const table = Buffer.from(JSON.stringify({ schema_version: 1, base_commit: t0, moves }), "utf8");
  const digest = `sha256:${createHash("sha256").update(table).digest("hex")}`;
  const codemodCommit = repo.commit(repo.tree({ [tablePath]: { content: table } }), [t0]);
  const transformedContract = Buffer.from(
    contractSource
      .toString("utf8")
      .replace("docs/contract-reference.md", "dev/docs/contract-reference.md"),
    "utf8",
  );
  const treeFiles = {
    [tablePath]: { content: table },
    [contractPath]: { content: transformedContract },
    ...Object.fromEntries(files.map((path) => [path, { content: "evidence\n" }])),
  };
  const tree = repo.tree(treeFiles);
  const commit = repo.commit(tree, [t0]);
  const treeDigest = repo.git(["rev-parse", `${commit}^{tree}`]);
  const verified = verifyHMoveContractInput({
    repoRoot: repo.dir,
    t0Commit: t0,
    codemodCommit,
    moveTablePath: tablePath,
    moveTableDigest: digest,
    hMoveCommit: commit,
    hMoveTreeDigest: treeDigest,
    contractPath,
    sourceBytes: transformedContract,
  });
  if (!verified.ok) throw new Error(`fixture verification failed: ${verified.code}`);
  return {
    repo,
    input: { hMoveCheck: verified.hMoveCheck, hMoveContext: verified.hMoveContext },
  };
}

describe("H_move evidence path resolver", () => {
  it("accepts a moved legacy tests path and an unmoved current path", () => {
    const f = check(
      [{ from: "tests/legacy.json", to: "dev/tests/legacy.json", kind: "file" }],
      ["dev/tests/legacy.json", "docs/tokens.yaml"],
    );
    try {
      const exists = createHMoveEvidencePathResolver(f.input.hMoveCheck, f.input.hMoveContext);
      expect(exists("tests/legacy.json")).toBe(true);
      expect(exists("dev/tests/legacy.json")).toBe(false);
      expect(exists("dev/tests/direct.json")).toBe(false);
      expect(exists("docs/tokens.yaml")).toBe(true);
      expect(exists("../escape.json")).toBe(false);
      expect(exists("outside/file.json")).toBe(false);
    } finally {
      f.repo.cleanup();
    }
  });

  it("rejects unverified copies and in-place mutations of the verified context", () => {
    const f = check([{ from: "docs/old.json", to: "dev/docs/new.json", kind: "file" }], []);
    try {
      expect(() =>
        createHMoveEvidencePathResolver({ ...f.input.hMoveCheck }, f.input.hMoveContext),
      ).toThrow("h_move_input_unverified_or_modified");
      const context = f.input.hMoveContext;
      context.repoRoot = `${context.repoRoot}-other`;
      expect(() => createHMoveEvidencePathResolver(f.input.hMoveCheck, context)).toThrow(
        "h_move_input_unverified_or_modified",
      );
      context.repoRoot = f.repo.dir;
      context.moveTablePath = "other.json";
      expect(() => createHMoveEvidencePathResolver(f.input.hMoveCheck, context)).toThrow(
        "h_move_input_unverified_or_modified",
      );
      context.moveTablePath = "moves.json";
      context.moveTableBytes = Buffer.from("{}");
      expect(() => createHMoveEvidencePathResolver(f.input.hMoveCheck, context)).toThrow(
        "h_move_input_unverified_or_modified",
      );
    } finally {
      f.repo.cleanup();
    }
    const modifiedCheck = check([], []);
    try {
      modifiedCheck.input.hMoveCheck.sourceBytes[0] = 0;
      expect(() =>
        createHMoveEvidencePathResolver(
          modifiedCheck.input.hMoveCheck,
          modifiedCheck.input.hMoveContext,
        ),
      ).toThrow("h_move_input_unverified_or_modified");
    } finally {
      modifiedCheck.repo.cleanup();
    }
  });

  it("rejects ambiguous moves and missing move destinations", () => {
    const ambiguous = check(
      [
        { from: "docs/old.json", to: "dev/docs/new.json", kind: "file" },
        { from: "docs/old.json", to: "dev/docs/other.json", kind: "file" },
      ],
      [],
    );
    const missing = check([{ from: "docs/old.json", to: "dev/docs/new.json", kind: "file" }], []);
    try {
      expect(
        createHMoveEvidencePathResolver(
          ambiguous.input.hMoveCheck,
          ambiguous.input.hMoveContext,
        )("docs/old.json"),
      ).toBe(false);
      expect(
        createHMoveEvidencePathResolver(
          missing.input.hMoveCheck,
          missing.input.hMoveContext,
        )("docs/old.json"),
      ).toBe(false);
    } finally {
      ambiguous.repo.cleanup();
      missing.repo.cleanup();
    }
  });

  it("requires both UX token and accessibility evidence, resolving each only from its old path", () => {
    const tokenOld = "docs/design/ui/tokens.yaml";
    const a11yOld = "docs/design/ui/ui-standard.md";
    const rows = [
      { from: tokenOld, to: "dev/docs/design/ui/tokens.yaml", kind: "file" as const },
      { from: a11yOld, to: "dev/docs/design/ui/ui-standard.md", kind: "file" as const },
    ];
    const both = check(rows, [
      "dev/docs/design/ui/tokens.yaml",
      "dev/docs/design/ui/ui-standard.md",
    ]);
    try {
      const exists = createHMoveEvidencePathResolver(
        both.input.hMoveCheck,
        both.input.hMoveContext,
      );
      expect(exists(tokenOld)).toBe(true);
      expect(exists(a11yOld)).toBe(true);
      expect(exists("dev/docs/design/ui/tokens.yaml")).toBe(false);
      expect(exists("dev/docs/design/ui/ui-standard.md")).toBe(false);
    } finally {
      both.repo.cleanup();
    }
    const tokenOnly = check(rows, ["dev/docs/design/ui/tokens.yaml"]);
    const a11yOnly = check(rows, ["dev/docs/design/ui/ui-standard.md"]);
    try {
      const tokenExists = createHMoveEvidencePathResolver(
        tokenOnly.input.hMoveCheck,
        tokenOnly.input.hMoveContext,
      );
      const a11yExists = createHMoveEvidencePathResolver(
        a11yOnly.input.hMoveCheck,
        a11yOnly.input.hMoveContext,
      );
      expect(tokenExists(tokenOld)).toBe(true);
      expect(tokenExists(a11yOld)).toBe(false);
      expect(a11yExists(tokenOld)).toBe(false);
      expect(a11yExists(a11yOld)).toBe(true);
    } finally {
      tokenOnly.repo.cleanup();
      a11yOnly.repo.cleanup();
    }
  });
});
