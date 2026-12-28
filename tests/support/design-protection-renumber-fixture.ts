import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BOOKKEEPING_PATHS as BOOKKEEPING } from "../../src/github/design-protection-restructure-inputs.ts";
import {
  fixtureMoveDesign,
  fixturePinSource,
  fixtureRepositoryPlacement,
  type MoveFixture,
  type RestructureMovePin,
} from "./design-protection-restructure-fixture.ts";
import { EMPTY_CONTRACT_REPORT_FIELDS } from "./design-protection-restructure-move-fixture.ts";
import { gitTextRaw as git } from "./git.ts";
import { removeTestTree } from "./temp-tree.ts";

interface RenumberFile {
  mode: string;
  content: string;
}
export type RenumberTree = Map<string, RenumberFile>;

const MIGRATION = "docs/governance/candidates/v4-roadmap/migration";
const MOVE_TABLE = `${MIGRATION}/issue9999-move-table-fixture.json`;
const HAND_EDITS = `${MIGRATION}/issue9999-move-hand-edits-fixture.json`;
const ENTRY = "dev/scripts/fixture-codemod.mjs";
const HARNESS = "docs/test-design/harness";

/** 移動元と移動先。a と b は層番号が変わり、c は変わらない。 */
export const RENUMBER_PATHS = {
  a: {
    from: `${HARNESS}/L8-a-test-design.md`,
    to: `${HARNESS}/L9-integration/L9-a-test-design.md`,
  },
  b: { from: `${HARNESS}/L9-b-test-design.md`, to: `${HARNESS}/L10-system/L10-b-test-design.md` },
  c: { from: `${HARNESS}/L7-c-test-design.md`, to: `${HARNESS}/L7-unit/L7-c-test-design.md` },
  template: {
    from: "docs/templates/vmodel/L8-t-test-design.md",
    to: "product/parts/templates/test-design/L9-t-test-design.md",
  },
} as const;

export const RENUMBER_MOVES = Object.values(RENUMBER_PATHS)
  .map((move) => ({ ...move, kind: "file" as const }))
  .sort((left, right) => Buffer.compare(Buffer.from(left.from), Buffer.from(right.from)));

export function testDesign(layer: string, self: string): string {
  return [
    "---",
    "layer: L5",
    `executed_at_layer: ${layer}`,
    "status: confirmed",
    "---",
    "",
    `self: ${self}`,
    "executed_at_layer: L8",
    "",
  ].join("\n");
}

const file = (content: string): RenumberFile => ({ mode: "100644", content });
const sha256 = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");

function writeCommit(root: string, branch: string, tree: RenumberTree, parents: string[]): string {
  const chunks: Buffer[] = [
    Buffer.from(
      `commit refs/heads/${branch}\ncommitter UT-TDD test <test@example.invalid> 0 +0000\ndata 7\nfixture\n`,
    ),
  ];
  parents.forEach((parent, index) => {
    chunks.push(Buffer.from(`${index === 0 ? "from" : "merge"} ${parent}\n`));
  });
  chunks.push(Buffer.from("deleteall\n"));
  for (const [path, entry] of tree) {
    const bytes = Buffer.from(entry.content, "utf8");
    chunks.push(
      Buffer.from(`M ${entry.mode} inline ${path}\ndata ${bytes.length}\n`),
      bytes,
      Buffer.from("\n"),
    );
  }
  execFileSync("git", ["-C", root, "fast-import", "--quiet", "--force"], {
    input: Buffer.concat(chunks),
  });
  return git(root, "rev-parse", `refs/heads/${branch}`).trim();
}

function rewritten(content: string): string {
  return RENUMBER_MOVES.reduce((text, move) => text.replaceAll(move.from, move.to), content);
}

export interface RenumberFixture {
  move: MoveFixture;
  /** 振り直した移動 PR の merge commit。`mutate` でその tree から 1 点だけ変える。 */
  head(mutate?: (tree: RenumberTree) => void): string;
  /** 移動を伴わない PR の merge commit。 */
  ordinaryHead(mutate: (tree: RenumberTree) => void): string;
  /** codemod が書いた blob を repository から消し、一時の object dir にだけある状態にする。 */
  dropExpectedBlob(path: string): void;
  remove(): void;
}

export function editFile(
  tree: RenumberTree,
  path: string,
  edit: (content: string) => string,
): void {
  const entry = tree.get(path);
  if (!entry) throw new Error(`fixture path missing: ${path}`);
  tree.set(path, { ...entry, content: edit(entry.content) });
}

export function setLayer(tree: RenumberTree, path: string, from: string, to: string): void {
  editFile(tree, path, (content) =>
    content.replace(`executed_at_layer: ${from}`, `executed_at_layer: ${to}`),
  );
}

