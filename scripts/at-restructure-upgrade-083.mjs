import "../src/runtime/windows-hide.ts";
// UTV4-AC-083 (c)(e) acceptance (Issue #2421). Contract: docs/design/harness/L6-function-design/restructure-upgrade-acceptance.md,
// oracles CANDIDATE-U-RSTUP-001..007 (docs/test-design/harness/L7-restructure-upgrade-acceptance-test-design.md).
// An old-layout consumer installed from canary.14 / canary.15 is upgraded in place to the post-restructure version,
// must keep its records and settings, and must roll back. Same procedure and pin format as .github/workflows/release-upgrade.yml.
// Usage: node scripts/at-restructure-upgrade-083.mjs --source-dir <repo> --work <new empty dir> [--origin canary14|canary15|both]
//        [--evidence <file>] [--rehearse-without-restructure]
// Exit: 0 pass, 1 check failed, 2 input/fetch error, 3 pin mismatch, 4 no post-restructure version (P0).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  cpSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

export const EXIT = Object.freeze({ PASS: 0, CHECK: 1, INPUT: 2, PIN: 3, NO_POST: 4 });
export const ORIGINS = Object.freeze(["canary14", "canary15"]);
const MOVE_TABLE_DIR = "docs/governance/candidates/v4-roadmap/migration";
const MOVE_TABLE_RE = /^issue\d+-move-table-production.*\.json$/;
const SEED_KEY = "acceptanceSeed";
const CURRENT_TAG = "v0.2.0-canary.99";
const sha = (buf) => createHash("sha256").update(buf).digest("hex");

class Stop extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// P0 (CANDIDATE-U-RSTUP-001): the production move table exists and none of its moved sources remain in the tree.
export function checkRestructurePrecondition(sourceRoot) {
  const dir = join(sourceRoot, MOVE_TABLE_DIR);
  let names = [];
  try {
    names = readdirSync(dir);
  } catch (error) {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
  }
  const tables = names.filter((n) => MOVE_TABLE_RE.test(n));
  if (tables.length === 0) return { present: false, remainingFrom: [], ok: false, tables };
  const remainingFrom = [];
  for (const name of tables) {
    const table = JSON.parse(readFileSync(join(dir, name), "utf8"));
    for (const move of table.moves ?? []) {
      if (existsSync(join(sourceRoot, move.from))) remainingFrom.push(move.from);
    }
  }
  return { present: true, remainingFrom, ok: remainingFrom.length === 0, tables };
}

// 同じ fd で内容と mode を取る (stat と read を二度パスで開かない)。
function readWithStat(path) {
  const fd = openSync(path, "r");
  try {
    return { bytes: readFileSync(fd), stat: fstatSync(fd) };
  } finally {
    closeSync(fd);
  }
}

// File list of a tree as { rel -> "mode sha" }, skipping directories named in `skip` (relative, posix).
export function listTree(root, skip = []) {
  const out = new Map();
  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(dir, entry.name);
      const rel = relative(root, path).split(sep).join("/");
      if (skip.some((s) => rel === s || rel.startsWith(`${s}/`))) continue;
      if (entry.isDirectory()) visit(path);
      else {
        const { bytes, stat } = readWithStat(path);
        out.set(rel, `${(stat.mode & 0o777).toString(8)} ${sha(bytes)}`);
      }
    }
  };
  visit(root);
  return out;
}

// Records present before must be present after with the same mode and bytes (additions are allowed).
export function missingOrChanged(before, after) {
  const bad = [];
  for (const [rel, value] of before) if (after.get(rel) !== value) bad.push(rel);
  return bad;
}

// canary.15 origin: settings may not change at all except additions. canary.14 origin: only PreToolUse hook registration may change.
export function settingsProblems(origin, before, after) {
  const problems = [];
  if (after[SEED_KEY] !== before[SEED_KEY]) problems.push(`user setting ${SEED_KEY} not kept`);
  const strip = (s) => {
    const copy = JSON.parse(JSON.stringify(s));
    if (origin === "canary14" && copy.hooks) delete copy.hooks.PreToolUse;
    return copy;
  };
  const b = strip(before);
  const a = strip(after);
  for (const key of Object.keys(b)) {
    if (JSON.stringify(b[key]) !== JSON.stringify(a[key])) problems.push(`settings key changed: ${key}`);
  }
  if (origin === "canary14") {
    const matchers = (s) => (s.hooks?.PreToolUse ?? []).map((e) => e.matcher).sort().join(",");
    if (matchers(before) !== matchers(after)) problems.push("PreToolUse matchers changed");
  }
  return problems;
}

