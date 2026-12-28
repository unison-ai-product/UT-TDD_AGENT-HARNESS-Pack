import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, heavyIt, it } from "./support/hook-bounds.ts";
import { consumerBefore, freshInstalls } from "./support/restructure-upgrade-assertions.ts";
import {
  type FixtureFile,
  type FixtureMutation,
  fixtureSource,
  nonRepoSource,
} from "./support/restructure-upgrade-source-fixture.ts";
import { removeTestTree } from "./support/temp-tree.ts";
import { headSnapshotRoot } from "./support/workspace-roots.ts";

// Keep dynamic loading aligned with the sister acceptance suite repair in 7d91b6521.
const moduleName = "../scripts/at-restructure-upgrade-083.mjs";
const mod = await import(moduleName);
const TABLE_DIR = "docs/governance/candidates/v4-roadmap/migration";

const PLACEMENT = "dev/docs/design/harness/L4-basic-design/repository-placement.md";

/** 現行行の 1 か所だけを変えた L4 と script の複製 (検証側)。src は snapshot のものを読む。 */
function verifierWith(rowDigest: string, from: string, to: string): string {
  const snapshot = headSnapshotRoot();
  const verifierRoot = realpathSync(mkdtempSync(join(tmpdir(), "rstup-verifier-")));
  const script = "dev/scripts/at-restructure-upgrade-083.mjs";
  const lines = readFileSync(join(snapshot, PLACEMENT), "utf8").split("\n");
  const row = lines.findIndex((line) => line.startsWith("|") && line.includes(rowDigest));
  if (!lines[row]?.includes(from)) throw new Error("current row does not hold the value to change");
  lines[row] = lines[row].replace(from, to);
  const copies = {
    [PLACEMENT]: lines.join("\n"),
    [script]: readFileSync(join(snapshot, script), "utf8").replaceAll(
      '"../../src/',
      `"${pathToFileURL(join(snapshot, "src")).href}/`,
    ),
  };
  for (const [rel, text] of Object.entries(copies)) {
    mkdirSync(dirname(join(verifierRoot, rel)), { recursive: true });
    writeFileSync(join(verifierRoot, rel), text);
  }
  return verifierRoot;
}

