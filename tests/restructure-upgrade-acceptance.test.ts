/**
 * issue #2421: CANDIDATE-U-RSTUP-001 / 006 と判定の関数 (003 の判定部分)。
 * 契約: docs/design/harness/L6-function-design/restructure-upgrade-acceptance.md、
 * docs/test-design/harness/L7-restructure-upgrade-acceptance-test-design.md。
 * 期待値は literal で持つ。実際の版上げと rollback (002〜005) は script 自身の実行で確かめる。
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "./support/hook-bounds.ts";
import { removeTestTree } from "./support/temp-tree.ts";
import { headSnapshotRoot } from "./support/workspace-roots.ts";

const moduleName = "../scripts/at-restructure-upgrade-083.mjs";
const mod = await import(moduleName);
const TABLE_DIR = "docs/governance/candidates/v4-roadmap/migration";

function fixtureSource(tableMoves: Array<{ from: string }> | null, existing: string[]): string {
  const root = mkdtempSync(join(tmpdir(), "rstup-src-"));
  mkdirSync(join(root, TABLE_DIR), { recursive: true });
  if (tableMoves) {
    writeFileSync(
      join(root, TABLE_DIR, "issue2196-move-table-production-test.json"),
      JSON.stringify({ schema_version: 1, base_commit: "x", moves: tableMoves }),
    );
  }
  for (const rel of existing) {
    mkdirSync(join(root, rel, ".."), { recursive: true });
    writeFileSync(join(root, rel), "x");
  }
  return root;
}

function runUpgradeScript(source: string, work: string) {
  return spawnSync(
    "node",
    [
      join(headSnapshotRoot(), "scripts/at-restructure-upgrade-083.mjs"),
      "--source-dir",
      source,
      "--work",
      work,
    ],
    { encoding: "utf8", windowsHide: true },
  );
}

describe("restructure upgrade acceptance (#2421)", () => {
  it("CANDIDATE-U-RSTUP-001: P0 は表が無い、または移動元が残る source を通さない", () => {
    const none = fixtureSource(null, []);
    const remaining = fixtureSource([{ from: "docs/templates/old.md" }], ["docs/templates/old.md"]);
    const done = fixtureSource([{ from: "docs/templates/old.md" }], []);
    try {
      expect(mod.checkRestructurePrecondition(none)).toMatchObject({ present: false, ok: false });
      expect(mod.checkRestructurePrecondition(remaining)).toMatchObject({
        present: true,
        ok: false,
        remainingFrom: ["docs/templates/old.md"],
      });
      expect(mod.checkRestructurePrecondition(done)).toMatchObject({ present: true, ok: true });
    } finally {
      for (const r of [none, remaining, done]) removeTestTree(r);
    }
  });

  it("CANDIDATE-U-RSTUP-008: pin の形が不正、または digest 不一致なら disk に書かずに止まる", async () => {
    const good = Buffer.from("asset-bytes");
    const digest = `sha256:${createHash("sha256").update(good).digest("hex")}`;
    const basePin = {
      repository: "o/r",
      tag: "v0.2.0-canary.14",
      assets: [{ name: "a.tgz", sha256: digest }],
    };
    const respond = (bytes: Buffer) => async () => ({ ok: true, arrayBuffer: async () => bytes });
    const prepare = (pin: unknown, fetchImpl = respond(good)) => {
      const root = mkdtempSync(join(tmpdir(), "rstup-pin-"));
      const pinPath = join(root, "pin.json");
      writeFileSync(pinPath, JSON.stringify(pin));
      const dir = join(root, "origin");
      return { root, dir, run: () => mod.fetchOrigin(pinPath, dir, () => {}, fetchImpl) };
    };
    const roots: string[] = [];
    try {
      const ok = prepare(basePin);
      roots.push(ok.root);
      await expect(ok.run()).resolves.toMatchObject({ tag: basePin.tag });
      expect(readdirSync(ok.dir)).toEqual(["a.tgz"]);

      const mismatch = prepare(basePin, respond(Buffer.from("tampered")));
      roots.push(mismatch.root);
      await expect(mismatch.run()).rejects.toMatchObject({ code: mod.EXIT.PIN });
      expect(readdirSync(mismatch.dir)).toEqual([]);

      const invalid = [
        { ...basePin, repository: "o/r/../x" },
        { ...basePin, tag: "v1/../../x" },
        { ...basePin, assets: [{ name: "../evil", sha256: digest }] },
        { ...basePin, assets: [{ name: "a/b", sha256: digest }] },
        { ...basePin, assets: [{ name: "a..b", sha256: digest }] },
        { ...basePin, assets: [{ name: "a.tgz", sha256: "sha256:zz" }] },
      ];
      for (const pin of invalid) {
        const bad = prepare(pin);
        roots.push(bad.root);
        await expect(bad.run()).rejects.toMatchObject({ code: mod.EXIT.INPUT });
        expect(existsSync(bad.dir)).toBe(false);
      }
    } finally {
      for (const r of roots) removeTestTree(r);
    }
  });

  it("CANDIDATE-U-RSTUP-007: 再編前の source は起点によらず exit 4 で、work を作らない", () => {
    const source = fixtureSource(null, []);
    const work = join(tmpdir(), `rstup-work-${process.pid}-${Date.now()}`);
    try {
      const run = runUpgradeScript(source, work);
      expect(run.status).toBe(4);
      const out = JSON.parse(run.stdout.trim().split("\n").pop() ?? "{}");
      expect(out.acceptance).toBe(false);
      expect(out.origins.map((o: { origin: string; exit: number }) => [o.origin, o.exit])).toEqual([
        ["canary14", 4],
        ["canary15", 4],
      ]);
      expect(
        spawnSync("node", [
          "-e",
          `process.exit(require('fs').existsSync(${JSON.stringify(work)})?1:0)`,
        ]).status,
      ).toBe(0);
    } finally {
      removeTestTree(source);
    }
  });

  it("CANDIDATE-U-RSTUP-007b: 既存の work は P0 が未達でも入力エラー exit 2 になる", () => {
    const source = fixtureSource(null, []);
    const work = mkdtempSync(join(tmpdir(), "rstup-existing-work-"));
    try {
      const run = runUpgradeScript(source, work);
      expect(run.status).toBe(2);
    } finally {
      removeTestTree(source);
      removeTestTree(work);
    }
  });

  it("CANDIDATE-U-RSTUP-006: 2 起点の両方が 0 のときだけ全体が 0", () => {
    expect(mod.combineOrigins([{ exit: 0 }, { exit: 0 }])).toBe(0);
    expect(mod.combineOrigins([{ exit: 0 }, { exit: 1 }])).toBe(1);
    expect(mod.combineOrigins([{ exit: 1 }, { exit: 0 }])).toBe(1);
    expect(mod.combineOrigins([{ exit: 0 }, { exit: 4 }])).toBe(4);
    expect(mod.combineOrigins([])).toBe(2);
  });

  // State of a consumer as the judges see it (captureState の形)。否定は、この値を 1 か所ずつ壊して与える。
  const baseState = (over: Record<string, unknown> = {}) => ({
    records: new Map([
      ["docs/a.md", "644 aa"],
      ["docs/b.md", "644 bb"],
    ]),
    settings: {
      acceptanceSeed: "kept",
      permissions: { allow: ["a"] },
      hooks: { PreToolUse: [{ matcher: "Edit", hooks: [{ command: "old" }] }] },
    },
    settingsText: '{"acceptanceSeed":"kept"}',
    esm: "sha256:origin",
    status: 0,
    smoke: { exit: 0, checked: 23, failed: 0 },
    bundle: new Map([["bundle-manifest.json", "644 cc"]]),
    head: "h1",
    ...over,
  });
  const failedIds = (verdicts: Array<{ id: string; ok: boolean }>) =>
    verdicts.filter((v) => !v.ok).map((v) => v.id);
  const upgrade = (
    origin: string,
    over: Record<string, unknown>,
    extra: Record<string, unknown> = {},
  ) =>
    failedIds(
      mod.judgeUpgrade({
        origin,
        before: baseState(),
        after: baseState({ esm: "sha256:post", ...over }),
        expectedEsm: "sha256:post",
        ...extra,
      }),
    );
  const rollback = (over: Record<string, unknown>) =>
    failedIds(mod.judgeRollback({ before: baseState(), after: baseState(over) }));

  it("CANDIDATE-U-RSTUP-003: 版上げの判定は記録と設定の欠落を捕まえる (n1〜n6) と陽性対照", () => {
    // 陽性対照: 記録の追加、canary.14 起点での guard 登録の移行は通る。
    const records = baseState().records;
    expect(
      upgrade("canary15", { records: new Map([...records, ["docs/c.md", "644 cc"]]) }),
    ).toEqual([]);
    const guardMigrated = {
      acceptanceSeed: "kept",
      permissions: { allow: ["a"] },
      hooks: { PreToolUse: [{ matcher: "Edit", hooks: [{ command: "new" }] }] },
    };
    expect(upgrade("canary14", { settings: guardMigrated })).toEqual([]);
    // n1 削除、n2 1 byte 違い、n3 mode 違い
    expect(upgrade("canary15", { records: new Map([["docs/a.md", "644 aa"]]) })).toEqual([
      "003-records-kept",
    ]);
    expect(
      upgrade("canary15", {
        records: new Map([
          ["docs/a.md", "644 aa"],
          ["docs/b.md", "644 bX"],
        ]),
      }),
    ).toEqual(["003-records-kept"]);
    expect(
      upgrade("canary15", {
        records: new Map([
          ["docs/a.md", "644 aa"],
          ["docs/b.md", "600 bb"],
        ]),
      }),
    ).toEqual(["003-records-kept"]);
    // n4 利用者の key の消失、n5 許可外の key の変更、n6 canary.15 起点での hook 登録の変更
    const base = baseState().settings;
    expect(
      upgrade("canary14", { settings: { ...guardMigrated, acceptanceSeed: undefined } }),
    ).toEqual(["003-settings-kept"]);
    expect(
      upgrade("canary14", { settings: { ...guardMigrated, permissions: { allow: [] } } }),
    ).toEqual(["003-settings-kept"]);
    expect(upgrade("canary15", { settings: guardMigrated })).toEqual(["003-settings-kept"]);
    expect(base.acceptanceSeed).toBe("kept");
  });

  it("CANDIDATE-U-RSTUP-004: 版上げの判定は起点のまま・smoke 不足・bundle 改変・HEAD の変化を捕まえる (n1〜n6)", () => {
    expect(upgrade("canary15", { esm: "sha256:origin" })).toEqual(["004-active-is-post"]);
    // 起点とも期待 digest とも違う別 release は成功にしない
    expect(upgrade("canary15", { esm: "sha256:unrelated-release" })).toEqual([
      "004-active-is-post",
    ]);
    expect(upgrade("canary15", {}, { expectedEsm: undefined })).toEqual(["004-active-is-post"]);
    expect(upgrade("canary15", { smoke: { exit: 0, checked: 23, failed: 1 } })).toEqual([
      "004-post-works",
    ]);
    expect(upgrade("canary15", { smoke: { exit: 0, checked: 22, failed: 0 } })).toEqual([
      "004-post-works",
    ]);
    expect(upgrade("canary15", { status: 1 })).toEqual(["004-post-works"]);
    expect(
      upgrade("canary15", {}, { originBundleAfter: new Map([["bundle-manifest.json", "644 XX"]]) }),
    ).toEqual(["004-origin-bundle-kept"]);
    expect(upgrade("canary15", {}, { originBundleAfter: new Map() })).toEqual([
      "004-origin-bundle-kept",
    ]);
    expect(upgrade("canary15", { head: "h2" })).toEqual(["004-in-place"]);
    expect(upgrade("canary15", {})).toEqual([]);
  });

  it("CANDIDATE-U-RSTUP-005: rollback の判定は戻りの不一致を捕まえる (n1〜n6) と陽性対照", () => {
    expect(rollback({})).toEqual([]);
    expect(rollback({ esm: "sha256:post" })).toEqual(["005-active-is-origin"]);
    expect(rollback({ settingsText: '{"acceptanceSeed":"kept" }' })).toEqual(["005-settings-cmp"]);
    expect(rollback({ records: new Map([["docs/a.md", "644 aa"]]) })).toEqual(["005-records-kept"]);
    expect(
      rollback({
        records: new Map([
          ["docs/a.md", "644 aa"],
          ["docs/b.md", "644 XX"],
        ]),
      }),
    ).toEqual(["005-records-kept"]);
    expect(rollback({ smoke: { exit: 0, checked: 22, failed: 0 } })).toEqual([
      "005-origin-works-again",
    ]);
    expect(rollback({ smoke: { exit: 0, checked: 23, failed: 1 } })).toEqual([
      "005-origin-works-again",
    ]);
    expect(rollback({ status: 1 })).toEqual(["005-origin-works-again"]);
  });
});
