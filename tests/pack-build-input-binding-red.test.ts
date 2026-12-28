import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as packBuildInputs from "../src/setup/pack-build-inputs.ts";
import {
  createLocalGitObjectReader,
  type LocalGitObjectReader,
} from "../src/setup/release-artifact-resolver.ts";
import { gitChecked, gitTextTrimmed } from "./support/git.ts";
import {
  HOSTED_BUILD_INPUT_MAPPINGS,
  HOSTED_BUILD_INPUT_PATHS,
} from "./support/hosted-pack-build-input-admission.ts";
import { removeTestTree } from "./support/temp-tree.ts";

const SOURCE_REPOSITORY = "source-fixture";
const PACK_REPOSITORY = "pack-fixture";
const SOURCE_SHA = "1".repeat(40);
const PACK_C1_SHA = "2".repeat(40);
const TARGET = "tsconfig.node.json";
const DIFFERENT_BYTES = "different committed Pack bytes";
const UNSELECTED = "docs/templates/vmodel/review-examples/excluded.md";
const SELECTED = HOSTED_BUILD_INPUT_PATHS;

type GitBindingReader = {
  sourceRepository: string;
  packRepository: string;
  listTree: LocalGitObjectReader["listTree"];
};

function blobOid(bytes: Buffer): string {
  return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

function treeRecords(files: ReadonlyMap<string, Buffer>): Uint8Array {
  return Buffer.from(
    [...files]
      .sort(([left], [right]) => (left < right ? -1 : 1))
      .map(([path, bytes]) => `100644 blob ${blobOid(bytes)}\t${path}\0`)
      .join(""),
  );
}

function fixture(change: "none" | "unavailable" | "unselectable" | "missing" | "bom") {
  const sourceTree = new Map(
    HOSTED_BUILD_INPUT_MAPPINGS.map(({ sourcePath, c1Name }) => [sourcePath, Buffer.from(c1Name)]),
  );
  const packTree = new Map(
    HOSTED_BUILD_INPUT_MAPPINGS.map(({ c1Name }) => [c1Name, Buffer.from(c1Name)]),
  );
  sourceTree.set(UNSELECTED, Buffer.from(UNSELECTED));
  packTree.set(UNSELECTED, Buffer.from(UNSELECTED));
  packTree.set(UNSELECTED, Buffer.from("unselected Pack bytes"));

  if (change === "unselectable") sourceTree.delete(TARGET);
  if (change === "bom") {
    sourceTree.delete(TARGET);
    sourceTree.set(`\uFEFF${TARGET}`, Buffer.from(TARGET));
  }
  if (change === "missing") packTree.delete(TARGET);

  const listTree = vi.fn<LocalGitObjectReader["listTree"]>(async (repository, revision) => {
    if (repository === SOURCE_REPOSITORY && revision === SOURCE_SHA && change !== "unavailable")
      return { ok: true, records: treeRecords(sourceTree) };
    if (repository === PACK_REPOSITORY && revision === PACK_C1_SHA)
      return { ok: true, records: treeRecords(packTree) };
    return { ok: false, error: "unavailable" };
  });

  return {
    git: { sourceRepository: SOURCE_REPOSITORY, packRepository: PACK_REPOSITORY, listTree },
    sourceTree,
    packTree,
  };
}

function writeCommittedTree(
  repository: string,
  targetBytes: string,
  tree: "source" | "pack",
): string {
  mkdirSync(repository);
  gitChecked(repository, ["init", "--quiet", "--object-format=sha1"]);
  const paths = HOSTED_BUILD_INPUT_MAPPINGS.map(({ sourcePath, c1Name }) =>
    tree === "source" ? sourcePath : c1Name,
  );
  for (const { sourcePath, c1Name } of HOSTED_BUILD_INPUT_MAPPINGS) {
    const path = tree === "source" ? sourcePath : c1Name;
    const fullPath = join(repository, path);
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, c1Name === TARGET ? targetBytes : c1Name);
  }
  gitChecked(repository, ["add", "--", ...paths]);
  gitChecked(repository, [
    "-c",
    "user.name=Binding Fixture",
    "-c",
    "user.email=binding@example.test",
    "-c",
    "commit.gpgsign=false",
    "-c",
    `core.hooksPath=${join(repository, ".git", "fixture-hooks")}`,
    "commit",
    "--quiet",
    "-m",
    "Fixture tree",
  ]);
  return gitTextTrimmed(repository, ["rev-parse", "HEAD"]);
}