export function combineOrigins(results) {
  if (results.length === 0) return EXIT.INPUT;
  const bad = results.map((r) => r.exit).filter((c) => c !== EXIT.PASS);
  if (bad.length === 0) return EXIT.PASS;
  return Math.max(...bad);
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", windowsHide: true, ...opts });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function must(label, cmd, args, opts) {
  const r = run(cmd, args, opts);
  if (r.status !== 0) {
    throw new Stop(EXIT.CHECK, `${label} failed (exit ${r.status}): ${(r.stderr || r.stdout).slice(-1500)}`);
  }
  return r.stdout;
}

const PIN_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const PIN_TAG_RE = /^v[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.]+)?$/;
const PIN_ASSET_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const PIN_SHA_RE = /^sha256:[0-9a-f]{64}$/;

// pin JSON は外部入力なので、URL と書き込み先に使う前に形を固定する。
export function validatePin(pin) {
  const bad = (what) => new Stop(EXIT.INPUT, `invalid pin: ${what}`);
  if (typeof pin !== "object" || pin === null) throw bad("not an object");
  if (typeof pin.repository !== "string" || !PIN_REPO_RE.test(pin.repository)) throw bad("repository");
  if (typeof pin.tag !== "string" || !PIN_TAG_RE.test(pin.tag)) throw bad("tag");
  if (!Array.isArray(pin.assets) || pin.assets.length === 0) throw bad("assets");
  for (const asset of pin.assets) {
    if (typeof asset?.name !== "string" || !PIN_ASSET_NAME_RE.test(asset.name) || asset.name.includes("..")) {
      throw bad("asset name");
    }
    if (typeof asset.sha256 !== "string" || !PIN_SHA_RE.test(asset.sha256)) throw bad(`asset sha256: ${asset.name}`);
  }
  return pin;
}