describe("restructure upgrade P0 precondition (#2421)", () => {
  it("§4 evidence keeps the frozen T0 identity, verified canary pins, and record lists", () => {
    const samplePin = {
      repository: "o/r",
      tag: "v0.2.0-canary.14",
      assets: [{ name: "consumer.tgz", sha256: `sha256:${"a".repeat(64)}` }],
      consumer_anchor: `sha256:${"b".repeat(64)}`,
    };
    const records = {
      before: [["docs/a.md", "644 abc"]],
      afterUpgrade: [["docs/a.md", "644 abc"]],
    };
    const evidence = mod.buildEvidence({
      rehearse: false,
      exit: 0,
      precondition: {
        ok: true,
        tablePath: "docs/governance/candidates/v4-roadmap/migration/t0.json",
        tableSha256: "c".repeat(64),
        baseCommit: "d".repeat(40),
      },
      post: { sourceSha: "e".repeat(40), c1: "f".repeat(40) },
      results: [{ origin: "canary14", exit: 0, pin: samplePin, records }],
      seconds: 12,
    });
    expect(evidence.frozenMoveTable).toEqual({
      path: "docs/governance/candidates/v4-roadmap/migration/t0.json",
      sha256: "c".repeat(64),
      baseCommit: "d".repeat(40),
    });
    expect(evidence.results[0].pin).toEqual(samplePin);
    expect(evidence.results[0].records).toEqual(records);
  });

  it("§3 旧版の内容のまま残った生成物を証跡の一覧に出す", () => {
    expect(mod.keptOldOutputs(consumerBefore().records, freshInstalls())).toEqual([
      ".codex/hooks.json",
      ".ut-tdd/harness.db",
      ".ut-tdd/state/setup.json",
    ]);
  });

  heavyIt(
    "CANDIDATE-U-RSTUP-003 / 005: launcher の改変と、その隣の利用者の file の喪失を記録の判定が落とす",
    "git",
    () => {
      const launcher = ".ut-tdd/bin/ut-tdd.mjs";
      const userFile = ".ut-tdd/bin/my-tool.mjs";
      const consumerRoot = fixtureSource(undefined, undefined, [
        {
          path: launcher,
          contents: Buffer.from('console.log("checked=23, failed=0");\n'),
          mode: "100644",
        },
        userFile,
        { path: ".claude/settings.json", contents: Buffer.from("{}\n"), mode: "100644" },
      ]);
      const put = (rel: string, contents: string) => {
        const target = join(consumerRoot, ...rel.split("/"));
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, contents);
      };
      const bundle = join(consumerRoot, ".ut-tdd", "runtime", "bundle");
      put(".ut-tdd/runtime/activation/active.json", JSON.stringify({ bundle_path: bundle }));
      put(
        ".ut-tdd/runtime/bundle/bundle-manifest.json",
        JSON.stringify({ identity: { compiled_esm_digest: "sha256:origin" } }),
      );
      try {
        const before = mod.captureState(consumerRoot, bundle, process.env);
        // launcher は起点と更新先の両方の新規導入が書く。my-tool.mjs は利用者の file。
        const installed = {
          records: new Map([...before.records].filter(([rel]) => rel === launcher)),
          texts: {},
        };
        const expectedFromFreshInstall = { origin: installed, post: installed };
        const failures = () => {
          const after = mod.captureState(consumerRoot, bundle, process.env);
          const upgraded = { ...after, esm: "sha256:post" };
          return [
            ...["canary14", "canary15"].map((origin) =>
              mod.judgeUpgrade({
                origin,
                before,
                after: upgraded,
                expectedFromFreshInstall,
                expectedEsm: "sha256:post",
              }),
            ),
            mod.judgeRollback({ before, after, expectedFromFreshInstall }),
          ].map((verdicts: Array<{ id: string; ok: boolean; detail: string }>) =>
            verdicts.filter((v) => !v.ok).map((v) => [v.id, v.detail]),
          );
        };
        const lost = (rel: string) => [
          [["003-records-kept", rel]],
          [["003-records-kept", rel]],
          [["005-records-kept", rel]],
        ];
        expect(failures()).toEqual([[], [], []]);
        const original = readFileSync(join(consumerRoot, ...launcher.split("/")), "utf8");
        put(launcher, `${original}// changed\n`);
        expect(failures()).toEqual(lost(launcher));
        put(launcher, original);
        rmSync(join(consumerRoot, ...userFile.split("/")));
        expect(failures()).toEqual(lost(userFile));
      } finally {
        removeTestTree(consumerRoot);
      }
    },
  );

  it("§4 使い捨て consumer の HOME は作業場所の下に置く", () => {
    const env = mod.isolatedEnv(join("w", "work"));
    expect([env.HOME, env.USERPROFILE]).toEqual([
      join("w", "work", "consumer-home"),
      join("w", "work", "consumer-home"),
    ]);
    expect(env.PATH ?? env.Path).toBe(process.env.PATH ?? process.env.Path);
  });

  heavyIt(
    "CANDIDATE-U-RSTUP-001: only the verifier-frozen T0 table passes after all from paths are gone",
    "git",
    () => {
      const pin = mod.readFrozenMoveTablePin(headSnapshotRoot());
      if (!pin) throw new Error("verification-side frozen move table row missing");
      const canonicalBytes = readFileSync(join(headSnapshotRoot(), ...pin.tablePath.split("/")));
      const canonical = JSON.parse(canonicalBytes.toString("utf8"));
      const movedFrom = canonical.moves.find((move: { kind: string }) => move.kind === "file").from;
      const directoryMove = canonical.moves.find((move: { kind: string }) => move.kind === "dir");
      if (!directoryMove) throw new Error("frozen move table has no directory move");
      const directoryChild = `${directoryMove.from}/head-only-child.txt`;
      const none = fixtureSource(undefined, undefined, []);
      const remaining = fixtureSource(pin.tablePath, canonicalBytes, [movedFrom]);
      const done = fixtureSource(pin.tablePath, canonicalBytes, []);
      const headOnly = fixtureSource(pin.tablePath, canonicalBytes, [directoryChild], {
        kind: "skip-worktree-remove",
        path: directoryChild,
        directory: directoryMove.from,
      });
      try {
        expect(existsSync(join(headOnly, ...directoryMove.from.split("/")))).toBe(false);
        expect(mod.checkRestructurePrecondition(none).ok).toBe(false);
        expect(mod.checkRestructurePrecondition(remaining)).toMatchObject({
          present: true,
          ok: false,
          remainingFrom: [movedFrom],
        });
        expect(mod.checkRestructurePrecondition(headOnly)).toMatchObject({
          present: true,
          ok: false,
          remainingFrom: [directoryMove.from],
        });
        expect(mod.checkRestructurePrecondition(done)).toMatchObject({ present: true, ok: true });
      } finally {
        for (const root of [none, remaining, done, headOnly]) removeTestTree(root);
      }
    },
  );

  it("CANDIDATE-U-RSTUP-013: tracked source edits stop before P0 with exit 2", async () => {
    const pin = mod.readFrozenMoveTablePin(headSnapshotRoot());
    if (!pin) throw new Error("verification-side frozen move table row missing");
    const canonicalBytes = readFileSync(join(headSnapshotRoot(), ...pin.tablePath.split("/")));
    const canonical = JSON.parse(canonicalBytes.toString("utf8"));
    const movedFrom = canonical.moves.find((move: { kind: string }) => move.kind === "file").from;
    const source = fixtureSource(pin.tablePath, canonicalBytes, [movedFrom], {
      kind: "edit",
      path: movedFrom,
      contents: "uncommitted tracked change\n",
    });
    const stagedSource = fixtureSource(pin.tablePath, canonicalBytes, [movedFrom], {
      kind: "stage-restore",
      path: movedFrom,
      stagedContents: "staged but restored in worktree\n",
      restoredContents: "x",
    });
    const workParent = mkdtempSync(join(tmpdir(), "rstup-dirty-work-"));
    const work = join(workParent, "work");
    const stagedWorkParent = mkdtempSync(join(tmpdir(), "rstup-staged-work-"));
    const stagedWork = join(stagedWorkParent, "work");
    const nonRepo = nonRepoSource(pin.tablePath, canonicalBytes, [movedFrom]);
    const nonRepoWorkParent = mkdtempSync(join(tmpdir(), "rstup-no-git-work-"));
    const nonRepoWork = join(nonRepoWorkParent, "work");
    try {
      await expect(
        mod.main(["--source-dir", source, "--work", work, "--origin", "canary14"]),
      ).resolves.toBe(2);
      expect(readdirSync(source).sort()).toContain("README.md");
      expect(existsSync(work)).toBe(false);

      await expect(
        mod.main(["--source-dir", stagedSource, "--work", stagedWork, "--origin", "canary14"]),
      ).resolves.toBe(2);
      expect(existsSync(stagedWork)).toBe(false);

      await expect(
        mod.main(["--source-dir", nonRepo, "--work", nonRepoWork, "--origin", "canary14"]),
      ).resolves.toBe(2);
      expect(existsSync(nonRepoWork)).toBe(false);
    } finally {
      removeTestTree(source);
      removeTestTree(stagedSource);
      removeTestTree(nonRepo);
      removeTestTree(workParent);
      removeTestTree(stagedWorkParent);
      removeTestTree(nonRepoWorkParent);
    }
  });

  heavyIt(
    "CANDIDATE-U-RSTUP-012: only the exact tracked old hook entries are excused from the moved sources",
    "git",
    () => {
      const pin = mod.readFrozenMoveTablePin(headSnapshotRoot());
      if (!pin) throw new Error("verification-side frozen move table row missing");
      const read = (path: string) => readFileSync(join(headSnapshotRoot(), ...path.split("/")));
      const table = read(pin.tablePath);
      const movedFrom = JSON.parse(table.toString("utf8")).moves.find(
        (move: { kind: string }) => move.kind === "file",
      ).from;
      const executable = (path: string, contents = read(path)): FixtureFile => ({
        path,
        contents,
        mode: "100755",
      });
      const [oldCommit, oldPush] = ["commit-msg", "pre-push"].map((n) => `scripts/git-hooks/${n}`);
      const [newCommit, newPush] = ["commit-msg", "pre-push"].map(
        (n) => `dev/scripts/git-hooks/${n}`,
      );
      const entries = [executable(oldCommit), executable(oldPush)];
      const targets = [executable(newCommit), executable(newPush)];
      const plain = (file: FixtureFile): FixtureFile => ({ ...file, mode: "100644" });
      const untracked = (path: string): FixtureMutation => ({
        kind: "untracked",
        path,
        contents: Buffer.from("x"),
      });
      const edited = Buffer.concat([read(oldPush), Buffer.from("#")]);
      const cases: Array<[string, string[], Array<string | FixtureFile>, FixtureMutation?]> = [
        ["正しい組", [], [...entries, ...targets]],
        [
          "移動先の directory の他 file は妨げない",
          [],
          [...entries, ...targets, "dev/scripts/git-hooks/x.ts"],
        ],
        ["別の移動元が残る", [movedFrom], [...entries, ...targets, movedFrom]],
        ["旧側の片方が無い", ["scripts"], [entries[0], ...targets]],
        ["旧側に余分な追跡 file", ["scripts"], [...entries, ...targets, "scripts/extra.ts"]],
        [
          "旧側に余分な未追跡 file",
          ["scripts"],
          [...entries, ...targets],
          untracked("scripts/git-hooks/x"),
        ],
        [
          "旧側の片方が未追跡",
          ["scripts"],
          [entries[0], ...targets],
          { kind: "untracked", path: oldPush, contents: read(oldPush) },
        ],
        [
          "旧側が hook の実装本体",
          ["scripts"],
          [entries[0], executable(oldPush, read(newPush)), ...targets],
        ],
        [
          "旧側の内容が 1 byte 違う",
          ["scripts"],
          [entries[0], executable(oldPush, edited), ...targets],
        ],
        ["旧側の mode が違う", ["scripts"], [entries[0], plain(entries[1]), ...targets]],
        ["移動先の片方が無い", ["scripts"], [...entries, targets[0]]],
        ["移動先の片方が未追跡", ["scripts"], [...entries, targets[0]], untracked(newPush)],
        [
          "移動先が symlink",
          ["scripts"],
          [
            ...entries,
            targets[0],
            { path: newPush, contents: Buffer.from("commit-msg"), mode: "120000" },
          ],
        ],
        ["移動先の mode が違う", ["scripts"], [...entries, targets[0], plain(targets[1])]],
        [
          "移動先が working tree に無い",
          ["scripts"],
          [...entries, ...targets],
          { kind: "skip-worktree-remove", path: newPush },
        ],
      ];
      for (const [name, remainingFrom, files, mutation] of cases) {
        const root = fixtureSource(pin.tablePath, table, files, mutation);
        try {
          const { ok, remainingFrom: actual } = mod.checkRestructurePrecondition(root);
          expect([name, ok, actual]).toEqual([name, remainingFrom.length === 0, remainingFrom]);
        } finally {
          removeTestTree(root);
        }
      }
    },
  );

  heavyIt(
    "CANDIDATE-U-RSTUP-011: old table alone or copied over the canonical path fails the frozen digest check",
    "git",
    () => {
      const pin = mod.readFrozenMoveTablePin(headSnapshotRoot());
      if (!pin) throw new Error("verification-side frozen move table row missing");
      const oldName = readdirSync(join(headSnapshotRoot(), TABLE_DIR)).find(
        (name) =>
          name.startsWith("issue") &&
          name.includes("-move-table-production") &&
          `${TABLE_DIR}/${name}` !== pin.tablePath,
      );
      if (!oldName) throw new Error("superseded production table fixture missing");
      const oldPath = `${TABLE_DIR}/${oldName}`;
      const oldBytes = readFileSync(join(headSnapshotRoot(), ...oldPath.split("/")));
      const oldOnly = fixtureSource(oldPath, oldBytes, []);
      const oldAtCanonicalPath = fixtureSource(pin.tablePath, oldBytes, []);
      try {
        expect(mod.checkRestructurePrecondition(oldOnly).ok).toBe(false);
        expect(mod.checkRestructurePrecondition(oldAtCanonicalPath).ok).toBe(false);
      } finally {
        for (const root of [oldOnly, oldAtCanonicalPath]) removeTestTree(root);
      }
    },
  );

  heavyIt(
    "CANDIDATE-U-RSTUP-001 (d) / 011: 現行行の base_commit だけ、digest だけが違えば exit 4 で導入を始めない",
    "git",
    () => {
      const pin = mod.readFrozenMoveTablePin(headSnapshotRoot());
      if (!pin) throw new Error("verification-side frozen move table row missing");
      const table = readFileSync(join(headSnapshotRoot(), ...pin.tablePath.split("/")));
      const source = fixtureSource(pin.tablePath, table, []);
      const workParent = mkdtempSync(join(tmpdir(), "rstup-verifier-work-"));
      const work = join(workParent, "work");
      const roots = [source, workParent];
      const check = (from: string, to: string) => {
        const verifier = verifierWith(pin.digest, from, to);
        roots.push(verifier);
        const run = spawnSync(
          "node",
          [
            join(verifier, "dev/scripts/at-restructure-upgrade-083.mjs"),
            "--source-dir",
            source,
            "--work",
            work,
          ],
          { encoding: "utf8", windowsHide: true },
        );
        const last = run.stdout.trim().split("\n").pop();
        const origins: Array<{ error: string }> = last ? JSON.parse(last).origins : [];
        return [run.status, origins.map(({ error }) => error)];
      };
      const twice = (reason: string) => [reason, reason];
      try {
        // 陽性対照: 行を変えない複製は P0 を通り、source に pin が無い入力の誤り (exit 2) まで進む。
        expect(check(pin.baseCommit, pin.baseCommit)).toEqual([2, []]);
        expect(check(pin.baseCommit, "0".repeat(40))).toEqual([
          4,
          twice("frozen source table base_commit or moves is invalid"),
        ]);
        expect(check(pin.digest, "0".repeat(64))).toEqual([
          4,
          twice("source table Git blob does not match the verification-side frozen digest"),
        ]);
        expect(existsSync(work)).toBe(false);
      } finally {
        for (const root of roots) removeTestTree(root);
      }
    },
  );
});