function realMismatch(root: string) {
  const sourceRepository = join(root, "source");
  const packRepository = join(root, "pack");
  const sourceSha = writeCommittedTree(sourceRepository, TARGET, "source");
  const packC1Sha = writeCommittedTree(packRepository, DIFFERENT_BYTES, "pack");
  writeFileSync(join(packRepository, TARGET), readFileSync(join(sourceRepository, TARGET)));

  const listTree = vi.fn(createLocalGitObjectReader().listTree);
  return { sourceSha, packC1Sha, git: { sourceRepository, packRepository, listTree } };
}

function expectExactTreeReads(
  git: GitBindingReader & { listTree: { mock: { calls: [string, string][] } } },
  sourceSha: string,
  packC1Sha: string,
): void {
  expect(git.listTree).toHaveBeenCalledWith(git.sourceRepository, sourceSha);
  expect(git.listTree).toHaveBeenCalledWith(git.packRepository, packC1Sha);
  for (const call of git.listTree.mock.calls) {
    expect([
      [git.sourceRepository, sourceSha],
      [git.packRepository, packC1Sha],
    ]).toContainEqual(call);
  }
}

describe("Hosted Pack committed build input binding", () => {
  const cases = {
    equal: fixture("none"),
    unavailable: fixture("unavailable"),
    unselectable: fixture("unselectable"),
    missing: fixture("missing"),
    bom: fixture("bom"),
  };
  const { equal, missing } = cases;
  const results: Record<string, unknown> = {};
  let root: string | undefined;
  let mismatch: ReturnType<typeof realMismatch>;

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "ut-tdd-hpr025-"));
    mismatch = realMismatch(root);
    const { sourceSha, packC1Sha, git } = mismatch;
    expect(sourceSha).not.toBe(packC1Sha);
    expect(readFileSync(join(git.packRepository, TARGET))).toEqual(
      readFileSync(join(git.sourceRepository, TARGET)),
    );
    expect(gitTextTrimmed(git.sourceRepository, ["rev-parse", `${sourceSha}:${TARGET}`])).toBe(
      blobOid(Buffer.from(TARGET)),
    );
    expect(gitTextTrimmed(git.packRepository, ["rev-parse", `${packC1Sha}:${TARGET}`])).toBe(
      blobOid(Buffer.from(DIFFERENT_BYTES)),
    );

    for (const [name, inputs] of Object.entries(cases)) {
      results[name] = await packBuildInputs.checkPackBuildInputBinding(
        SOURCE_SHA,
        PACK_C1_SHA,
        inputs.git,
      );
    }
    results.mismatch = await packBuildInputs.checkPackBuildInputBinding(sourceSha, packC1Sha, git);
  });

  afterAll(() => {
    if (root) removeTestTree(root);
  });

  it("establishes the positive committed-tree controls", async () => {
    const inputs = fixture("none");
    expect(SOURCE_SHA).not.toBe(PACK_C1_SHA);
    expect(inputs.sourceTree).not.toBe(inputs.packTree);
    const source = await inputs.git.listTree(SOURCE_REPOSITORY, SOURCE_SHA);
    const pack = await inputs.git.listTree(PACK_REPOSITORY, PACK_C1_SHA);
    expect(source).toEqual({ ok: true, records: treeRecords(inputs.sourceTree) });
    expect(pack).toEqual({ ok: true, records: treeRecords(inputs.packTree) });
    expect(source).not.toEqual(pack);
    expect(packBuildInputs.selectPackBuildInputs([...inputs.sourceTree.keys()])).toEqual({
      ok: true,
      mappings: HOSTED_BUILD_INPUT_MAPPINGS,
      paths: SELECTED,
    });
    expect(await inputs.git.listTree(SOURCE_REPOSITORY, PACK_C1_SHA)).toEqual({
      ok: false,
      error: "unavailable",
    });
  });

  it("isolates each in-memory committed-object fault", async () => {
    expect(await fixture("unavailable").git.listTree(SOURCE_REPOSITORY, SOURCE_SHA)).toEqual({
      ok: false,
      error: "unavailable",
    });
    expect(
      packBuildInputs.selectPackBuildInputs([...cases.unselectable.sourceTree.keys()]).ok,
    ).toBe(false);
    expect(missing.packTree.has(TARGET)).toBe(false);
  });

  it("U-HPR-025: matches and reports every selected path from the exact committed trees", () => {
    expect(results.equal).toMatchObject({
      ok: true,
      sourceSha: SOURCE_SHA,
      packC1Sha: PACK_C1_SHA,
      count: SELECTED.length,
      paths: expect.arrayContaining(
        SELECTED.map((path) =>
          expect.objectContaining({
            path,
            sourceOid: blobOid(Buffer.from(path)),
            packC1Oid: blobOid(Buffer.from(path)),
            matches: true,
          }),
        ),
      ),
    });
    expect(results.equal).toHaveProperty("paths.length", SELECTED.length);
    expectExactTreeReads(equal.git, SOURCE_SHA, PACK_C1_SHA);
  });

  it("U-HPR-025: denies build admission when the source tree is unavailable", () => {
    expect(results.unavailable).toMatchObject({
      ok: false,
      sourceSha: SOURCE_SHA,
      packC1Sha: PACK_C1_SHA,
      reason: "tree_unavailable",
    });
  });

  it("U-HPR-025: denies build admission when the selector cannot select the committed inputs", () => {
    expect(results.unselectable).toMatchObject({
      ok: false,
      sourceSha: SOURCE_SHA,
      packC1Sha: PACK_C1_SHA,
      reason: "selector_rejected",
    });
  });

  it("U-HPR-025: does not treat a BOM-prefixed committed path as the required path", () => {
    expect(cases.bom.sourceTree.has(TARGET)).toBe(false);
    expect(cases.bom.sourceTree.has(`\uFEFF${TARGET}`)).toBe(true);
    expect(results.bom).toMatchObject({
      ok: false,
      sourceSha: SOURCE_SHA,
      packC1Sha: PACK_C1_SHA,
      reason: "selector_rejected",
    });
  });

  it("U-HPR-025: denies build admission when a selected Pack C1 blob is absent", () => {
    expect(results.missing).toMatchObject({
      ok: false,
      sourceSha: SOURCE_SHA,
      packC1Sha: PACK_C1_SHA,
      reason: "blob_missing",
      paths: expect.arrayContaining([
        expect.objectContaining({
          path: TARGET,
          sourceOid: blobOid(Buffer.from(TARGET)),
          matches: false,
        }),
      ]),
    });
  });

  it("U-HPR-025: denies build admission on a committed OID mismatch despite matching local bytes", () => {
    const { sourceSha, packC1Sha, git } = mismatch;
    expect(results.mismatch).toMatchObject({
      ok: false,
      sourceSha,
      packC1Sha,
      reason: "oid_mismatch",
      paths: expect.arrayContaining([
        expect.objectContaining({
          path: TARGET,
          sourceOid: blobOid(Buffer.from(TARGET)),
          packC1Oid: blobOid(Buffer.from(DIFFERENT_BYTES)),
          matches: false,
        }),
      ]),
    });
    expectExactTreeReads(git, sourceSha, packC1Sha);
  });
});