export function makeRenumberFixture(
  source: { a?: string; lineEnding?: "\r\n" } = {},
): RenumberFixture {
  const root = mkdtempSync(join(tmpdir(), "ut-tdd-dprot-renumber-"));
  try {
    git(root, "init", "--quiet");
    const { a, b, c, template } = RENUMBER_PATHS;
    const sourceA = source.a ?? testDesign("L8", a.from);
    const t0: RenumberTree = new Map([
      [a.from, file(source.lineEnding ? sourceA.replaceAll("\n", source.lineEnding) : sourceA)],
      [b.from, file(testDesign("L9", b.from))],
      [c.from, file(testDesign("L7", c.from))],
      [template.from, file(testDesign("L8", template.from))],
      ["src/a.ts", file(`export const design = "${a.from}";\n`)],
      [ENTRY, file("export const fixture = true;\n")],
      [BOOKKEEPING[0], file(fixtureRepositoryPlacement(null))],
      [BOOKKEEPING[1], file(fixtureMoveDesign(null))],
      [BOOKKEEPING[2], file(fixturePinSource(null))],
    ]);
    const original = writeCommit(root, "original", t0, []);
    const moveTable = `${JSON.stringify({ schema_version: 1, base_commit: original, moves: RENUMBER_MOVES }, null, 2)}\n`;
    const moveTableSha256 = sha256(moveTable);
    const handEdits = `${JSON.stringify({ schema_version: 1, move_table_sha256: moveTableSha256, files: [] }, null, 2)}\n`;
    const pin: RestructureMovePin = {
      moveTablePath: MOVE_TABLE,
      moveTableSha256,
      handEditsPath: HAND_EDITS,
      handEditsSha256: sha256(handEdits),
      codemodEntryPath: ENTRY,
      resolutionsSha256: null,
    };
    const effective: RenumberTree = new Map([
      ...t0,
      [
        BOOKKEEPING[0],
        file(
          fixtureRepositoryPlacement({
            path: MOVE_TABLE,
            digest: moveTableSha256,
            baseCommit: original,
          }),
        ),
      ],
      [BOOKKEEPING[1], file(fixtureMoveDesign(pin))],
      [BOOKKEEPING[2], file(fixturePinSource(pin))],
    ]);
    const inputs: [string, RenumberFile][] = [
      [MOVE_TABLE, file(moveTable)],
      [HAND_EDITS, file(handEdits)],
    ];
    const baseTree: RenumberTree = new Map([...effective, ...inputs]);
    const base = writeCommit(root, "base", baseTree, [original]);
    const effectiveCommit = writeCommit(root, "effective", effective, [original]);
    const targets = new Map<string, string>(RENUMBER_MOVES.map((move) => [move.from, move.to]));
    const expected: RenumberTree = new Map(
      [...effective].map(([path, entry]) => [
        targets.get(path) ?? path,
        // 移動表の digest を持つ記帳の path は、この fixture では移動対象の path を引用しない。
        { ...entry, content: rewritten(entry.content) },
      ]),
    );
    const expectedCommit = writeCommit(root, "expected", expected, [effectiveCommit]);
    const expectedTree = git(root, "rev-parse", `${expectedCommit}^{tree}`).trim();
    const merge = (tree: RenumberTree): string => {
      const pr = writeCommit(root, "pr", tree, [base]);
      return writeCommit(root, "head", tree, [base, pr]);
    };
    const head = (mutate?: (tree: RenumberTree) => void): string => {
      const tree: RenumberTree = new Map([...expected, ...inputs]);
      setLayer(tree, a.to, "L8", "L9");
      setLayer(tree, b.to, "L9", "L10");
      mutate?.(tree);
      return merge(tree);
    };
    return {
      move: {
        root,
        original,
        effectiveCommit,
        base,
        head: base,
        pr: base,
        expectedTree,
        moveTablePath: MOVE_TABLE,
        moveTableSha256,
        handEditsPath: HAND_EDITS,
        handEditsSha256: pin.handEditsSha256,
        codemodEntryPath: ENTRY,
        resolutionPath: "",
        resolutionsSha256: null,
        report: {
          report_kind: "restructure-codemod",
          base_commit: original,
          move_table_path: MOVE_TABLE,
          move_table_sha256: moveTableSha256,
          codemod_commit: base,
          resolution_table: { status: "empty", path: "", sha256: "" },
          counts: {},
          hits: [],
          stop_reasons: [],
          stopped: [],
          tail_generic: [],
          excluded: [],
          ...EMPTY_CONTRACT_REPORT_FIELDS,
          moved_file_count: RENUMBER_MOVES.length,
          rewritten_file_count: RENUMBER_MOVES.length + 1,
          tree_oid: expectedTree,
        },
      },
      head,
      ordinaryHead: (mutate) => {
        const tree: RenumberTree = new Map(baseTree);
        mutate(tree);
        return merge(tree);
      },
      dropExpectedBlob: (path) => {
        const oid = git(root, "rev-parse", `${expectedCommit}:${path}`).trim();
        rmSync(join(root, ".git", "objects", oid.slice(0, 2), oid.slice(2)), { force: false });
      },
      remove: () => removeTestTree(root),
    };
  } catch (error) {
    removeTestTree(root);
    throw error;
  }
}
