import { describe, expect, it } from "vitest";
import {
  analyzeTestRepositoryIsolation,
  checkTestRepositoryIsolation,
} from "../src/doctor/analyze-test-repository-isolation.ts";
import { REPOSITORY_READ_CONTRACTS } from "../src/doctor/test-repository-isolation.ts";

describe("doctor test repository isolation", () => {
  it("U-TESTHYGIENE-013: derives mode without a ledger row and rejects live root or mixed modes", () => {
    const isolated = analyzeTestRepositoryIsolation({
      files: [{ path: "tests/new.test.ts", source: "const root = process" + ".cwd();" }],
      contracts: {},
    });
    expect(isolated.ok).toBe(true);
    const live = analyzeTestRepositoryIsolation({
      files: [
        {
          path: "tests/live.test.ts",
          source: "const root = process.cwd(); const live = process.env.INIT_CWD;",
        },
      ],
      contracts: {},
    });
    expect(live.ok).toBe(false);
    expect(live.messages).toContain(
      "test-repository-isolation - violation: forbidden-live-root-source:tests/live.test.ts",
    );
    const mixedSource = "const a = headSnapshotRoot(); check(a); const b = process.cwd();";
    const mixed = analyzeTestRepositoryIsolation({
      files: [{ path: "tests/mixed.test.ts", source: mixedSource }],
      contracts: {},
    });
    expect(mixed.ok).toBe(false);
    expect(mixed.messages).toContain(
      "test-repository-isolation - violation: mixed-mode-undeclared:tests/mixed.test.ts",
    );
    const declared = analyzeTestRepositoryIsolation({
      files: [{ path: "tests/mixed.test.ts", source: mixedSource }],
      contracts: {
        "tests/mixed.test.ts": {
          mode_calls: { head_snapshot: 1, isolated_fixture: 1 },
          reason: "the HEAD input is compared with an isolated mutation fixture",
        },
      },
    });
    expect(declared.ok).toBe(true);
  });

  it("U-TESTHYGIENE-024: classifies implicit cwd repository reads by exact count", () => {
    const result = analyzeTestRepositoryIsolation({
      files: [
        {
          path: "tests/fs.test.ts",
          source: "readFileSync('docs/governance/README.md', 'utf8');",
        },
        { path: "tests/bun.test.ts", source: "Bun.file('src/cli.ts');" },
      ],
      contracts: {
        "tests/fs.test.ts": { mode: "isolated_fixture", calls: 1, reason: "literal fs read" },
        "tests/bun.test.ts": { mode: "isolated_fixture", calls: 1, reason: "literal Bun read" },
      },
    });
    expect(result.ok).toBe(true);
  });

  it("U-TESTHYGIENE-025: counts composed paths and alternate process references as isolated reads, live root as hard violation", () => {
    const result = analyzeTestRepositoryIsolation({
      files: [
        { path: "tests/join.test.ts", source: "readFileSync(join('docs', 'README.md'));" },
        { path: "tests/resolve.test.ts", source: "readFileSync(resolve('src/cli.ts'));" },
        { path: "tests/global.test.ts", source: "globalThis.process.cwd();" },
        { path: "tests/require.test.ts", source: "require('node:process').cwd();" },
        {
          path: "tests/destructure.test.ts",
          source: "const { cwd } = process; cwd();",
        },
      ],
      contracts: {
        "tests/join.test.ts": { mode: "isolated_fixture", calls: 1, reason: "join path" },
        "tests/resolve.test.ts": { mode: "isolated_fixture", calls: 1, reason: "resolve path" },
        "tests/global.test.ts": { mode: "isolated_fixture", calls: 1, reason: "global process" },
        "tests/require.test.ts": { mode: "isolated_fixture", calls: 1, reason: "require process" },
      },
    });
    expect(result.messages).toEqual([
      "test-repository-isolation - violation: forbidden-live-root-source:tests/destructure.test.ts",
    ]);
  });

  it("U-TESTHYGIENE-029: canonicalizes read aliases and async reads, rejects bracket live-root access", () => {
    const result = analyzeTestRepositoryIsolation({
      files: [
        {
          path: "tests/import-alias.test.ts",
          source: "import { readFile as load } from 'node:fs/promises'; load('docs/README.md');",
        },
        {
          path: "tests/const-alias.test.ts",
          source: "const load = readFileSync; load('src/cli.ts');",
        },
        {
          path: "tests/destructure-read.test.ts",
          source: "const { readFileSync: load } = require('node:fs'); load('docs/README.md');",
        },
        { path: "tests/env-bracket.test.ts", source: "process.env['PWD'];" },
        { path: "tests/global-bracket.test.ts", source: "globalThis['process'].cwd();" },
      ],
      contracts: {
        "tests/import-alias.test.ts": {
          mode: "isolated_fixture",
          calls: 1,
          reason: "import alias",
        },
        "tests/const-alias.test.ts": { mode: "isolated_fixture", calls: 1, reason: "const alias" },
        "tests/destructure-read.test.ts": {
          mode: "isolated_fixture",
          calls: 1,
          reason: "destructured alias",
        },
      },
    });
    expect(result.messages).toEqual(
      expect.arrayContaining([
        "test-repository-isolation - violation: forbidden-live-root-source:tests/env-bracket.test.ts",
        "test-repository-isolation - violation: forbidden-live-root-source:tests/global-bracket.test.ts",
      ]),
    );
    expect(result.messages.filter((m) => !m.includes("forbidden-live-root-source"))).toEqual([]);
  });

  it("U-TESTHYGIENE-031: does not let a bare headSnapshotRoot decoy satisfy a contract", () => {
    const result = analyzeTestRepositoryIsolation({
      files: [{ path: "tests/decoy-root.test.ts", source: "headSnapshotRoot();" }],
      contracts: {
        "tests/decoy-root.test.ts": {
          mode: "head_snapshot",
          calls: 1,
          reason: "must be consumed",
        },
      },
    });
    expect(result.messages).toContain(
      "test-repository-isolation - violation: stale-contract:tests/decoy-root.test.ts",
    );
  });

  it("U-TESTHYGIENE-035: traces local path/read/process aliases and rejects root decoys", () => {
    const result = analyzeTestRepositoryIsolation({
      files: [
        { path: "tests/path-alias.test.ts", source: "const p='docs/README.md'; readFileSync(p);" },
        {
          path: "tests/local-alias.test.ts",
          source: "function f(){ const load=readFileSync; load('src/cli.ts'); }",
        },
        {
          path: "tests/process-alias.test.ts",
          source: "const p=require('node:process'); p.cwd();",
        },
        { path: "tests/void-root.test.ts", source: "void headSnapshotRoot();" },
        { path: "tests/unused-root.test.ts", source: "const unused=headSnapshotRoot();" },
      ],
      contracts: {
        "tests/path-alias.test.ts": { mode: "isolated_fixture", calls: 1, reason: "path alias" },
        "tests/local-alias.test.ts": { mode: "isolated_fixture", calls: 1, reason: "local alias" },
        "tests/process-alias.test.ts": {
          mode: "isolated_fixture",
          calls: 1,
          reason: "process alias",
        },
        "tests/void-root.test.ts": { mode: "head_snapshot", calls: 1, reason: "decoy" },
        "tests/unused-root.test.ts": { mode: "head_snapshot", calls: 1, reason: "decoy two" },
      },
    });
    expect(result.messages).toEqual([
      "test-repository-isolation - violation: stale-contract:tests/void-root.test.ts",
      "test-repository-isolation - violation: stale-contract:tests/unused-root.test.ts",
    ]);
  });

  it("U-TESTHYGIENE-037: separates read provenance modes and rejects derived HEAD mutation sinks", () => {
    const result = analyzeTestRepositoryIsolation({
      files: [
        {
          path: "tests/provenance.test.ts",
          source:
            "import { headSnapshotRoot as root } from '../src/test/workspace-roots'; import { writeFileSync as save } from 'node:fs'; const get=root; const base=get(); const target=join(base, 'docs/x'); save(target, 'x'); process.cwd();",
        },
        {
          path: "tests/dead-root.test.ts",
          source: "if (false) check(headSnapshotRoot());",
        },
        {
          path: "tests/mutation-sinks.test.ts",
          source:
            "import { createWriteStream as stream, truncateSync as cut } from 'node:fs'; const root=headSnapshotRoot(); const target=join(root, 'docs/x'); stream(target); cut(target); Bun.write(target, 'x');",
        },
      ],
      contracts: {
        "tests/provenance.test.ts": {
          mode_calls: { head_snapshot: 1, isolated_fixture: 1 },
          reason: "separate capabilities",
        },
        "tests/dead-root.test.ts": { mode: "head_snapshot", calls: 1, reason: "dead decoy" },
        "tests/mutation-sinks.test.ts": {
          mode: "head_snapshot",
          calls: 1,
          reason: "all supported mutation sinks reject derived HEAD paths",
        },
      },
    });
    expect(result.messages).toEqual(
      expect.arrayContaining([
        "test-repository-isolation - violation: forbidden-live-root-source:tests/provenance.test.ts",
        "test-repository-isolation - violation: forbidden-live-root-source:tests/mutation-sinks.test.ts",
        "test-repository-isolation - violation: stale-contract:tests/dead-root.test.ts",
      ]),
    );
  });

  it("U-TESTHYGIENE-038: rejects supported Node and Bun mutation destinations below HEAD", () => {
    const result = analyzeTestRepositoryIsolation({
      files: [
        {
          path: "tests/all-sinks.test.ts",
          source:
            "import { chmodSync, copyFileSync, createWriteStream, linkSync, mkdtempSync, openSync, renameSync, symlinkSync, truncateSync, utimesSync } from 'node:fs'; const root=headSnapshotRoot(); const target=join(root, 'docs/x'); createWriteStream(target); openSync(target, 'w'); truncateSync(target); chmodSync(target, 0o644); utimesSync(target, 0, 0); mkdtempSync(join(root, 'tmp-')); copyFileSync('tmp', target); linkSync('tmp', target); symlinkSync('tmp', target); renameSync(target, 'tmp'); renameSync('tmp', target); Bun.write(target, 'x'); Bun.write(Bun.file(target), 'x');",
        },
        {
          path: "tests/read-only-open.test.ts",
          source: "const root=headSnapshotRoot(); openSync(join(root, 'docs/x'), 'r');",
        },
      ],
      contracts: {
        "tests/all-sinks.test.ts": { mode: "head_snapshot", calls: 1, reason: "sink coverage" },
        "tests/read-only-open.test.ts": { mode: "head_snapshot", calls: 1, reason: "read only" },
      },
    });
    expect(result.messages).toContain(
      "test-repository-isolation - violation: forbidden-live-root-source:tests/all-sinks.test.ts",
    );
    expect(result.messages).not.toContain(
      "test-repository-isolation - violation: forbidden-live-root-source:tests/read-only-open.test.ts",
    );
  });

  it("U-TESTHYGIENE-041: rejects a symlink destination below HEAD in isolation", () => {
    const result = analyzeTestRepositoryIsolation({
      files: [
        {
          path: "tests/symlink-sink.test.ts",
          source: "const root=headSnapshotRoot(); symlinkSync('tmp', join(root, 'docs/x'));",
        },
      ],
      contracts: {
        "tests/symlink-sink.test.ts": {
          mode: "head_snapshot",
          calls: 1,
          reason: "symlink destination",
        },
      },
    });
    expect(result.messages).toContain(
      "test-repository-isolation - violation: forbidden-live-root-source:tests/symlink-sink.test.ts",
    );
  });

  it("U-TESTHYGIENE-014: rejects callsite drift and stale contracts", () => {
    const result = analyzeTestRepositoryIsolation({
      files: [
        {
          path: "tests/a.test.ts",
          source: "process" + ".cwd(); process" + ".cwd();",
        },
      ],
      contracts: {
        "tests/a.test.ts": {
          mode: "isolated_fixture",
          calls: 1,
          reason: "fixture",
        },
        "tests/stale.test.ts": {
          mode: "head_snapshot",
          calls: 1,
          reason: "fixture",
        },
      },
    });
    expect(result.ok).toBe(false);
    expect(result.messages).toEqual(
      expect.arrayContaining([
        "test-repository-isolation - violation: callsite-drift:tests/a.test.ts:isolated_fixture:expected=1:actual=2",
        "test-repository-isolation - violation: stale-contract:tests/stale.test.ts",
      ]),
    );
  });

  it("U-TESTHYGIENE-017: rejects direct root aliases that bypass snapshot cwd", () => {
    const result = analyzeTestRepositoryIsolation({
      files: [
        {
          path: "tests/dirname.test.ts",
          source: "const root = __" + "dirname;",
        },
        {
          path: "tests/meta.test.ts",
          source: "const root = import.meta." + "dirname;",
        },
        { path: "tests/element.test.ts", source: "process['" + "cwd']();" },
      ],
      contracts: {},
    });
    expect(result.messages).toEqual(
      expect.arrayContaining([
        "test-repository-isolation - violation: forbidden-live-root-source:tests/dirname.test.ts",
        "test-repository-isolation - violation: forbidden-live-root-source:tests/meta.test.ts",
        "test-repository-isolation - violation: forbidden-live-root-source:tests/element.test.ts",
      ]),
    );
  });

  it("U-TESTHYGIENE-018: AST detection rejects aliases and ignores comment or string decoys", () => {
    const result = analyzeTestRepositoryIsolation({
      files: [
        {
          path: "tests/alias.test.ts",
          source: "const get = process.cwd; get();",
        },
        {
          path: "tests/import.test.ts",
          source: "import { cwd as get } from 'node:process'; get();",
        },
        {
          path: "tests/env.test.ts",
          source: "const root = process.env.INIT_CWD;",
        },
        {
          path: "tests/decoy.test.ts",
          source: "// process.cwd()\nconst text = 'process.cwd()';",
        },
      ],
      contracts: {},
    });
    expect(result.messages).toEqual(
      expect.arrayContaining([
        "test-repository-isolation - violation: forbidden-live-root-source:tests/alias.test.ts",
        "test-repository-isolation - violation: forbidden-live-root-source:tests/import.test.ts",
        "test-repository-isolation - violation: forbidden-live-root-source:tests/env.test.ts",
      ]),
    );
    expect(result.messages).not.toContain(
      "test-repository-isolation - violation: forbidden-live-root-source:tests/decoy.test.ts",
    );
  });

  it("U-TESTHYGIENE-014: a ledger row does not exempt a live root read", () => {
    const result = analyzeTestRepositoryIsolation({
      files: [
        { path: "tests/row.test.ts", source: "process.cwd(); const x = process.env.INIT_CWD;" },
      ],
      contracts: {
        "tests/row.test.ts": { mode: "isolated_fixture", calls: 1, reason: "row with live read" },
      },
    });
    expect(result.messages).toContain(
      "test-repository-isolation - violation: forbidden-live-root-source:tests/row.test.ts",
    );
  });

  it("U-TESTHYGIENE-015: holds on the real repository and closes env alias and unclassified gaps", () => {
    expect(checkTestRepositoryIsolation(process.cwd()).ok).toBe(true);
    const reasons = Object.values(REPOSITORY_READ_CONTRACTS).map((row) => row.reason);
    expect(new Set(reasons).size).toBe(reasons.length);

    const dup = analyzeTestRepositoryIsolation({
      files: [
        { path: "tests/a.test.ts", source: "process.cwd();" },
        { path: "tests/b.test.ts", source: "process.cwd();" },
      ],
      contracts: {
        "tests/a.test.ts": { mode: "isolated_fixture", calls: 1, reason: "same sentence" },
        "tests/b.test.ts": { mode: "isolated_fixture", calls: 1, reason: "same sentence" },
      },
    });
    expect(dup.messages).toContain(
      "test-repository-isolation - violation: duplicate-reason:same sentence",
    );

    const aliasSources = [
      'const env = process.env; readFileSync(resolve(process.cwd(), env.INIT_CWD, "docs/governance/README.md"), "utf8");',
      'readFileSync(resolve(process.cwd(), process.env.INIT_CWD, "docs/governance/README.md"), "utf8");',
      "const { INIT_CWD } = process.env; process.cwd();",
      'const env = process.env; env["INIT_CWD"]; process.cwd();',
    ];
    for (const [index, source] of aliasSources.entries()) {
      const result = analyzeTestRepositoryIsolation({
        files: [{ path: `tests/alias${index}.test.ts`, source }],
        contracts: {},
      });
      expect(result.messages).toContain(
        `test-repository-isolation - violation: forbidden-live-root-source:tests/alias${index}.test.ts`,
      );
    }

    const unclassified = analyzeTestRepositoryIsolation({
      files: [
        {
          path: "tests/u.test.ts",
          source: "readFileSync(resolve(process.cwd(), 'a.txt')); readFileSync(unknownPath);",
        },
      ],
      contracts: {},
    });
    expect(unclassified.ok).toBe(false);
    expect(unclassified.messages).toContain(
      "test-repository-isolation - violation: unclassified-read:tests/u.test.ts",
    );

    const empty = analyzeTestRepositoryIsolation({
      files: [{ path: "tests/none.test.ts", source: "const x = 1;" }],
      contracts: {},
    });
    expect(empty.ok).toBe(false);
  });

  it("U-TESTHYGIENE-015: detects each sink kind with exact mode counts", () => {
    const files = [
      {
        path: "tests/sinks.test.ts",
        source:
          "import { readFileSync as r } from 'node:fs'; import { join } from 'node:path'; import { headSnapshotRoot as h } from '../x'; const { readdirSync: ls } = fs; r(join('docs', 'a')); ls('src/lib'); const base = h(); check(base); if (false) check(h()); process.cwd();",
      },
    ];
    const result = analyzeTestRepositoryIsolation({
      files,
      contracts: {
        "tests/sinks.test.ts": {
          mode_calls: { head_snapshot: 1, isolated_fixture: 3 },
          reason: "one fixture per sink kind",
        },
      },
    });
    expect(result.messages).toEqual([expect.stringContaining("test-repository-isolation - OK")]);
  });
});
