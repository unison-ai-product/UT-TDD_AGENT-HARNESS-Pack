import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  analyzeTestRepositoryIsolation,
  checkTestRepositoryIsolation,
} from "../src/doctor/analyze-test-repository-isolation.ts";
import { REPOSITORY_READ_CONTRACTS } from "../src/doctor/test-repository-isolation.ts";

// 1 回だけ読む file の台帳の行。path は再編の変換が書き換えるため、行ごとの literal のまま残す。
const isolatedRead = (reason: string) => ({ mode: "isolated_fixture" as const, calls: 1, reason });
const headRead = (reason: string) => ({ mode: "head_snapshot" as const, calls: 1, reason });

describe("doctor test repository isolation", () => {
  it("U-TESTHYGIENE-013: derives mode without a ledger row and rejects live root or mixed modes", () => {
    const isolated = analyzeTestRepositoryIsolation({
      files: [{ path: "dev/tests/new.test.ts", source: "const root = process" + ".cwd();" }],
      contracts: {},
    });
    expect(isolated.ok).toBe(true);
    const live = analyzeTestRepositoryIsolation({
      files: [
        {
          path: "dev/tests/live.test.ts",
          source: "const root = process.cwd(); const live = process.env.INIT_CWD;",
        },
      ],
      contracts: {},
    });
    expect(live.ok).toBe(false);
    expect(live.messages).toContain(
      "test-repository-isolation - violation: forbidden-live-root-source:dev/tests/live.test.ts",
    );
    const mixedSource = "const a = headSnapshotRoot(); check(a); const b = process.cwd();";
    const mixed = analyzeTestRepositoryIsolation({
      files: [{ path: "dev/tests/mixed.test.ts", source: mixedSource }],
      contracts: {},
    });
    expect(mixed.ok).toBe(false);
    expect(mixed.messages).toContain(
      "test-repository-isolation - violation: mixed-mode-undeclared:dev/tests/mixed.test.ts",
    );
    const declared = analyzeTestRepositoryIsolation({
      files: [{ path: "dev/tests/mixed.test.ts", source: mixedSource }],
      contracts: {
        "dev/tests/mixed.test.ts": {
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
          path: "dev/tests/fs.test.ts",
          source: "readFileSync('dev/docs/governance/README.md', 'utf8');",
        },
        { path: "dev/tests/bun.test.ts", source: "Bun.file('src/cli.ts');" },
      ],
      contracts: {
        "dev/tests/fs.test.ts": isolatedRead("literal fs read"),
        "dev/tests/bun.test.ts": isolatedRead("literal Bun read"),
      },
    });
    expect(result.ok).toBe(true);
    // #2237: 移動後の新配置 (dev/・product/) の読み取りも repository read として数える。
    const moved = analyzeTestRepositoryIsolation({
      files: [
        {
          path: "dev/tests/fs.test.ts",
          source:
            "readFileSync('dev/docs/governance/README.md', 'utf8'); readFileSync('product/parts/templates/README.md', 'utf8');",
        },
      ],
      contracts: {
        "dev/tests/fs.test.ts": { mode: "isolated_fixture", calls: 2, reason: "moved layout read" },
      },
    });
    expect(moved.ok).toBe(true);
    const movedUncounted = analyzeTestRepositoryIsolation({
      files: [
        { path: "dev/tests/only.test.ts", source: "readFileSync('dev/src/cli.ts', 'utf8');" },
      ],
      contracts: {},
    });
    expect(movedUncounted.ok).toBe(true);
  });

  it("U-TESTHYGIENE-025: counts composed paths and alternate process references as isolated reads, live root as hard violation", () => {
    const result = analyzeTestRepositoryIsolation({
      files: [
        { path: "dev/tests/join.test.ts", source: "readFileSync(join('docs', 'README.md'));" },
        { path: "dev/tests/resolve.test.ts", source: "readFileSync(resolve('src/cli.ts'));" },
        { path: "dev/tests/global.test.ts", source: "globalThis.process.cwd();" },
        { path: "dev/tests/require.test.ts", source: "require('node:process').cwd();" },
        {
          path: "dev/tests/destructure.test.ts",
          source: "const { cwd } = process; cwd();",
        },
      ],
      contracts: {
        "dev/tests/join.test.ts": isolatedRead("join path"),
        "dev/tests/resolve.test.ts": isolatedRead("resolve path"),
        "dev/tests/global.test.ts": isolatedRead("global process"),
        "dev/tests/require.test.ts": isolatedRead("require process"),
      },
    });
    expect(result.messages).toEqual([
      "test-repository-isolation - violation: forbidden-live-root-source:dev/tests/destructure.test.ts",
    ]);
  });

  it("U-TESTHYGIENE-029: canonicalizes read aliases and async reads, rejects bracket live-root access", () => {
    const result = analyzeTestRepositoryIsolation({
      files: [
        {
          path: "dev/tests/import-alias.test.ts",
          source: "import { readFile as load } from 'node:fs/promises'; load('docs/README.md');",
        },
        {
          path: "dev/tests/const-alias.test.ts",
          source: "const load = readFileSync; load('src/cli.ts');",
        },
        {
          path: "dev/tests/destructure-read.test.ts",
          source: "const { readFileSync: load } = require('node:fs'); load('docs/README.md');",
        },
        { path: "dev/tests/env-bracket.test.ts", source: "process.env['PWD'];" },
        { path: "dev/tests/global-bracket.test.ts", source: "globalThis['process'].cwd();" },
      ],
      contracts: {
        "dev/tests/import-alias.test.ts": isolatedRead("import alias"),
        "dev/tests/const-alias.test.ts": isolatedRead("const alias"),
        "dev/tests/destructure-read.test.ts": isolatedRead("destructured alias"),
      },
    });
    expect(result.messages).toEqual(
      expect.arrayContaining([
        "test-repository-isolation - violation: forbidden-live-root-source:dev/tests/env-bracket.test.ts",
        "test-repository-isolation - violation: forbidden-live-root-source:dev/tests/global-bracket.test.ts",
      ]),
    );
    expect(result.messages.filter((m) => !m.includes("forbidden-live-root-source"))).toEqual([]);
  });

  it("U-TESTHYGIENE-031: does not let a bare headSnapshotRoot decoy satisfy a contract", () => {
    const result = analyzeTestRepositoryIsolation({
      files: [{ path: "dev/tests/decoy-root.test.ts", source: "headSnapshotRoot();" }],
      contracts: {
        "dev/tests/decoy-root.test.ts": headRead("must be consumed"),
      },
    });
    expect(result.messages).toContain(
      "test-repository-isolation - violation: stale-contract:dev/tests/decoy-root.test.ts",
    );
  });

  it("U-TESTHYGIENE-035: traces local path/read/process aliases and rejects root decoys", () => {
    const result = analyzeTestRepositoryIsolation({
      files: [
        {
          path: "dev/tests/path-alias.test.ts",
          source: "const p='docs/README.md'; readFileSync(p);",
        },
        {
          path: "dev/tests/local-alias.test.ts",
          source: "function f(){ const load=readFileSync; load('src/cli.ts'); }",
        },
        {
          path: "dev/tests/process-alias.test.ts",
          source: "const p=require('node:process'); p.cwd();",
        },
        { path: "dev/tests/void-root.test.ts", source: "void headSnapshotRoot();" },
        { path: "dev/tests/unused-root.test.ts", source: "const unused=headSnapshotRoot();" },
      ],
      contracts: {
        "dev/tests/path-alias.test.ts": isolatedRead("path alias"),
        "dev/tests/local-alias.test.ts": isolatedRead("local alias"),
        "dev/tests/process-alias.test.ts": isolatedRead("process alias"),
        "dev/tests/void-root.test.ts": headRead("decoy"),
        "dev/tests/unused-root.test.ts": headRead("decoy two"),
      },
    });
    expect(result.messages).toEqual([
      "test-repository-isolation - violation: stale-contract:dev/tests/void-root.test.ts",
      "test-repository-isolation - violation: stale-contract:dev/tests/unused-root.test.ts",
    ]);
  });

  it("U-TESTHYGIENE-037: separates read provenance modes and rejects derived HEAD mutation sinks", () => {
    const result = analyzeTestRepositoryIsolation({
      files: [
        {
          path: "dev/tests/provenance.test.ts",
          source:
            "import { headSnapshotRoot as root } from '../src/test/workspace-roots'; import { writeFileSync as save } from 'node:fs'; const get=root; const base=get(); const target=join(base, 'docs/x'); save(target, 'x'); process.cwd();",
        },
        {
          path: "dev/tests/dead-root.test.ts",
          source: "if (false) check(headSnapshotRoot());",
        },
        {
          path: "dev/tests/mutation-sinks.test.ts",
          source:
            "import { createWriteStream as stream, truncateSync as cut } from 'node:fs'; const root=headSnapshotRoot(); const target=join(root, 'docs/x'); stream(target); cut(target); Bun.write(target, 'x');",
        },
      ],
      contracts: {
        "dev/tests/provenance.test.ts": {
          mode_calls: { head_snapshot: 1, isolated_fixture: 1 },
          reason: "separate capabilities",
        },
        "dev/tests/dead-root.test.ts": headRead("dead decoy"),
        "dev/tests/mutation-sinks.test.ts": headRead(
          "all supported mutation sinks reject derived HEAD paths",
        ),
      },
    });
    expect(result.messages).toEqual(
      expect.arrayContaining([
        "test-repository-isolation - violation: forbidden-live-root-source:dev/tests/provenance.test.ts",
        "test-repository-isolation - violation: forbidden-live-root-source:dev/tests/mutation-sinks.test.ts",
        "test-repository-isolation - violation: stale-contract:dev/tests/dead-root.test.ts",
      ]),
    );
  });

  it("U-TESTHYGIENE-038: rejects supported Node and Bun mutation destinations below HEAD", () => {
    const result = analyzeTestRepositoryIsolation({
      files: [
        {
          path: "dev/tests/all-sinks.test.ts",
          source:
            "import { chmodSync, copyFileSync, createWriteStream, linkSync, mkdtempSync, openSync, renameSync, symlinkSync, truncateSync, utimesSync } from 'node:fs'; const root=headSnapshotRoot(); const target=join(root, 'docs/x'); createWriteStream(target); openSync(target, 'w'); truncateSync(target); chmodSync(target, 0o644); utimesSync(target, 0, 0); mkdtempSync(join(root, 'tmp-')); copyFileSync('tmp', target); linkSync('tmp', target); symlinkSync('tmp', target); renameSync(target, 'tmp'); renameSync('tmp', target); Bun.write(target, 'x'); Bun.write(Bun.file(target), 'x');",
        },
        {
          path: "dev/tests/read-only-open.test.ts",
          source: "const root=headSnapshotRoot(); openSync(join(root, 'docs/x'), 'r');",
        },
      ],
      contracts: {
        "dev/tests/all-sinks.test.ts": headRead("sink coverage"),
        "dev/tests/read-only-open.test.ts": headRead("read only"),
      },
    });
    expect(result.messages).toContain(
      "test-repository-isolation - violation: forbidden-live-root-source:dev/tests/all-sinks.test.ts",
    );
    expect(result.messages).not.toContain(
      "test-repository-isolation - violation: forbidden-live-root-source:dev/tests/read-only-open.test.ts",
    );
  });

  it("U-TESTHYGIENE-041: rejects a symlink destination below HEAD in isolation", () => {
    const result = analyzeTestRepositoryIsolation({
      files: [
        {
          path: "dev/tests/symlink-sink.test.ts",
          source: "const root=headSnapshotRoot(); symlinkSync('tmp', join(root, 'docs/x'));",
        },
      ],
      contracts: {
        "dev/tests/symlink-sink.test.ts": headRead("symlink destination"),
      },
    });
    expect(result.messages).toContain(
      "test-repository-isolation - violation: forbidden-live-root-source:dev/tests/symlink-sink.test.ts",
    );
  });

  it("U-TESTHYGIENE-014: rejects callsite drift and stale contracts", () => {
    const result = analyzeTestRepositoryIsolation({
      files: [
        {
          path: "dev/tests/a.test.ts",
          source: "process" + ".cwd(); process" + ".cwd();",
        },
      ],
      contracts: {
        "dev/tests/a.test.ts": isolatedRead("fixture"),
        "dev/tests/stale.test.ts": headRead("fixture"),
      },
    });
    expect(result.ok).toBe(false);
    expect(result.messages).toEqual(
      expect.arrayContaining([
        "test-repository-isolation - violation: callsite-drift:dev/tests/a.test.ts:isolated_fixture:expected=1:actual=2",
        "test-repository-isolation - violation: stale-contract:dev/tests/stale.test.ts",
      ]),
    );
  });

  it("U-TESTHYGIENE-017: rejects direct root aliases that bypass snapshot cwd", () => {
    const result = analyzeTestRepositoryIsolation({
      files: [
        {
          path: "dev/tests/dirname.test.ts",
          source: "const root = __" + "dirname;",
        },
        {
          path: "dev/tests/meta.test.ts",
          source: "const root = import.meta." + "dirname;",
        },
        { path: "dev/tests/element.test.ts", source: "process['" + "cwd']();" },
      ],
      contracts: {},
    });
    expect(result.messages).toEqual(
      expect.arrayContaining([
        "test-repository-isolation - violation: forbidden-live-root-source:dev/tests/dirname.test.ts",
        "test-repository-isolation - violation: forbidden-live-root-source:dev/tests/meta.test.ts",
        "test-repository-isolation - violation: forbidden-live-root-source:dev/tests/element.test.ts",
      ]),
    );
  });

  it("U-TESTHYGIENE-018: AST detection rejects aliases and ignores comment or string decoys", () => {
    const result = analyzeTestRepositoryIsolation({
      files: [
        {
          path: "dev/tests/alias.test.ts",
          source: "const get = process.cwd; get();",
        },
        {
          path: "dev/tests/import.test.ts",
          source: "import { cwd as get } from 'node:process'; get();",
        },
        {
          path: "dev/tests/env.test.ts",
          source: "const root = process.env.INIT_CWD;",
        },
        {
          path: "dev/tests/decoy.test.ts",
          source: "// process.cwd()\nconst text = 'process.cwd()';",
        },
      ],
      contracts: {},
    });
    expect(result.messages).toEqual(
      expect.arrayContaining([
        "test-repository-isolation - violation: forbidden-live-root-source:dev/tests/alias.test.ts",
        "test-repository-isolation - violation: forbidden-live-root-source:dev/tests/import.test.ts",
        "test-repository-isolation - violation: forbidden-live-root-source:dev/tests/env.test.ts",
      ]),
    );
    expect(result.messages).not.toContain(
      "test-repository-isolation - violation: forbidden-live-root-source:dev/tests/decoy.test.ts",
    );
  });

  it("U-TESTHYGIENE-014: a ledger row does not exempt a live root read", () => {
    const result = analyzeTestRepositoryIsolation({
      files: [
        { path: "dev/tests/row.test.ts", source: "process.cwd(); const x = process.env.INIT_CWD;" },
      ],
      contracts: {
        "dev/tests/row.test.ts": isolatedRead("row with live read"),
      },
    });
    expect(result.messages).toContain(
      "test-repository-isolation - violation: forbidden-live-root-source:dev/tests/row.test.ts",
    );
  });

  it("U-TESTHYGIENE-015: holds on the real repository and closes env alias and unclassified gaps", () => {
    expect(checkTestRepositoryIsolation(process.cwd()).ok).toBe(true);
    const reasons = Object.values(REPOSITORY_READ_CONTRACTS).map((row) => row.reason);
    expect(new Set(reasons).size).toBe(reasons.length);

    const dup = analyzeTestRepositoryIsolation({
      files: [
        { path: "dev/tests/a.test.ts", source: "process.cwd();" },
        { path: "dev/tests/b.test.ts", source: "process.cwd();" },
      ],
      contracts: {
        "dev/tests/a.test.ts": isolatedRead("same sentence"),
        "dev/tests/b.test.ts": isolatedRead("same sentence"),
      },
    });
    expect(dup.messages).toContain(
      "test-repository-isolation - violation: duplicate-reason:same sentence",
    );

    const aliasSources = [
      'const env = process.env; readFileSync(resolve(process.cwd(), env.INIT_CWD, "dev/docs/governance/README.md"), "utf8");',
      'readFileSync(resolve(process.cwd(), process.env.INIT_CWD, "dev/docs/governance/README.md"), "utf8");',
      "const { INIT_CWD } = process.env; process.cwd();",
      'const env = process.env; env["INIT_CWD"]; process.cwd();',
    ];
    for (const [index, source] of aliasSources.entries()) {
      const result = analyzeTestRepositoryIsolation({
        files: [{ path: `dev/tests/alias${index}.test.ts`, source }],
        contracts: {},
      });
      expect(result.messages).toContain(
        `test-repository-isolation - violation: forbidden-live-root-source:dev/tests/alias${index}.test.ts`,
      );
    }

    const unclassified = analyzeTestRepositoryIsolation({
      files: [
        {
          path: "dev/tests/u.test.ts",
          source: "readFileSync(resolve(process.cwd(), 'a.txt')); readFileSync(unknownPath);",
        },
      ],
      contracts: {},
    });
    expect(unclassified.ok).toBe(false);
    expect(unclassified.messages).toContain(
      "test-repository-isolation - violation: unclassified-read:dev/tests/u.test.ts",
    );

    const empty = analyzeTestRepositoryIsolation({
      files: [{ path: "dev/tests/none.test.ts", source: "const x = 1;" }],
      contracts: {},
    });
    expect(empty.ok).toBe(false);
  });

  it("U-TESTHYGIENE-015: scans dev/tests first when the moved layout exists", () => {
    const root = mkdtempSync(join(tmpdir(), "ut-tdd-triso-layout-"));
    try {
      mkdirSync(join(root, "tests"), { recursive: true });
      writeFileSync(
        join(root, "tests", "old.test.ts"),
        "const root = process.cwd(); const live = process.env.INIT_CWD;\n",
      );
      // 旧配置だけなら dev/tests/ を走査する。台帳の stale 行は新旧どちらの path でも出うるので、走査結果の行で見る。
      // 期待値の path は、再編の変換が書き換えないよう断片の結合で作る。
      const violation = "test-repository-isolation - violation: forbidden-live-root-source:";
      expect(checkTestRepositoryIsolation(root).messages).toContain(
        `${violation}${["tests", "old.test.ts"].join("/")}`,
      );
      mkdirSync(join(root, "dev", "tests"), { recursive: true });
      writeFileSync(
        join(root, "dev", "tests", "live.test.ts"),
        "const root = process.cwd(); const live = process.env.INIT_CWD;\n",
      );
      expect(checkTestRepositoryIsolation(root).messages).toContain(
        "test-repository-isolation - violation: forbidden-live-root-source:dev/tests/live.test.ts",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("U-TESTHYGIENE-015: detects each sink kind with exact mode counts", () => {
    const files = [
      {
        path: "dev/tests/sinks.test.ts",
        source:
          "import { readFileSync as r } from 'node:fs'; import { join } from 'node:path'; import { headSnapshotRoot as h } from '../x'; const { readdirSync: ls } = fs; r(join('docs', 'a')); ls('src/lib'); const base = h(); check(base); if (false) check(h()); process.cwd();",
      },
    ];
    const result = analyzeTestRepositoryIsolation({
      files,
      contracts: {
        "dev/tests/sinks.test.ts": {
          mode_calls: { head_snapshot: 1, isolated_fixture: 3 },
          reason: "one fixture per sink kind",
        },
      },
    });
    expect(result.messages).toEqual([expect.stringContaining("test-repository-isolation - OK")]);
  });
});
