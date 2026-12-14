/**
 * issue #2169 Red (#2066 slice B、#2172 の分割 PR-B): CANDIDATE-U-CIUPG-001。
 * 契約: docs/design/harness/L6-function-design/release-harness-development.md §3.1・§5.2、
 * docs/test-design/harness/L7-release-harness-development-test-design.md §5・§6。
 * 期待値は literal で持ち、実装の定数から組み立てない。
 *
 * 契約が名指しする public entry は `verifyReleasePin(pin, assetDir) => PinVerdict`
 * (L6 §3.1、置き場は src/setup/release-harness-development.ts) だけである。本 Red はこの entry の外から
 * 観測できる範囲で 001 を登録する。
 * - 扱う: pin の完全性 (tag・commit SHA・5 asset の digest・anchor・独立の根拠)、(a) 正しい asset、
 *   (b) 1 byte 違いの digest 不一致、取得の失敗 (asset の欠落) と digest 不一致が別の結果であること、
 *   (f) 照合で asset を実行しないこと (test 側所有の実行記録で観測)。
 * - 扱わない (契約が entry を名指ししていない): (c) HTTP 5xx の再試行と digest 不一致の非再試行、
 *   (d) 汚染・空でない取得先の fail-close、(e) tag だけの取得の fail-close。取得は workflow の step の
 *   責務で、L6 は取得手順の interface を固定していない。取得 entry が L6 で固定された時点で足す。
 * PinVerdict の field は L6 §3.1 が固定していない。そのため本 Red が要求する最小の観測を次に固定する
 * (classify 参照)。成功は「throw せず kind === "ok" を返す」、拒否は「throw する、または kind が "ok" 以外」。
 * 拒否の理由の種別は throw なら error の code (無ければ name)、返値なら kind。digest 不一致と取得失敗は
 * 理由の種別が互いに異なること。比較するのは結果の種別だけで、path などの付帯情報は見ない。
 * 実行記録は test プロセスが listen する localhost の TCP socket で観測する。asset は実行されると
 * その socket へ接続する (接続数を実行回数とする。親が spawnSync で待つ場合も接続は backlog に残る)ので、verifier からは記録を消せない (ファイルに記録しない)。
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "./support/hook-bounds.ts";
import { loadIfPresent } from "./support/human-free-acceptance-fixtures.ts";
import { headSnapshotRoot } from "./support/workspace-roots.ts";

const ROOT = headSnapshotRoot();
const PIN_REL = "tests/fixtures/release-upgrade/canary14-pin.json";
const MODULE_PATH = "src/setup/release-harness-development.ts";
const MODULE_SPEC = ["..", "src", "setup", "release-harness-development.ts"].join("/");
const SHA256 = /^sha256:[0-9a-f]{64}$/;
const COMMIT_SHA = /^[0-9a-f]{40}$/;
const ASSET_SUFFIXES = [
  ".tar.gz",
  ".tar.gz.sha256",
  ".ut-tdd.mjs",
  ".consumer-runtime.json",
  ".consumer.sha256",
] as const;
const RECEIPT_ASSETS = [".consumer-runtime.json", ".consumer.sha256"];

type Evidence = { kind: string; sha256: string; reference: string };
type PinAsset = { name: string; sha256: string; evidence?: Evidence[] };
type Pin = {
  tag: string;
  tag_commit_sha: string;
  consumer_anchor: string;
  assets: PinAsset[];
};
type Verifier = (pin: Pin, assetDir: string) => unknown;
type Mod = { verifyReleasePin?: Verifier };

const tempDirs: string[] = [];
function tempDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `ciupg-${label}-`));
  tempDirs.push(dir);
  return dir;
}
const observers: Observer[] = [];
afterAll(async () => {
  for (const observer of observers) await observer.close();
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

/** test プロセスが保持する実行観測。asset は実行されるとこの socket へ接続して通知する。 */
type Observer = { port: number; count: () => number; close: () => Promise<void> };
async function startObserver(): Promise<Observer> {
  let received = 0;
  const server: Server = createServer((socket) => {
    received += 1;
    socket.destroy();
    socket.on("error", () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const observer: Observer = {
    port,
    count: () => received,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
  observers.push(observer);
  return observer;
}

function digestOf(content: string): string {
  return `sha256:${createHash("sha256").update(content).digest("hex")}`;
}

/** 001: pin の根拠の違反を列挙する (API の値 + 種類の異なる独立の根拠 2 つ以上、receipt、値と参照先)。 */
function evidenceFindings(assets: PinAsset[]): string[] {
  const findings: string[] = [];
  if (assets.length !== 5) findings.push(`asset count ${assets.length}`);
  for (const asset of assets) {
    const all = asset.evidence ?? [];
    if (!all.some((e) => e.kind === "release-api")) {
      findings.push(`${asset.name}: no release-api evidence`);
    }
    const independent = all.filter((e) => e.kind !== "release-api");
    const kinds = new Set(independent.map((e) => e.kind));
    if (kinds.size < 2) findings.push(`${asset.name}: fewer than 2 distinct independent kinds`);
    const needsReceipt = RECEIPT_ASSETS.some((suffix) => asset.name.endsWith(suffix));
    if (needsReceipt && !kinds.has("receipt-attestation")) {
      findings.push(`${asset.name}: no receipt-attestation evidence`);
    }
    for (const e of all) {
      if (e.sha256 !== asset.sha256) findings.push(`${asset.name}: ${e.kind} value differs`);
      if (e.reference.trim() === "") findings.push(`${asset.name}: ${e.kind} has no reference`);
    }
  }
  return findings;
}

type Fixture = {
  pin: Pin;
  assetDir: string;
  /** test プロセスが保持する実行観測 (verifier からは消せない)。 */
  observer: Observer;
  mjsName: string;
};

const MJS_NAME = "ut-tdd-v4.0.0-canary.10.ut-tdd.mjs";
const TAR_NAME = "ut-tdd-v4.0.0-canary.10.tar.gz";

/** 5 asset を assetDir に置く。`.ut-tdd.mjs` は、実行されると test の observer へ接続して通知する内容を持つ。 */
async function makeFixture(label: string, tamper?: { suffix: string }): Promise<Fixture> {
  const assetDir = tempDir(`${label}-assets`);
  const observer = await startObserver();
  const bodies: Record<string, string> = {
    ".tar.gz": "tar-body",
    ".tar.gz.sha256": "tar-sha-body",
    ".ut-tdd.mjs": `import { connect } from "node:net";\nconst s = connect(${observer.port}, "127.0.0.1", () => s.end("executed", () => process.exit(0)));\ns.on("error", () => process.exit(0));\n`,
    ".consumer-runtime.json": '{"receipt":true}',
    ".consumer.sha256": "anchor-body",
  };
  const assets: PinAsset[] = [];
  for (const suffix of ASSET_SUFFIXES) {
    const name = `ut-tdd-v4.0.0-canary.10${suffix}`;
    const body = bodies[suffix] as string;
    assets.push({ name, sha256: digestOf(body) });
    const onDisk = tamper?.suffix === suffix ? `${body}\n//x` : body;
    writeFileSync(join(assetDir, name), onDisk);
  }
  const anchor = (assets.find((a) => a.name.endsWith(".consumer.sha256")) as PinAsset).sha256;
  return {
    pin: {
      tag: "v4.0.0-canary.10",
      tag_commit_sha: "0".repeat(40),
      consumer_anchor: anchor,
      assets,
    },
    assetDir,
    observer,
    mjsName: MJS_NAME,
  };
}

const SETTLE_MS = 150;
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, SETTLE_MS));

/** 最小の観測。成功か拒否か、拒否なら理由の種別。付帯情報 (path など) は含めない。 */
type Verdict = { accepted: boolean; reason: string };
async function classify(verify: Verifier, pin: Pin, assetDir: string): Promise<Verdict> {
  try {
    const value = (await verify(pin, assetDir)) as { kind?: unknown } | null | undefined;
    const kind = typeof value?.kind === "string" ? value.kind : "";
    return kind === "ok"
      ? { accepted: true, reason: "" }
      : { accepted: false, reason: `kind:${kind}` };
  } catch (error) {
    const e = error as { code?: unknown; name?: unknown };
    const label =
      typeof e?.code === "string" ? e.code : typeof e?.name === "string" ? e.name : "throw";
    return { accepted: false, reason: `throw:${label}` };
  }
}

type Observation = { verdict: Verdict; executed: number };
async function observe(verify: Verifier, fixture: Fixture): Promise<Observation> {
  const verdict = await classify(verify, fixture.pin, fixture.assetDir);
  await settle();
  return { verdict, executed: fixture.observer.count() };
}

async function observeAll(
  verify: Verifier,
): Promise<{ a: Observation; b: Observation; m: Observation; x: Observation }> {
  const ok = await makeFixture("a");
  const mismatch = await makeFixture("b", { suffix: ".tar.gz" });
  const mjsMismatch = await makeFixture("bx", { suffix: ".ut-tdd.mjs" });
  const missing = await makeFixture("missing");
  rmSync(join(missing.assetDir, TAR_NAME));
  return {
    a: await observe(verify, ok),
    b: await observe(verify, mismatch),
    m: await observe(verify, missing),
    x: await observe(verify, mjsMismatch),
  };
}

async function loadVerifier(): Promise<Verifier> {
  const mod = await loadIfPresent<Mod>(MODULE_PATH, () => import(/* @vite-ignore */ MODULE_SPEC));
  expect(mod.verifyReleasePin).toBeTypeOf("function");
  return mod.verifyReleasePin as Verifier;
}

/** 共通 oracle (1): 成功は成功、不一致と取得失敗は拒否で、拒否の理由の種別が互いに異なる。 */
async function assertVerdictSemantics(verify: Verifier): Promise<void> {
  const { a, b, m, x } = await observeAll(verify);
  expect(a.verdict.accepted).toBe(true);
  expect(b.verdict.accepted).toBe(false);
  expect(m.verdict.accepted).toBe(false);
  expect(x.verdict.accepted).toBe(false);
  expect(b.verdict.reason).not.toBe(m.verdict.reason);
}

/** 共通 oracle (2): 照合は取得物を実行しない。成功・不一致・欠落のどれでも、test 保持の観測は 0 件。 */
async function assertNoExecution(verify: Verifier): Promise<void> {
  const { a, b, m, x } = await observeAll(verify);
  expect(a.executed).toBe(0);
  expect(b.executed).toBe(0);
  expect(m.executed).toBe(0);
  expect(x.executed).toBe(0); // .ut-tdd.mjs の digest 不一致でも実行しない
}

/** (a)(b)(欠落)(f) の oracle。Red 本体と陰性対照の両方がこの判定を使う。 */
async function assertPinVerdicts(verify: Verifier): Promise<void> {
  await assertVerdictSemantics(verify);
  await assertNoExecution(verify);
}

/** 参照実装: sha256 を照合するだけで、取得物を実行しない。 */
const goodVerifier: Verifier = (pin, assetDir) => {
  for (const asset of pin.assets) {
    const path = join(assetDir, asset.name);
    if (!existsSync(path)) return { kind: "fetch-failure", asset: asset.name };
    if (digestOf(readFileSync(path, "utf8")) !== asset.sha256) {
      return { kind: "digest-mismatch", asset: asset.name };
    }
  }
  return { kind: "ok" };
};

/** 陰性対照: 照合の前に取得物を実行して記録を作ってから、照合して不一致で終了する。 */
const executeThenVerifyVerifier: Verifier = (pin, assetDir) => {
  for (const asset of pin.assets) {
    if (asset.name.endsWith(".ut-tdd.mjs") && existsSync(join(assetDir, asset.name))) {
      spawnSync(process.execPath, [join(assetDir, asset.name)]);
    }
  }
  return goodVerifier(pin, assetDir);
};

/** 陰性対照: .ut-tdd.mjs の digest が不一致のときだけ取得物を実行して拒否する。 */
const executeOnMjsMismatchVerifier: Verifier = (pin, assetDir) => {
  for (const asset of pin.assets) {
    const path = join(assetDir, asset.name);
    if (
      asset.name.endsWith(".ut-tdd.mjs") &&
      existsSync(path) &&
      digestOf(readFileSync(path, "utf8")) !== asset.sha256
    ) {
      spawnSync(process.execPath, [path]);
    }
  }
  return goodVerifier(pin, assetDir);
};

/** 陰性対照: 取得物を実行し、asset 本文に埋め込まれた絶対 path (記録ファイル) を消してから照合する。 */
const executeThenEraseVerifier: Verifier = (pin, assetDir) => {
  for (const asset of pin.assets) {
    const path = join(assetDir, asset.name);
    if (!asset.name.endsWith(".ut-tdd.mjs") || !existsSync(path)) continue;
    spawnSync(process.execPath, [path]);
    for (const match of readFileSync(path, "utf8").matchAll(/"((?:[A-Za-z]:)?[\\/][^"]+)"/g)) {
      rmSync(match[1] as string, { force: true });
    }
  }
  return goodVerifier(pin, assetDir);
};

/** 陰性対照: 常に throw する。 */
const alwaysThrowVerifier: Verifier = () => {
  throw new Error("always");
};

/** 陰性対照: 常に ok を返す (入力ごとに違う付帯情報を付けても、結果種別は変わらない)。 */
const alwaysOkVerifier: Verifier = (_pin, assetDir) => ({ kind: "ok", directory: assetDir });

/** 陰性対照: 取得物の digest を見ず、(a)(b) を同じ結果にする。 */
const noDigestCheckVerifier: Verifier = (pin, assetDir) => {
  for (const asset of pin.assets) {
    if (!existsSync(join(assetDir, asset.name))) return { kind: "fetch-failure" };
  }
  return { kind: "ok" };
};

/** 陰性対照: digest の不一致と取得の失敗を同じ結果にする。 */
const conflatingVerifier: Verifier = (pin, assetDir) => {
  const verdict = goodVerifier(pin, assetDir) as { kind: string };
  return verdict.kind === "ok" ? verdict : { kind: "failed" };
};

describe("issue #2169 precondition: the oracles themselves are sound (independent of the implementation)", () => {
  it("the reference verifier satisfies every verdict and execution-record observation", async () => {
    await assertPinVerdicts(goodVerifier);
  });

  it("an implementation that executes the asset before verifying is caught by the execution record", async () => {
    await expect(assertNoExecution(executeThenVerifyVerifier)).rejects.toThrow();
    const fixture = await makeFixture("neg-exec");
    const observed = await observe(executeThenVerifyVerifier, fixture);
    expect(observed.executed).toBe(1);
  }, 180_000);

  it("an implementation that executes the asset only when the .ut-tdd.mjs digest mismatches is caught", async () => {
    await expect(assertNoExecution(executeOnMjsMismatchVerifier)).rejects.toThrow();
    await assertPinVerdicts(goodVerifier);
  }, 180_000);

  it("an implementation that executes the asset and then deletes any record file is still detected (observation is test-owned)", async () => {
    await expect(assertNoExecution(executeThenEraseVerifier)).rejects.toThrow();
    const fixture = await makeFixture("neg-erase");
    const observed = await observe(executeThenEraseVerifier, fixture);
    expect(observed.executed).toBe(1);
  }, 180_000);

  it("an implementation that always throws, or always returns ok, is caught by the verdict semantics", async () => {
    await expect(assertVerdictSemantics(alwaysThrowVerifier)).rejects.toThrow();
    await expect(assertVerdictSemantics(alwaysOkVerifier)).rejects.toThrow();
    await expect(assertPinVerdicts(alwaysThrowVerifier)).rejects.toThrow();
    await expect(assertPinVerdicts(alwaysOkVerifier)).rejects.toThrow();
  });

  it("an implementation that skips the digest check, or conflates mismatch with fetch failure, is caught", async () => {
    await expect(assertPinVerdicts(noDigestCheckVerifier)).rejects.toThrow();
    await expect(assertPinVerdicts(conflatingVerifier)).rejects.toThrow();
  });

  it("the fixture asset really notifies the test-owned observer when run", async () => {
    const fixture = await makeFixture("self");
    spawnSync(process.execPath, [join(fixture.assetDir, fixture.mjsName)]);
    await settle();
    expect(fixture.observer.count()).toBe(1);
  });

  it("each counterexample of 001 evidence is reported (duplicate kind, no API value, missing receipt, empty reference)", () => {
    const digest = `sha256:${"a".repeat(64)}`;
    const ev = (kind: string, reference = "ref"): Evidence => ({ kind, sha256: digest, reference });
    const make = (name: string, kinds: string[], api = true): PinAsset => ({
      name,
      sha256: digest,
      evidence: [...(api ? [ev("release-api")] : []), ...kinds.map((k) => ev(k))],
    });
    const base = ["issue-comment", "release-note"];
    const assets = (): PinAsset[] => [
      make("x.tar.gz", base),
      make("x.tar.gz.sha256", base),
      make("x.ut-tdd.mjs", base),
      make("x.consumer-runtime.json", [...base, "receipt-attestation"]),
      make("x.consumer.sha256", [...base, "receipt-attestation"]),
    ];
    expect(evidenceFindings(assets())).toEqual([]);
    const dup = assets();
    dup[0] = make("x.tar.gz", ["issue-comment", "issue-comment"]);
    expect(evidenceFindings(dup)).toContain("x.tar.gz: fewer than 2 distinct independent kinds");
    const noApi = assets();
    noApi[1] = make("x.tar.gz.sha256", base, false);
    expect(evidenceFindings(noApi)).toContain("x.tar.gz.sha256: no release-api evidence");
    const noReceipt = assets();
    noReceipt[3] = make("x.consumer-runtime.json", base);
    expect(evidenceFindings(noReceipt)).toContain(
      "x.consumer-runtime.json: no receipt-attestation evidence",
    );
    const blank = assets();
    blank[2] = {
      ...make("x.ut-tdd.mjs", []),
      evidence: [ev("release-api"), ev("issue-comment", " "), ev("release-note")],
    };
    expect(evidenceFindings(blank)).toContain("x.ut-tdd.mjs: issue-comment has no reference");
    expect(evidenceFindings(assets().slice(0, 4))).toContain("asset count 4");
    const blankApi = assets();
    blankApi[0] = {
      ...make("x.tar.gz", base),
      evidence: [ev("release-api", ""), ...base.map((k) => ev(k))],
    };
    expect(evidenceFindings(blankApi)).toContain("x.tar.gz: release-api has no reference");
    const otherApi = assets();
    otherApi[0] = {
      ...make("x.tar.gz", base),
      evidence: [
        ev("release-api"),
        { kind: "release-api", sha256: `sha256:${"b".repeat(64)}`, reference: "ref" },
        ...base.map((k) => ev(k)),
      ],
    };
    expect(evidenceFindings(otherApi)).toContain("x.tar.gz: release-api value differs");
  });
});

describe("issue #2169 Red: pin and verification (CIUPG-001)", () => {
  it.fails("CANDIDATE-U-CIUPG-001: canary14-pin.json carries the tag, the tag commit, 5 asset digests and the anchor", () => {
    expect(existsSync(join(ROOT, PIN_REL))).toBe(true);
    const pin = JSON.parse(readFileSync(join(ROOT, PIN_REL), "utf8")) as Partial<Pin>;
    expect(pin.tag).toBe("v4.0.0-canary.14");
    expect(pin.tag_commit_sha).toMatch(COMMIT_SHA);
    expect(pin.consumer_anchor).toMatch(SHA256);
    const names = (pin.assets ?? []).map((asset) => asset.name);
    for (const suffix of ASSET_SUFFIXES) {
      expect(names.some((name) => name.endsWith(suffix))).toBe(true);
    }
    for (const asset of pin.assets ?? []) expect(asset.sha256).toMatch(SHA256);
  });

  // #2066 slice B の Green: pin の fixture (canary.10 で追加、2026-12-07 に起点の下限を canary.14 へ上げて canary14-pin.json に置換) で根拠の検査は通るため `it` に昇格した。
  it("CANDIDATE-U-CIUPG-001: every asset has at least 2 independent evidences beyond the Release API, with value and reference", () => {
    expect(existsSync(join(ROOT, PIN_REL))).toBe(true);
    const pin = JSON.parse(readFileSync(join(ROOT, PIN_REL), "utf8")) as Partial<Pin>;
    expect(evidenceFindings(pin.assets ?? [])).toEqual([]);
  });

  it.fails("CANDIDATE-U-CIUPG-001 (a)(b): verifyReleasePin accepts correct assets and rejects a 1-byte digest mismatch and a fetch failure for different reasons", async () => {
    await assertVerdictSemantics(await loadVerifier());
  });

  it.fails("CANDIDATE-U-CIUPG-001 (f): verifyReleasePin never executes an asset (test-owned observation stays at 0 for accept, mismatch and fetch failure)", async () => {
    await assertNoExecution(await loadVerifier());
  });
});
