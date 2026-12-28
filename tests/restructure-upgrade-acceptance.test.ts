/**
 * issue #2421: CANDIDATE-U-RSTUP-001 / 006 と判定の関数 (003 の判定部分)。
 * 契約: dev/docs/design/harness/L6-function-design/restructure-upgrade-acceptance.md、
 * dev/docs/test-design/harness/L7-unit/L7-restructure-upgrade-acceptance-test-design.md。
 * 期待値は literal で持つ。実際の版上げと rollback (002〜005) は script 自身の実行で確かめる。
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "./support/hook-bounds.ts";
import {
  changeFirstGuard,
  consumerBefore,
  consumerUpgraded,
  currentGuardSettings,
  type FreshInstall,
  freshInstalls,
  type GuardSettings,
  priorGuardSettings,
  RECORD_DAMAGES,
} from "./support/restructure-upgrade-assertions.ts";
import { emptyFileSource } from "./support/restructure-upgrade-source-fixture.ts";
import { removeTestTree } from "./support/temp-tree.ts";
import { headSnapshotRoot } from "./support/workspace-roots.ts";

const moduleName = "../scripts/at-restructure-upgrade-083.mjs";
const mod = await import(moduleName);
const { hookTimeoutSeconds } = await import("../src/lint/project-hook.ts");

// 実行する script は 1 本なので、execution snapshot の読み取りはここ 1 箇所に集める。
const upgradeScriptPath = () =>
  join(headSnapshotRoot(), "dev/scripts/at-restructure-upgrade-083.mjs");

function runUpgradeScript(source: string, work: string, origin?: string) {
  return spawnSync(
    "node",
    [
      upgradeScriptPath(),
      "--source-dir",
      source,
      "--work",
      work,
      ...(origin ? ["--origin", origin] : []),
    ],
    { encoding: "utf8", windowsHide: true },
  );
}

describe("restructure upgrade acceptance (#2421)", () => {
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
    const source = emptyFileSource([]);
    const workParent = mkdtempSync(join(tmpdir(), "rstup-work-"));
    const work = join(workParent, "work");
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
      removeTestTree(workParent);
    }
  });

  it("CANDIDATE-U-RSTUP-007 single-origin: P0 未達は canary14 指定でも exit 4", () => {
    const source = emptyFileSource([]);
    const workParent = mkdtempSync(join(tmpdir(), "rstup-work-single-"));
    const work = join(workParent, "work");
    try {
      const run = runUpgradeScript(source, work, "canary14");
      expect(run.status).toBe(4);
      const out = JSON.parse(run.stdout.trim().split("\n").pop() ?? "{}");
      expect(out.origins.map((o: { origin: string; exit: number }) => [o.origin, o.exit])).toEqual([
        ["canary14", 4],
      ]);
      expect(out.acceptance).toBe(false);
      expect(existsSync(work)).toBe(false);
    } finally {
      removeTestTree(source);
      removeTestTree(workParent);
    }
  });

  it("CANDIDATE-U-RSTUP-007b: 既存の work は P0 が未達でも入力エラー exit 2 になる", () => {
    const source = emptyFileSource([]);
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
    const bothPass = [
      { origin: "canary14", exit: 0 },
      { origin: "canary15", exit: 0 },
    ];
    expect(mod.combineOrigins(bothPass)).toBe(0);
    expect(mod.combineOrigins([{ origin: "canary14", exit: 0 }])).toBe(1);
    expect(mod.combineOrigins([{ origin: "canary15", exit: 0 }])).toBe(1);
    expect(mod.combineOrigins([{ origin: "canary14", exit: 1 }])).toBe(1);
    expect(mod.combineOrigins([{ origin: "canary14", exit: 3 }])).toBe(3);
    expect(mod.combineOrigins([{ origin: "canary14", exit: 4 }])).toBe(4);
    expect(
      mod.combineOrigins([
        { origin: "canary14", exit: 0 },
        { origin: "canary15", exit: 1 },
      ]),
    ).toBe(1);
    expect(
      mod.combineOrigins([
        { origin: "canary14", exit: 1 },
        { origin: "canary15", exit: 0 },
      ]),
    ).toBe(1);
    expect(
      mod.combineOrigins([
        { origin: "canary14", exit: 0 },
        { origin: "canary15", exit: 4 },
      ]),
    ).toBe(4);
    expect(
      mod.combineOrigins([
        { origin: "canary14", exit: 0 },
        { origin: "canary14", exit: 0 },
      ]),
    ).toBe(2);
    expect(
      mod.combineOrigins([
        { origin: "canary14", exit: 0 },
        { origin: "canary99", exit: 0 },
      ]),
    ).toBe(2);
    expect(mod.combineOrigins([])).toBe(2);
  });

  // State of a consumer as the judges see it (captureState の形)。否定は、この値を 1 か所ずつ壊して与える。
  const baseState = (over: Record<string, unknown> = {}) => ({
    ...consumerBefore(),
    settings: currentGuardSettings(),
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
        after: baseState({ esm: "sha256:post", ...consumerUpgraded(), ...over }),
        expectedFromFreshInstall: freshInstalls(),
        expectedEsm: "sha256:post",
        ...extra,
      }),
    );
  /** 起点ごとの、版上げ前の consumer。canary.15 の guard 登録は現行と同じ。 */
  const installed = (origin: string) => {
    const settings = origin === "canary14" ? priorGuardSettings() : baseState().settings;
    return baseState({ settings, settingsText: JSON.stringify(settings) });
  };
  const rollback = (
    origin: string,
    over: Record<string, unknown>,
    extra: Record<string, unknown> = {},
  ) =>
    failedIds(
      mod.judgeRollback({
        before: installed(origin),
        after: { ...installed(origin), ...consumerUpgraded(), ...over },
        expectedFromFreshInstall: freshInstalls(),
        ...extra,
      }),
    );
  const damaged = (damage: (state: FreshInstall) => void) => {
    const state = consumerUpgraded();
    damage(state);
    return state;
  };
  it("CANDIDATE-U-RSTUP-003: 版上げの判定は記録と設定の欠落を捕まえる (n1〜n15) と陽性対照", () => {
    // 陽性対照: 生成物の更新、利用者の記録の保持、canary.14 の既定設定不変は通る。
    expect(upgrade("canary15", {})).toEqual([]);
    expect(upgrade("canary14", {})).toEqual([]);
    expect(upgrade("canary14", {}, { before: installed("canary14") })).toEqual([]);
    // 記録の壊し方 (n1〜n3、n7〜n15) は、両起点とも記録の判定だけを落とす。
    for (const origin of ["canary14", "canary15"])
      for (const [name, damage] of RECORD_DAMAGES)
        expect([origin, name, upgrade(origin, damaged(damage))]).toEqual([
          origin,
          name,
          ["003-records-kept"],
        ]);
    // 期待値が無い、または片方だけなら、分類できないので落ちる。
    const { origin: freshOrigin, post: freshPost } = freshInstalls();
    for (const expectedFromFreshInstall of [
      undefined,
      { origin: freshOrigin },
      { post: freshPost },
    ])
      expect(upgrade("canary15", {}, { expectedFromFreshInstall })).toEqual(["003-records-kept"]);
    // n4 利用者の key の消失、n5 許可外の key の変更 (両起点)
    const base = baseState().settings as GuardSettings;
    for (const origin of ["canary14", "canary15"])
      for (const settings of [
        { ...base, acceptanceSeed: undefined },
        { ...base, acceptanceSeed: "changed" },
        { ...base, permissions: { allow: [] } },
        { ...base, unexpectedSetting: true },
      ])
        expect([origin, upgrade(origin, { settings }, { before: installed(origin) })]).toEqual([
          origin,
          ["003-settings-kept"],
        ]);
    // n6 canary.15 起点での hook 登録の変更。canary.14 の guard 登録の移行も canary.15 では許さない。
    for (const [field, value] of [
      ["command", "sh"],
      ["args", ["node", "evil"]],
      ["timeout", hookTimeoutSeconds("agent-guard") + 1],
    ] as const)
      expect([
        field,
        upgrade(
          "canary15",
          { settings: changeFirstGuard(base, field, value) },
          { before: installed("canary15") },
        ),
      ]).toEqual([field, ["003-settings-kept"]]);
    expect(upgrade("canary15", {}, { before: installed("canary14") })).toEqual([
      "003-settings-kept",
    ]);
    // canary.14 の guard 登録の移行の失敗: 移らない、片方だけ移る、移った先が現行の登録でない。
    const prior = priorGuardSettings();
    const halfMoved = {
      ...base,
      hooks: { PreToolUse: [base.hooks.PreToolUse[0], prior.hooks.PreToolUse[1]] },
    };
    for (const [name, settings] of [
      ["移行なし", prior],
      ["片方だけ移行", halfMoved],
      ["timeout が違う", changeFirstGuard(base, "timeout", hookTimeoutSeconds("agent-guard") + 1)],
      ["command が違う", changeFirstGuard(base, "command", "sh")],
      ["args が違う", changeFirstGuard(base, "args", ["node", "evil"])],
    ] as const)
      expect([name, upgrade("canary14", { settings }, { before: installed("canary14") })]).toEqual([
        name,
        ["003-settings-kept"],
      ]);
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

  it.each([
    "canary14",
    "canary15",
  ])("CANDIDATE-U-RSTUP-005: rollback の判定は戻りの不一致を捕まえる (n1〜n13) と陽性対照 (%s)", (origin) => {
    expect(rollback(origin, {})).toEqual([]);
    expect(rollback(origin, { esm: "sha256:post" })).toEqual(["005-active-is-origin"]);
    const { settingsText } = installed(origin) as unknown as { settingsText: string };
    expect(rollback(origin, { settingsText: `${settingsText} ` })).toEqual(["005-settings-cmp"]);
    // settings を戻し忘れると、canary.14 は移行後の guard 登録が残る。canary.15 の登録は版上げで変わらない。
    expect(rollback(origin, { settingsText: JSON.stringify(baseState().settings) })).toEqual(
      origin === "canary14" ? ["005-settings-cmp"] : [],
    );
    for (const [name, damage] of RECORD_DAMAGES)
      expect([name, rollback(origin, damaged(damage))]).toEqual([name, ["005-records-kept"]]);
    expect(rollback(origin, {}, { expectedFromFreshInstall: undefined })).toEqual([
      "005-records-kept",
    ]);
    expect(rollback(origin, { smoke: { exit: 0, checked: 22, failed: 0 } })).toEqual([
      "005-origin-works-again",
    ]);
    expect(rollback(origin, { smoke: { exit: 0, checked: 23, failed: 1 } })).toEqual([
      "005-origin-works-again",
    ]);
    expect(rollback(origin, { status: 1 })).toEqual(["005-origin-works-again"]);
  });

  it("CANDIDATE-U-RSTUP-009: sync-pack は sourceDir を cwd に実行し、その後 Pack の version を tag に揃える", () => {
    const pack = mkdtempSync(join(tmpdir(), "rstup-pack-"));
    const source = mkdtempSync(join(tmpdir(), "rstup-sync-src-"));
    try {
      writeFileSync(
        join(pack, "package.json"),
        `${JSON.stringify({ name: "ut-tdd-pack", version: "0.1.0", private: true }, null, 2)}\n`,
      );
      const calls: Array<{ label: string; args: string[]; opts: { cwd?: string; env?: unknown } }> =
        [];
      const env = { HOME: "h" };
      // sync-pack が version を書き戻しても、揃える処理はその後に走る。
      const exec = (label: string, _cmd: string, args: string[], opts: { cwd?: string }) => {
        calls.push({ label, args, opts });
        writeFileSync(
          join(pack, "package.json"),
          `${JSON.stringify({ name: "ut-tdd-pack", version: "0.1.5", private: true }, null, 2)}\n`,
        );
        return "";
      };
      mod.syncPack({ cli: "cli.ts", pack, sourceDir: source, env, tag: "v0.2.0-canary.99" }, exec);
      expect(calls).toHaveLength(1);
      expect(calls[0].label).toBe("sync-pack");
      expect(calls[0].opts.cwd).toBe(source);
      expect(calls[0].opts.env).toBe(env);
      expect(calls[0].args).toEqual([
        "cli.ts",
        "distribution",
        "sync-pack",
        "--repo-dir",
        pack,
        "--tag",
        "v0.2.0-canary.99",
        "--prune-local",
        "--json",
      ]);
      const text = readFileSync(join(pack, "package.json"), "utf8");
      expect(JSON.parse(text)).toEqual({
        name: "ut-tdd-pack",
        version: "0.2.0-canary.99",
        private: true,
      });
      expect(text.endsWith("}\n")).toBe(true);
    } finally {
      removeTestTree(pack);
      removeTestTree(source);
    }
  });

  it("CANDIDATE-U-RSTUP-010: 入力の不足は work を作らず exit 2、更新先の作成失敗も証跡を残す", () => {
    const script = upgradeScriptPath();
    const rehearse = (source: string, work: string, evidence: string) =>
      spawnSync(
        "node",
        [
          script,
          "--source-dir",
          source,
          "--work",
          work,
          "--evidence",
          evidence,
          "--rehearse-without-restructure",
        ],
        { encoding: "utf8", windowsHide: true },
      );
    // (a) helper も pin も無い source: 入力の誤りで exit 2、work を作らない。
    const bare = emptyFileSource([]);
    // (b) 入力は揃うが git の checkout でない source: 更新先の作成が入力の誤りで止まり、証跡が残る。
    const notRepo = emptyFileSource([
      "dev/tests/support/release-upgrade-ci-home.ts",
      "dev/tests/fixtures/release-upgrade/canary14-pin.json",
      "dev/tests/fixtures/release-upgrade/canary15-pin.json",
    ]);
    writeFileSync(join(notRepo, "dev/tests/support/release-upgrade-ci-home.ts"), "");
    const out = mkdtempSync(join(tmpdir(), "rstup-out-"));
    try {
      const workA = join(out, "work-a");
      const a = rehearse(bare, workA, join(out, "a.json"));
      expect(a.status).toBe(2);
      expect(existsSync(workA)).toBe(false);

      const evidenceB = join(out, "b.json");
      const b = rehearse(notRepo, join(out, "work-b"), evidenceB);
      expect(b.status).toBe(2);
      const evidence = JSON.parse(readFileSync(evidenceB, "utf8"));
      expect(evidence.exit).toBe(2);
      expect(evidence.acceptance).toBe(false);
      expect(evidence.post).toBeUndefined();
      expect(
        evidence.results.map((r: { origin: string; exit: number }) => [r.origin, r.exit]),
      ).toEqual([
        ["canary14", 2],
        ["canary15", 2],
      ]);
      expect(evidence.results[0].error).toMatch(/^post assets: source sha failed/);
    } finally {
      for (const r of [bare, notRepo, out]) removeTestTree(r);
    }
  });
});
