import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseDocument } from "yaml";
import {
  commit,
  git,
  gitResult,
  initFixture,
  trailers,
} from "./support/hosted-pack-source-trailer-preflight.ts";
import { removeTestTree } from "./support/temp-tree.ts";
import { headSnapshotRoot } from "./support/workspace-roots.ts";

const templatePath = "docs/templates/github/common/pack-release-acceptance.yml";
const sha = "0123456789abcdef0123456789abcdef01234567";

describe("CANDIDATE-U-HPR-024 Git trailer calibration", () => {
  let root: string;
  let tree: string;
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "ut-hpr024-"));
    tree = initFixture(root);
  });
  afterAll(() => removeTestTree(root));

  it("reads one complete record from the committed object", () => {
    const c1 = commit(root, tree, `fixture\n\nSource-Commit: ${sha}\n`);
    expect(trailers(root, c1)).toEqual(Buffer.from(`Source-Commit: ${sha}`));
  });

  it("preserves empty and duplicate records as NUL-delimited bytes", () => {
    const missing = commit(root, tree, "fixture\n");
    const empty = commit(root, tree, `fixture\n\nSource-Commit: ${sha}\nSource-Commit:\n`);
    const duplicate = commit(
      root,
      tree,
      `fixture\n\nSource-Commit: ${sha}\nSource-Commit: ${sha}\n`,
    );
    expect(trailers(root, missing)).toEqual(Buffer.alloc(0));
    expect(trailers(root, empty)).toEqual(Buffer.from(`Source-Commit: ${sha}\0Source-Commit: `));
    expect(trailers(root, duplicate)).toEqual(
      Buffer.from(`Source-Commit: ${sha}\0Source-Commit: ${sha}`),
    );
  });

  it("preserves uppercase and abbreviated values for the caller to reject", () => {
    const uppercase = commit(root, tree, `fixture\n\nSource-Commit: ${sha.toUpperCase()}\n`);
    const short = commit(root, tree, `fixture\n\nSource-Commit: ${sha.slice(0, 12)}\n`);
    expect(trailers(root, uppercase)).toEqual(Buffer.from(`Source-Commit: ${sha.toUpperCase()}`));
    expect(trailers(root, short)).toEqual(Buffer.from(`Source-Commit: ${sha.slice(0, 12)}`));
  });

  it("preserves a single empty field and an uppercase 40-digit value", () => {
    const empty = commit(root, tree, "fixture\n\nSource-Commit:\n");
    const upper = "ABCDEF0123456789ABCDEF0123456789ABCDEF01";
    const uppercase = commit(root, tree, `fixture\n\nSource-Commit: ${upper}\n`);
    expect(trailers(root, empty)).toEqual(Buffer.from("Source-Commit: "));
    expect(trailers(root, uppercase)).toEqual(Buffer.from(`Source-Commit: ${upper}`));
  });

  it("distinguishes commit objects from tree objects and absent objects", () => {
    const c1 = commit(root, tree, "fixture\n");
    expect(git(root, ["cat-file", "-t", c1]).toString().trim()).toBe("commit");
    expect(git(root, ["cat-file", "-t", tree]).toString().trim()).toBe("tree");
    expect(() =>
      git(root, ["cat-file", "-t", "0000000000000000000000000000000000000000"]),
    ).toThrow();
  });

  it("distinguishes a different checkout HEAD from the requested source commit", () => {
    const source = commit(root, tree, "source\n");
    const other = commit(root, tree, "other\n", source);
    git(root, ["update-ref", "HEAD", other]);
    expect(git(root, ["rev-parse", "--verify", "HEAD"]).toString().trim()).toBe(other);
    expect(other).not.toBe(source);
    expect(gitResult(root, ["cat-file", "-t", source]).status).toBe(0);
    expect(gitResult(root, ["cat-file", "-t", tree]).stdout.toString().trim()).toBe("tree");
    expect(
      gitResult(root, ["cat-file", "-t", "0000000000000000000000000000000000000000"]).status,
    ).not.toBe(0);
  });

  it("retrieves the missing C1 from a depth-one local clone", () => {
    const remote = join(root, "remote");
    const remoteTree = initFixture(remote);
    const c1 = commit(remote, remoteTree, "C1\n");
    const c2 = commit(remote, remoteTree, "C2\n", c1);
    git(remote, ["symbolic-ref", "HEAD", "refs/heads/main"]);
    git(remote, ["update-ref", "refs/heads/main", c2]);
    const clone = join(root, "shallow");
    git(root, [
      "-c",
      "protocol.file.allow=always",
      "clone",
      "--quiet",
      "--depth=1",
      pathToFileURL(remote).href,
      clone,
    ]);
    expect(git(clone, ["rev-parse", "--is-shallow-repository"]).toString().trim()).toBe("true");
    expect(git(clone, ["rev-parse", "HEAD"]).toString().trim()).toBe(c2);
    expect(gitResult(clone, ["cat-file", "-e", `${c1}^{commit}`]).status).not.toBe(0);
    expect(
      gitResult(clone, ["-c", "protocol.file.allow=always", "fetch", "--quiet", "origin", c1])
        .status,
    ).toBe(0);
    expect(git(clone, ["cat-file", "-t", c1]).toString().trim()).toBe("commit");
  });

  it("reports an absent C1 separately from an unavailable local remote", () => {
    const remote = join(root, "fetch-remote");
    const remoteTree = initFixture(remote);
    const c2 = commit(remote, remoteTree, "C2\n");
    git(remote, ["symbolic-ref", "HEAD", "refs/heads/main"]);
    git(remote, ["update-ref", "refs/heads/main", c2]);
    const clone = join(root, "fetch-clone");
    git(root, [
      "-c",
      "protocol.file.allow=always",
      "clone",
      "--quiet",
      "--depth=1",
      pathToFileURL(remote).href,
      clone,
    ]);
    const missing = gitResult(clone, [
      "-c",
      "protocol.file.allow=always",
      "fetch",
      "origin",
      "0000000000000000000000000000000000000000",
    ]);
    expect(missing.status).not.toBe(0);
    expect(missing.stderr.toString()).toMatch(
      /not our ref|couldn't find remote ref|unadvertised object/i,
    );
    const unavailable = gitResult(clone, [
      "-c",
      "protocol.file.allow=always",
      "fetch",
      pathToFileURL(join(root, "not-a-repository")).href,
      c2,
    ]);
    expect(unavailable.status).not.toBe(0);
    expect(unavailable.stderr.toString()).toMatch(
      /does not appear to be a git repository|could not read from remote repository/i,
    );
  });
});

const snapshot = headSnapshotRoot();
const entry = git(snapshot, ["ls-tree", "HEAD", "--", templatePath]);
describe("CANDIDATE-U-HPR-024 committed workflow contract", () => {
  const templateTest = entry.length === 0 ? it.fails : it;
  templateTest("contains a valid committed source workflow template", () => {
    expect(
      entry.length,
      "canonical workflow must be committed before its preflight can be verified",
    ).toBeGreaterThan(0);
    const document = parseDocument(
      git(snapshot, ["show", `HEAD:${templatePath}`]).toString("utf8"),
    );
    expect(document.errors).toEqual([]);
    const workflow = document.toJS();
    expect(workflow).toBeTypeOf("object");
    expect(workflow).not.toBeNull();
    expect(workflow.jobs).toBeTypeOf("object");
    expect(workflow.jobs).not.toBeNull();
  });
});
