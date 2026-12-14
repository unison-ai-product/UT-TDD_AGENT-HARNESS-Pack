import {
  commit,
  type MoveFixture,
  writeRepoFile,
} from "./design-protection-restructure-fixture.ts";
import { makeMoveFixture } from "./design-protection-restructure-move-fixture.ts";
import { gitTextRaw as git } from "./git.ts";
import { removeTestTree } from "./temp-tree.ts";

export function makeAdvancedBaseScenario(advance: "protected" | "codemod" | "untouched"): {
  fixture: MoveFixture;
  base: string;
  head: string;
} {
  const fixture = makeMoveFixture({ protectedMove: true });
  try {
    git(fixture.root, "checkout", "-b", "advanced-base", fixture.base);
    const path =
      advance === "protected"
        ? "docs/design/harness/x.md"
        : advance === "codemod"
          ? "src/a.ts"
          : "src/c.ts";
    writeRepoFile(fixture.root, path, `advanced-main-${advance}\n`);
    const base = commit(fixture.root, `main advanced ${advance}`);
    fixture.report = { ...fixture.report, codemod_commit: base };
    return { fixture, base, head: mergeExpectedTree(fixture, base) };
  } catch (error) {
    removeTestTree(fixture.root);
    throw error;
  }
}

export function makePostMoveOrdinaryScenario(): {
  fixture: MoveFixture;
  base: string;
  head: string;
} {
  const fixture = makeMoveFixture({ protectedMove: true });
  try {
    const base = fixture.head;
    git(fixture.root, "checkout", "-b", "post-move-implementation", base);
    writeRepoFile(
      fixture.root,
      "src/a.ts",
      'export const design = "design/harness/x.md";\nexport const changedAfterMove = true;\n',
    );
    writeRepoFile(fixture.root, "design/harness/x.md", "changed after migration\n");
    const pr = commit(fixture.root, "ordinary post-move implementation PR");
    git(fixture.root, "checkout", "-b", "post-move-merge", base);
    git(fixture.root, "merge", "--quiet", "--no-ff", pr, "-m", "post-move H");
    const head = git(fixture.root, "rev-parse", "HEAD").trim();
    fixture.report = { ...fixture.report, codemod_commit: base };
    return { fixture, base, head };
  } catch (error) {
    removeTestTree(fixture.root);
    throw error;
  }
}

function mergeExpectedTree(fixture: MoveFixture, base: string): string {
  const original = entries(fixture.root, fixture.original);
  const expected = entries(fixture.root, fixture.expectedTree);
  const baseTree = `${base}^{tree}`;
  git(fixture.root, "read-tree", baseTree);
  for (const path of new Set([...original.keys(), ...expected.keys()])) {
    if (original.get(path) === expected.get(path)) continue;
    const entry = expected.get(path);
    if (!entry) git(fixture.root, "update-index", "--force-remove", "--", path);
    else git(fixture.root, "update-index", "--add", "--cacheinfo", `${entry},${path}`);
  }
  const tree = git(fixture.root, "write-tree").trim();
  const head = git(
    fixture.root,
    "-c",
    "user.name=UT-TDD fixture",
    "-c",
    "user.email=test@example.invalid",
    "commit-tree",
    tree,
    "-p",
    base,
    "-p",
    fixture.pr,
    "-m",
    "fixture advanced-base H",
  ).trim();
  git(fixture.root, "update-ref", "refs/heads/advanced-head", head);
  fixture.report = { ...fixture.report, codemod_commit: base };
  return head;
}

function entries(root: string, tree: string): Map<string, string> {
  const result = new Map<string, string>();
  for (const record of git(root, "ls-tree", "-r", "-z", "--full-tree", tree).split("\0")) {
    if (!record) continue;
    const [metadata, path] = record.split("\t");
    const [mode, , oid] = metadata.split(" ");
    result.set(path, `${mode},${oid}`);
  }
  return result;
}