export async function fetchOrigin(pinPath, dir, log, fetchImpl = fetch) {
  const pin = validatePin(JSON.parse(readFileSync(pinPath, "utf8")));
  mkdirSync(dir);
  const root = resolve(dir);
  for (const asset of pin.assets) {
    const target = resolve(root, asset.name);
    if (relative(root, target) !== asset.name) throw new Stop(EXIT.INPUT, `asset path escapes work dir: ${asset.name}`);
    const url = `https://github.com/${pin.repository}/releases/download/${pin.tag}/${asset.name}`;
    let bytes;
    for (let attempt = 0; attempt < 3 && !bytes; attempt += 1) {
      try {
        const res = await fetchImpl(url, { redirect: "follow" });
        if (res.ok) bytes = Buffer.from(await res.arrayBuffer());
      } catch {
        // retry fetch failures only
      }
    }
    if (!bytes) throw new Stop(EXIT.INPUT, `fetch failed: ${asset.name}`);
    // digest は書く前にメモリ上で照合する。不一致の bytes は disk に載せない。
    if (`sha256:${sha(bytes)}` !== asset.sha256) throw new Stop(EXIT.PIN, `digest mismatch: ${asset.name}`);
    writeFileSync(target, bytes);
  }
  log(`pin verified: ${pin.tag}`);
  return pin;
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function activeIdentity(consumer) {
  const pointer = readJson(join(consumer, ".ut-tdd/runtime/activation/active.json"));
  const manifest = readJson(join(pointer.bundle_path, "bundle-manifest.json"));
  return { pointer, bundlePath: pointer.bundle_path, esm: manifest.identity.compiled_esm_digest };
}

function smoke(consumer) {
  const r = run("node", [".ut-tdd/bin/ut-tdd.mjs", "doctor", "--setup-smoke"], { cwd: consumer });
  const m = /checked=(\d+), failed=(\d+)/.exec(r.stdout);
  return { exit: r.status, checked: m ? Number(m[1]) : -1, failed: m ? Number(m[2]) : -1 };
}

// Builds the post-restructure 5 assets from the source (same sequence as release-upgrade.yml, CI-only, never published).
function buildPostAssets(sourceDir, work, log) {
  const home = join(work, "privacy-home");
  mkdirSync(home, { recursive: true });
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  must("synthetic denylist", "node", [join(sourceDir, "tests/support/release-upgrade-ci-home.ts"), home], { env });
  const pack = join(work, "pack");
  const out = join(work, "post-assets");
  const cli = join(sourceDir, "src/cli.ts");
  const sourceSha = must("source sha", "git", ["rev-parse", "HEAD"], { cwd: sourceDir }).trim();
  must("clone pack", "git", ["-c", "core.autocrlf=false", "clone", "--quiet", "https://github.com/unison-ai-product/UT-TDD_AGENT-HARNESS-Pack.git", pack]);
  for (const [k, v] of [["core.autocrlf", "false"], ["user.name", "UT-TDD restructure acceptance"], ["user.email", "acceptance@example.invalid"]]) {
    must("git config", "git", ["-C", pack, "config", k, v]);
  }
  const packMain = must("pack main", "git", ["-C", pack, "rev-parse", "HEAD"]).trim();
  must("sync-pack", "node", [cli, "distribution", "sync-pack", "--repo-dir", pack, "--tag", CURRENT_TAG, "--prune-local", "--json"], { env });
  must("add", "git", ["-C", pack, "add", "-A"]);
  must("chmod", "git", ["-C", pack, "update-index", "--chmod=+x", "--", "scripts/ut-tdd", "scripts/git-hooks/pre-push"]);
  must("C1", "git", ["-C", pack, "commit", "--quiet", "-m", `chore: sync clean pack ${CURRENT_TAG}`, "-m", `Source-Commit: ${sourceSha}`]);
  const c1 = must("c1 sha", "git", ["-C", pack, "rev-parse", "HEAD"]).trim();
  must("c2-manifest", "node", [cli, "distribution", "c2-manifest", "--c1", c1, "--tag", CURRENT_TAG, "--previous", packMain, "--json"], { cwd: pack, env });
  must("add release", "git", ["-C", pack, "add", "--", "release/"]);
  must("C2", "git", ["-C", pack, "commit", "--quiet", "-m", `chore: release manifest ${CURRENT_TAG}`]);
  must("tag", "git", ["-C", pack, "tag", CURRENT_TAG]);
  mkdirSync(out, { recursive: true });
  const pkg = JSON.parse(must("package", "node", [cli, "distribution", "package", "--tag", CURRENT_TAG, "--out", out, "--json"], { cwd: pack, env }));
  const anchor = `sha256:${sha(readFileSync(join(out, `${CURRENT_TAG}.consumer.sha256`)))}`;
  const expectedEsm = readJson(join(out, `${CURRENT_TAG}.consumer-runtime.json`)).generation.compiled_esm_digest;
  log(`post assets built from source ${sourceSha} (C1 ${c1}, esm ${expectedEsm})`);
  return { out, anchor, sourceSha, c1, expectedEsm, packageKeys: Object.keys(pkg) };
}

// State captured from a real consumer; the judges below take only this, so negatives can be injected (L7 003-005).
export function captureState(consumer, bundlePath, skip) {
  const status = run("node", [".ut-tdd/bin/ut-tdd.mjs", "status"], { cwd: consumer });
  const settingsText = readFileSync(join(consumer, ".claude/settings.json"), "utf8");
  return {
    records: listTree(consumer, skip),
    settingsText,
    settings: JSON.parse(settingsText),
    esm: activeIdentity(consumer).esm,
    status: status.status,
    smoke: smoke(consumer),
    bundle: listTree(bundlePath),
    head: must("git", "git", ["rev-parse", "HEAD"], { cwd: consumer }).trim(),
  };
}

const verdict = (id, ok, detail = "") => ({ id, ok, detail });
const works = (s, minChecked, exactChecked) =>
  s.status === 0 && s.smoke.exit === 0 && s.smoke.failed === 0 && (exactChecked ? s.smoke.checked === minChecked : s.smoke.checked >= minChecked);

// Steps 5 (L6 section 3): records and settings kept, post version active and working, origin bundle and HEAD unchanged.
export function judgeUpgrade({ origin, before, after, originBundleAfter, expectedEsm }) {
  const lost = missingOrChanged(before.records, after.records);
  const sp = settingsProblems(origin, before.settings, after.settings);
  const bundleBad = missingOrChanged(before.bundle, originBundleAfter ?? after.bundle);
  return [
    verdict("003-records-kept", lost.length === 0, lost.slice(0, 5).join(", ")),
    verdict("003-settings-kept", sp.length === 0, sp.join("; ")),
    verdict(
      "004-active-is-post",
      typeof expectedEsm === "string" && expectedEsm !== "" && after.esm !== before.esm && after.esm === expectedEsm,
      after.esm === before.esm ? `esm=${after.esm} equals origin` : `esm=${after.esm} expected=${expectedEsm}`,
    ),
    verdict("004-post-works", works(after, before.smoke.checked, false), `status=${after.status} checked=${after.smoke.checked} failed=${after.smoke.failed}`),
    verdict("004-origin-bundle-kept", bundleBad.length === 0 && (originBundleAfter ?? after.bundle).size === before.bundle.size, bundleBad.slice(0, 5).join(", ")),
    verdict("004-in-place", after.head === before.head, "consumer HEAD unchanged"),
  ];
}

// Step 7: the rolled-back consumer equals the pre-upgrade one.
export function judgeRollback({ before, after }) {
  const lost = missingOrChanged(before.records, after.records);
  return [
    verdict("005-active-is-origin", after.esm === before.esm, `esm=${after.esm}`),
    verdict("005-settings-cmp", after.settingsText === before.settingsText, "settings.json byte-identical to the pre-upgrade copy"),
    verdict("005-records-kept", lost.length === 0, lost.slice(0, 5).join(", ")),
    verdict("005-origin-works-again", works(after, before.smoke.checked, true), `status=${after.status} checked=${after.smoke.checked} failed=${after.smoke.failed}`),
  ];
}

// One origin: steps 2..7 of L6 section 3.
export async function runOrigin({ origin, work, post, pinPath, log }) {
  const steps = [];
  const t0 = Date.now();
  const mark = (id, ok, detail) => {
    steps.push({ id, ok, detail, seconds: Math.round((Date.now() - t0) / 1000) });
    log(`${origin} ${id}: ${ok ? "ok" : "FAIL"}${detail ? ` - ${detail}` : ""}`);
    if (!ok) throw new Stop(EXIT.CHECK, `${origin} ${id}: ${detail}`);
  };
  const markAll = (verdicts) => {
    for (const v of verdicts) steps.push({ ...v, seconds: Math.round((Date.now() - t0) / 1000) });
    const bad = verdicts.filter((v) => !v.ok);
    for (const v of verdicts) log(`${origin} ${v.id}: ${v.ok ? "ok" : "FAIL"}${v.detail ? ` - ${v.detail}` : ""}`);
    if (bad.length > 0) throw new Stop(EXIT.CHECK, `${origin} ${bad.map((v) => v.id).join(", ")}: ${bad[0].detail}`);
  };
  try {
    const originDir = join(work, `${origin}-assets`);
    const pin = await fetchOrigin(pinPath, originDir, log);
    const consumer = join(work, `${origin}-consumer`);
    mkdirSync(consumer);
    const g = (...a) => must("git", "git", a, { cwd: consumer });
    g("init", "--initial-branch=main");
    g("config", "user.name", "UT-TDD restructure acceptance");
    g("config", "user.email", "acceptance@example.invalid");
    g("config", "core.autocrlf", "false");
    g("remote", "add", "origin", "https://github.com/ut-tdd-fixture/restructure-upgrade-acceptance.git");
    writeFileSync(join(consumer, "README.md"), "# Disposable restructure-upgrade consumer\n");
    g("add", "README.md");
    g("commit", "-m", "test: initialize disposable consumer");
    writeFileSync(join(consumer, ".git/info/exclude"), "\n.ut-tdd/\n", { flag: "a" });
    must("origin setup", "node", [join(originDir, `${pin.tag}.ut-tdd.mjs`), "setup", "--solo", "--consumer-runtime-release", originDir, "--expected-consumer-digest", pin.consumer_anchor], { cwd: consumer });
    const settingsPath = join(consumer, ".claude/settings.json");
    // Seed: a user setting, a tracked consumer record, an untracked runtime-side record.
    const seeded = readJson(settingsPath);
    seeded[SEED_KEY] = "kept";
    writeFileSync(settingsPath, `${JSON.stringify(seeded, null, 2)}\n`);
    mkdirSync(join(consumer, "docs/records"), { recursive: true });
    writeFileSync(join(consumer, "docs/records/acceptance-seed.md"), "# seeded consumer record\n");
    mkdirSync(join(consumer, ".ut-tdd/records"), { recursive: true });
    writeFileSync(join(consumer, ".ut-tdd/records/acceptance-seed.json"), '{"seed":"record"}\n');
    g("add", "-A");
    g("commit", "-m", "test: record origin setup and seeded records");
    const skip = [".git", ".ut-tdd/runtime", ".ut-tdd/bin", ".claude/settings.json"];
    const originBundlePath = activeIdentity(consumer).bundlePath;
    const before = captureState(consumer, originBundlePath, skip);
    mark("002-origin-works", works(before, 0, false), `status=${before.status} checked=${before.smoke.checked} failed=${before.smoke.failed}`);
    const saved = join(work, `${origin}-saved`);
    mkdirSync(saved);
    cpSync(join(consumer, ".ut-tdd/runtime/activation/active.json"), join(saved, "active.json"));
    cpSync(settingsPath, join(saved, "settings.json"));

    // Step 4: in-place upgrade (same root, no clone).
    must("upgrade setup", "node", [join(post.out, `${CURRENT_TAG}.ut-tdd.mjs`), "setup", "--solo", "--consumer-runtime-release", post.out, "--expected-consumer-digest", post.anchor], { cwd: consumer });
    const afterUp = captureState(consumer, originBundlePath, skip);
    markAll(judgeUpgrade({ origin, before, after: afterUp, expectedEsm: post.expectedEsm }));

    // Step 6: rollback (the documented pointer restore; active.json is read-only).
    const active = join(consumer, ".ut-tdd/runtime/activation/active.json");
    rmSync(active, { force: true });
    cpSync(join(saved, "active.json"), active);
    cpSync(join(saved, "settings.json"), settingsPath);
    markAll(judgeRollback({ before, after: captureState(consumer, originBundlePath, skip) }));
    return { origin, exit: EXIT.PASS, steps, smoke: { origin: before.smoke, post: afterUp.smoke } };
  } catch (error) {
    if (!(error instanceof Stop)) throw error;
    return { origin, exit: error.code, error: error.message, steps };
  }
}

function parseArgs(argv) {
  const args = { origin: "both", rehearse: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--rehearse-without-restructure") args.rehearse = true;
    else if (["--source-dir", "--work", "--origin", "--evidence"].includes(a)) args[a.slice(2).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = argv[++i];
    else throw new Stop(EXIT.INPUT, `unknown argument: ${a}`);
  }
  return args;
}

export async function main(argv) {
  const log = (m) => process.stderr.write(`[at-083] ${m}\n`);
  const started = Date.now();
  let results = [];
  let exit;
  let post;
  let args;
  try {
    args = parseArgs(argv);
    if (!args.sourceDir || !args.work) throw new Stop(EXIT.INPUT, "usage: --source-dir <repo> --work <new empty dir> [--origin canary14|canary15|both] [--evidence file] [--rehearse-without-restructure]");
    const sourceDir = resolve(args.sourceDir);
    const work = resolve(args.work);
    const origins = args.origin === "both" ? [...ORIGINS] : [args.origin];
    if (origins.some((o) => !ORIGINS.includes(o))) throw new Stop(EXIT.INPUT, `unknown origin: ${args.origin}`);
    // 入力エラーは P0 の成否より先に判定する (既存の work は P0 が未達でも exit 2)。作成は下の mkdir で排他的に行う。
    if (existsSync(work)) throw new Stop(EXIT.INPUT, `work directory already exists: ${work}`);
    const pre = checkRestructurePrecondition(sourceDir);
    log(`P0: table=${pre.present} remainingFrom=${pre.remainingFrom.length}`);
    if (!pre.ok && !args.rehearse) {
      results = origins.map((origin) => ({ origin, exit: EXIT.NO_POST, error: pre.present ? `moved sources remain: ${pre.remainingFrom.slice(0, 5).join(", ")}` : "no production move table: post-restructure version does not exist" }));
      exit = combineOrigins(results);
    } else {
      mkdirSync(dirname(work), { recursive: true });
      try {
        mkdirSync(work); // 既存なら EEXIST。存在確認と作成を分けない。
      } catch (error) {
        if (error.code === "EEXIST") throw new Stop(EXIT.INPUT, `work directory already exists: ${work}`);
        throw error;
      }
      post = buildPostAssets(sourceDir, work, log);
      for (const origin of origins) {
        results.push(await runOrigin({ origin, work, post, pinPath: join(sourceDir, `tests/fixtures/release-upgrade/${origin}-pin.json`), log }));
      }
      exit = combineOrigins(results);
    }
    const evidence = { schema: "ut-tdd.at-restructure-upgrade-083/v1", rehearsal: args.rehearse && !pre.ok, acceptance: exit === EXIT.PASS && pre.ok, exit, precondition: pre, post: post && { sourceSha: post.sourceSha, c1: post.c1 }, results, seconds: Math.round((Date.now() - started) / 1000) };
    if (args.evidence) {
      mkdirSync(dirname(resolve(args.evidence)), { recursive: true });
      writeFileSync(args.evidence, `${JSON.stringify(evidence, null, 2)}\n`);
    }
    process.stdout.write(`${JSON.stringify({ exit, acceptance: evidence.acceptance, rehearsal: evidence.rehearsal, origins: results.map((r) => ({ origin: r.origin, exit: r.exit, error: r.error })), seconds: evidence.seconds })}\n`);
    return exit;
  } catch (error) {
    if (!(error instanceof Stop)) throw error;
    process.stderr.write(`${error.message}\n`);
    return error.code;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2));
}
