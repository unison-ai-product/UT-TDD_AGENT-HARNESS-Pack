import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ENTRY, resolveHostedPackDirectEntry } from "./support/hosted-pack-direct-entry.ts";
import { specifierFrom } from "./support/repo-layout.ts";

describe("direct entry snapshot provenance", () => {
  let base = "";
  let referenceRoot = "";
  let sequence = 0;

  function git(root: string, ...args: string[]) {
    return execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true }).trim();
  }

  function fixture() {
    const executionRoot = join(base, `execution-${sequence++}`);
    git(base, "clone", "--quiet", "--no-hardlinks", referenceRoot, executionRoot);
    mkdirSync(join(executionRoot, "node_modules", "fixture-package"), { recursive: true });
    writeFileSync(
      join(executionRoot, "node_modules", "fixture-package", "package.json"),
      '{"name":"fixture-package","type":"module","exports":"./index.mjs"}',
    );
    writeFileSync(
      join(executionRoot, "node_modules", "fixture-package", "index.mjs"),
      'export default "dependency";',
    );
    return { executionRoot, referenceRoot };
  }

  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), "ut-direct-entry-binding-"));
    referenceRoot = join(base, "reference");
    mkdirSync(referenceRoot);
    git(referenceRoot, "init", "-q");
    git(referenceRoot, "config", "user.email", "test@example.invalid");
    git(referenceRoot, "config", "user.name", "Fixture");
    mkdirSync(dirname(join(referenceRoot, ENTRY)), { recursive: true });
    mkdirSync(join(referenceRoot, "other"));
    writeFileSync(join(referenceRoot, ".gitignore"), "node_modules/\nignored/\n");
    writeFileSync(join(referenceRoot, "package.json"), '{"type":"module"}');
    writeFileSync(join(referenceRoot, "package-lock.json"), '{"lockfileVersion":3}');
    writeFileSync(
      join(referenceRoot, ENTRY),
      `import value from "${specifierFrom(ENTRY, "other/deep.mjs")}"; import dep from "fixture-package"; console.log(value, dep);`,
    );
    writeFileSync(join(referenceRoot, "other", "deep.mjs"), 'export default "committed";');
    writeFileSync(join(referenceRoot, "other", "tracked-output.txt"), "tracked fixture output\n");
    git(referenceRoot, "add", ".");
    git(referenceRoot, "commit", "-qm", "fixture");
  }, 120_000);
  afterAll(() => rmSync(base, { recursive: true, force: true }), 120_000);

  it("exports committed code and installed dependency into an independent tree", () => {
    const roots = fixture();
    writeFileSync(
      join(roots.executionRoot, "other", "deep.mjs"),
      'export default "changed before resolve";',
    );
    const result = resolveHostedPackDirectEntry(roots);
    expect(result.kind).toBe("present");
    if (result.kind !== "present") throw new Error("expected fixture entry");
    try {
      writeFileSync(
        join(roots.executionRoot, "other", "deep.mjs"),
        'export default "changed after resolve";',
      );
      writeFileSync(
        join(roots.executionRoot, "other", "unrelated.mjs"),
        'console.log("untracked");',
      );
      const run = spawnSync(process.execPath, [result.entry], {
        encoding: "utf8",
        windowsHide: true,
      });
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout.trim()).toBe("committed dependency");
    } finally {
      result.dispose();
    }
  }, 120_000);

  it("exports an entry without requiring an optional node_modules tree", () => {
    const roots = fixture();
    rmSync(join(roots.executionRoot, "node_modules"), { recursive: true, force: true });
    const result = resolveHostedPackDirectEntry(roots);
    expect(result.kind).toBe("present");
    if (result.kind === "present") result.dispose();
  }, 120_000);

  it("reports missing only when the committed entry does not exist", () => {
    const emptyReference = join(base, "missing-reference");
    git(base, "clone", "--quiet", "--no-hardlinks", referenceRoot, emptyReference);
    git(emptyReference, "config", "user.email", "test@example.invalid");
    git(emptyReference, "config", "user.name", "Fixture");
    git(emptyReference, "rm", "-q", ENTRY);
    git(emptyReference, "commit", "-qm", "remove entry");
    const executionRoot = join(base, "missing-execution");
    git(base, "clone", "--quiet", "--no-hardlinks", emptyReference, executionRoot);
    expect(resolveHostedPackDirectEntry({ executionRoot, referenceRoot: emptyReference })).toEqual({
      kind: "missing",
    });
  }, 120_000);

  it("rejects two roots that resolve to the same physical directory", () => {
    const roots = fixture();
    expect(() =>
      resolveHostedPackDirectEntry({
        executionRoot: roots.executionRoot,
        referenceRoot: roots.executionRoot,
      }),
    ).toThrow("direct_entry_roots_must_be_independent");
  }, 120_000);

  it("rejects execution and reference roots at different commits", () => {
    const roots = fixture();
    writeFileSync(join(roots.executionRoot, "other", "deep.mjs"), 'export default "new commit";');
    git(roots.executionRoot, "add", "other/deep.mjs");
    git(
      roots.executionRoot,
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "user.name=Fixture",
      "commit",
      "-qm",
      "new execution commit",
    );
    expect(() => resolveHostedPackDirectEntry(roots)).toThrow("direct_entry_revision_mismatch");
  }, 120_000);

  for (const state of ["dirty", "staged", "untracked", "ignored"] as const) {
    it(`allows unrelated ${state} execution-root output`, () => {
      const roots = fixture();
      if (state === "dirty" || state === "staged") {
        writeFileSync(join(roots.executionRoot, "other", "tracked-output.txt"), "changed output\n");
        if (state === "staged") git(roots.executionRoot, "add", "other/tracked-output.txt");
      } else if (state === "untracked") {
        writeFileSync(
          join(roots.executionRoot, "other", "untracked.mjs"),
          'console.log("untracked");',
        );
      } else {
        mkdirSync(join(roots.executionRoot, "ignored"));
        writeFileSync(join(roots.executionRoot, "ignored", "new.mjs"), "export default 1;");
      }
      const result = resolveHostedPackDirectEntry(roots);
      expect(result.kind).toBe("present");
      if (result.kind === "present") result.dispose();
    }, 120_000);
  }

  it("does not resolve an untracked module beside the archived entry", () => {
    const reference = join(base, "untracked-reference");
    git(base, "clone", "--quiet", "--no-hardlinks", referenceRoot, reference);
    git(reference, "config", "user.email", "test@example.invalid");
    git(reference, "config", "user.name", "Fixture");
    writeFileSync(
      join(reference, ENTRY),
      `import "${specifierFrom(ENTRY, "other/untracked.mjs")}"; console.log("entry");`,
    );
    git(reference, "add", ENTRY);
    git(reference, "commit", "-qm", "entry imports a missing module");
    const executionRoot = join(base, "untracked-execution");
    git(base, "clone", "--quiet", "--no-hardlinks", reference, executionRoot);
    writeFileSync(join(executionRoot, "other", "untracked.mjs"), 'console.log("workspace");');
    const result = resolveHostedPackDirectEntry({ executionRoot, referenceRoot: reference });
    expect(result.kind).toBe("present");
    if (result.kind !== "present") return;
    try {
      const run = spawnSync(process.execPath, [result.entry], {
        encoding: "utf8",
        windowsHide: true,
      });
      expect(run.status).not.toBe(0);
      expect(run.stderr).toMatch(/ERR_MODULE_NOT_FOUND|Cannot find module/);
      expect(run.stdout).not.toContain("workspace");
    } finally {
      result.dispose();
    }
  }, 120_000);
});
