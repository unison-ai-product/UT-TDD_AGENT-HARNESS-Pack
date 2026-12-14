import { CHECK_REPORT_RESOLUTION_PATH } from "./restructure-check-report-fixture.ts";
import {
  applyMoves,
  type Files,
  type GitRepo,
  type Mode,
  type Move,
  type Scenario,
  scenario,
} from "./restructure-tree-hash-fixture.ts";

export interface KeepLineageFixture extends Omit<Scenario, "head" | "codemodCommit"> {
  bCommit: string;
  effectiveTree: string;
  effectiveBlob: string;
  keepOffset: number;
  codemodCommit: string;
  head: string;
  headFiles: Files;
  keepText: string;
}

function filesAt(repo: GitRepo, treeish: string): Files {
  return Object.fromEntries(
    Object.entries(repo.ls(treeish)).map(([path, entry]) => [
      path,
      { mode: entry.mode as Mode, content: repo.catBlob(entry.sha) },
    ]),
  );
}

/** Builds T0 → B/T0′ → C and an exact H whose parent remains T0. */
export function makeKeepLineageFixture(duplicateKeep = false): KeepLineageFixture {
  const keepText = "docs/readers/ref.md";
  const sourceText = duplicateKeep
    ? `prefix\nkeep ${keepText}; ${keepText}\n`
    : `prefix\nkeep ${keepText}\n`;
  const moves: Move[] = [
    { from: "docs/readers", to: "dev/docs/readers", kind: "dir" },
    { from: "docs/archive/plans", to: "dev/docs/archive/plans", kind: "dir" },
  ];
  const s = scenario({
    files: {
      "AGENTS.md": { content: "fixture project rules\n" },
      "CLAUDE.md": { content: "shared fixture rules\n" },
      ".claude/CLAUDE.md": { content: "fixture runtime rules\n" },
      "docs/governance/README.md": { content: "fixture governance\n" },
      "docs/readers/ref.md": { content: sourceText },
      "docs/archive/plans/old.md": { content: "immutable archive record\n" },
    },
    moves,
    rewrites: {},
  });
  const bFiles: Files = {
    ...s.files,
    "docs/readers/ref.md": {
      content: `B changed the prefix\n${sourceText.slice("prefix\n".length)}`,
    },
  };
  const bCommit = s.repo.commit(s.repo.tree(bFiles), [s.base], "trusted B edit");
  const effectiveTree = s.repo.tree(bFiles);
  const effectiveSource = String(bFiles["docs/readers/ref.md"]?.content);
  const keepOffset = Buffer.byteLength(effectiveSource.slice(0, effectiveSource.indexOf(keepText)));
  const keepResolution = {
    schema_version: 1,
    move_table_sha256: s.moveTable.sha256,
    supersedes: null,
    resolutions: [
      {
        file: "docs/readers/ref.md",
        blob: s.repo.blob(effectiveSource),
        offset: keepOffset,
        text: keepText,
        action: "keep",
      },
    ],
  };
  const cFiles = filesAt(s.repo, s.codemodCommit);
  cFiles[CHECK_REPORT_RESOLUTION_PATH] = {
    content: `${JSON.stringify(keepResolution, null, 2)}\n`,
  };
  const codemodCommit = s.repo.commit(s.repo.tree(cFiles), [bCommit], "codemod after trusted B");
  const movedKeep = duplicateKeep
    ? `B changed the prefix\nkeep ${keepText}; dev/${keepText}\n`
    : `B changed the prefix\nkeep ${keepText}\n`;
  const headFiles = applyMoves(bFiles, moves, { "dev/docs/readers/ref.md": movedKeep });
  const head = s.repo.commit(s.repo.tree(headFiles), [s.base], "exact head parented to T0");
  return {
    ...s,
    bCommit,
    effectiveTree,
    effectiveBlob: s.repo.blob(effectiveSource),
    keepOffset,
    codemodCommit,
    head,
    headFiles,
    keepText,
  };
}
