import "../src/runtime/windows-hide.ts";
// UTV4-AC-083 (c)(e) acceptance (Issue #2421). Contract: dev/docs/design/harness/L6-function-design/restructure-upgrade-acceptance.md,
// oracles CANDIDATE-U-RSTUP-001..013 (dev/docs/test-design/harness/L7-unit/L7-restructure-upgrade-acceptance-test-design.md).
// An old-layout consumer installed from canary.14 / canary.15 is upgraded in place to the post-restructure version,
// must keep its records and settings, and must roll back. Same procedure and pin format as .github/workflows/release-upgrade.yml.
// Usage: node dev/scripts/at-restructure-upgrade-083.mjs --source-dir <repo> --work <new empty dir> [--origin canary14|canary15|both]
//        [--evidence <file>] [--rehearse-without-restructure]
// Exit: 0 pass, 1 check failed, 2 input/fetch error, 3 pin mismatch, 4 no post-restructure version (P0).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  closeSync,
  cpSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { HOOK_COMPAT_PATHS, movedLogicalRoot } from "../src/git/logical-root-placement.ts";
import {
  guardBootstrapHookArgs,
  hookTimeoutSeconds,
  previousGuardBootstrapHookArgs,
} from "../src/lint/project-hook.ts";

export const EXIT = Object.freeze({ PASS: 0, CHECK: 1, INPUT: 2, PIN: 3, NO_POST: 4 });
export const ORIGINS = Object.freeze(["canary14", "canary15"]);
const MOVE_TABLE_DIR = "docs/governance/candidates/v4-roadmap/migration";
const REPOSITORY_PLACEMENT = "dev/docs/design/harness/L4-basic-design/repository-placement.md";
const VERIFIER_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
// L6 section 3 step 1: Git blob IDs of the two old hook entries. Changing the wrapper bytes needs a contract revision.
const HOOK_ENTRY_BLOBS = {
  "scripts/git-hooks/commit-msg": "deb9c0df70a1d9301226902a8278941042109bff",
  "scripts/git-hooks/pre-push": "5b380910e6fb2ed76cd32aa3318bafacaa71fb35",
};
const SEED_KEY = "acceptanceSeed";
const CURRENT_TAG = "v0.2.0-canary.99";
const sha = (buf) => createHash("sha256").update(buf).digest("hex");

class Stop extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// The verification-side L4 frozen-table row is the durable T0 authority; post-cutover pins may retire.
export function readFrozenMoveTablePin(verifierRoot = VERIFIER_ROOT) {
  let text;
  try {
    text = readFileSync(join(verifierRoot, REPOSITORY_PLACEMENT), "utf8");
  } catch {
    return undefined;
  }
  const sections = text.split("**凍結した表の一覧**");
  if (sections.length !== 2) return undefined;
  const lines = (sections[1] ?? "").split(/\r?\n/);
  const header = lines.indexOf(
    "| 版 (表の file) | digest (git blob の sha256) | `base_commit` | 用途 | 凍結 |",
  );
  if (header < 0 || lines[header + 1]?.trim() !== "|---|---|---|---|---|") return undefined;
  const rows = [];
  for (let index = header + 2; lines[index]?.trim().startsWith("|"); index += 1) {
    const row = lines[index].trim();
    if (/superseded/i.test(row)) continue;
    const cells = row
      .split("|")
      .slice(1, -1)
      .map((cell) => cell.trim().replace(/^`|`$/g, ""));
    if (cells.length !== 5) continue;
    const [tablePath, digest, baseCommit] = cells;
    if (
      !tablePath ||
      !new RegExp(`^${MOVE_TABLE_DIR}/issue\\d+-move-table-production(?:-[A-Za-z0-9._-]+)?\\.json$`).test(tablePath) ||
      !digest ||
      !/^[0-9a-f]{64}$/.test(digest) ||
      !baseCommit ||
      !/^[0-9a-f]{40}$/.test(baseCommit)
    )
      continue;
    rows.push({ tablePath, digest, baseCommit });
  }
  return rows.length === 1 ? rows[0] : undefined;
}

function gitBlobAtHead(root, rel) {
  const result = spawnSync("git", ["-C", root, "cat-file", "blob", `HEAD:${rel}`], {
    encoding: null,
    windowsHide: true,
  });
  return result.status === 0 && Buffer.isBuffer(result.stdout) ? result.stdout : undefined;
}

function inspectSourceGitState(root) {
  const tree = spawnSync("git", ["-C", root, "ls-tree", "-rz", "HEAD"], {
    encoding: null,
    windowsHide: true,
  });
  if (tree.status !== 0 || !Buffer.isBuffer(tree.stdout)) {
    return { error: "source HEAD tree is unavailable", tracked: new Map() };
  }
  const worktreeDiff = spawnSync("git", ["-C", root, "diff", "--quiet", "HEAD", "--"], {
    encoding: "utf8",
    windowsHide: true,
  });
  const indexDiff = spawnSync("git", ["-C", root, "diff", "--cached", "--quiet", "HEAD", "--"], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (worktreeDiff.status === 1 || indexDiff.status === 1) {
    return {
      error: "source has uncommitted changes to tracked files",
      tracked: new Map(),
    };
  }
  if (worktreeDiff.status !== 0 || indexDiff.status !== 0) {
    return {
      error: "source tracked-file status is unavailable",
      tracked: new Map(),
    };
  }
  return {
    error: undefined,
    // path -> "<mode> <type> <blob id>"
    tracked: new Map(
      tree.stdout
        .toString("utf8")
        .split("\0")
        .filter(Boolean)
        .map((line) => {
          const tab = line.indexOf("\t");
          return [line.slice(tab + 1), line.slice(0, tab)];
        }),
    ),
  };
}

// CANDIDATE-U-RSTUP-012: the old side is exactly the two known wrappers, and both forward to tracked executables.
function hasExactHookEntries(sourceRoot, tracked) {
  const oldRoot = `${HOOK_COMPAT_PATHS[0].split("/")[0]}/`;
  const expected = [...HOOK_COMPAT_PATHS].sort();
  const oldTracked = [...tracked.keys()].filter((path) => path.startsWith(oldRoot)).sort();
  if (!isDeepStrictEqual(oldTracked, expected)) return false;
  const oldDir = join(sourceRoot, oldRoot);
  if (!existsSync(oldDir)) return false;
  const onDisk = [...listTree(oldDir).keys()].map((rel) => `${oldRoot}${rel}`).sort();
  if (!isDeepStrictEqual(onDisk, expected)) return false;
  return HOOK_COMPAT_PATHS.every((path) => {
    const target = `${movedLogicalRoot("scripts")}/${path.slice(oldRoot.length)}`;
    return (
      tracked.get(path) === `100755 blob ${HOOK_ENTRY_BLOBS[path]}` &&
      tracked.get(target)?.startsWith("100755 blob ") === true &&
      lstatSync(join(sourceRoot, target), { throwIfNoEntry: false })?.isFile() === true
    );
  });
}

function remainingMoves(sourceRoot, moves, tracked) {
  const hookEntriesOnly = hasExactHookEntries(sourceRoot, tracked);
  const trackedPaths = [...tracked.keys()];
  const remains = (from) => {
    if (typeof from !== "string") return true;
    const path = from.replace(/\/$/, "");
    const covers = (candidate) => candidate === path || candidate.startsWith(`${path}/`);
    if (hookEntriesOnly && HOOK_COMPAT_PATHS.some(covers)) return false;
    return trackedPaths.some(covers) || existsSync(join(sourceRoot, ...from.split("/")));
  };
  return moves.filter((move) => remains(move?.from)).map((move) => move?.from ?? "<invalid move.from>");
}

// The source's own copy of the frozen table: { table } when it is the pinned one, otherwise { problem }.
function readPinnedTable(sourceRoot, pin) {
  const blobBytes = gitBlobAtHead(sourceRoot, pin.tablePath);
  const tableSha256 = blobBytes ? sha(blobBytes) : undefined;
  const workingBytes = readFileSync(join(sourceRoot, ...pin.tablePath.split("/")));
  if (!blobBytes || !workingBytes.equals(blobBytes) || tableSha256 !== pin.digest)
    return {
      tableSha256,
      expectedTableSha256: pin.digest,
      problem: "source table Git blob does not match the verification-side frozen digest",
    };
  let table;
  try {
    table = JSON.parse(blobBytes.toString("utf8"));
  } catch {
    return { tableSha256, problem: "frozen source table is not valid JSON" };
  }
  if (table.base_commit !== pin.baseCommit || !Array.isArray(table.moves))
    return { tableSha256, problem: "frozen source table base_commit or moves is invalid" };
  return { tableSha256, table };
}

const refused = (reason, known = {}) => ({
  present: false,
  remainingFrom: [],
  ok: false,
  tables: [],
  ...known,
  reason,
});

// P0 (CANDIDATE-U-RSTUP-001/011): only the verifier-side, non-superseded T0 table is eligible.
export function checkRestructurePrecondition(sourceRoot) {
  const pin = readFrozenMoveTablePin();
  if (!pin) return refused("verification-side frozen production table row is missing or ambiguous");
  const { tablePath, baseCommit } = pin;
  if (!existsSync(join(sourceRoot, ...tablePath.split("/"))))
    return refused("verification-side frozen T0 table is missing from source");
  const found = { present: true, tables: [tablePath], tablePath };
  const gitState = inspectSourceGitState(sourceRoot);
  if (gitState.error) return refused(gitState.error, { ...found, inputError: true });
  const { table, problem, ...digests } = readPinnedTable(sourceRoot, pin);
  if (problem) return refused(problem, { ...found, ...digests, baseCommit });
  const remainingFrom = remainingMoves(sourceRoot, table.moves, gitState.tracked);
  return {
    ...found,
    ...digests,
    baseCommit,
    remainingFrom,
    ok: remainingFrom.length === 0,
    reason: remainingFrom.length ? "moved sources remain in source tree" : undefined,
  };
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

const ADAPTER_MARKERS = ["<!-- UT-TDD:managed:start -->", "<!-- UT-TDD:managed:end -->"];
const BLOCK_FILES = new Map([
  ["AGENTS.md", ADAPTER_MARKERS],
  ["CLAUDE.md", ADAPTER_MARKERS],
  [".claude/CLAUDE.md", ADAPTER_MARKERS],
  [".gitignore", ["# UT-TDD:skill-assets:start", "# UT-TDD:skill-assets:end"]],
]);
// consumer-runtime-update.md section 3.3: the only existing whole files an upgrade rewrites.
const isRefreshedOutput = (rel) =>
  rel.startsWith(".ut-tdd/assets/skills/") || rel === ".github/workflows/harness-check.yml";

function splitBlock(text, [start, end]) {
  const parts = typeof text === "string" ? text.split(start) : [];
  const rest = parts.length === 2 ? parts[1].split(end) : [];
  return rest.length === 2 ? { head: parts[0], managed: rest[0], tail: rest[1] } : undefined;
}

function blockKept(rel, before, after, post) {
  const [old, now, fresh] = [before, after, post].map((state) =>
    splitBlock(state.texts?.[rel], BLOCK_FILES.get(rel)),
  );
  if (!old || !now || !fresh) return false;
  // setup ends the file with a newline when the consumer's text did not.
  const tail = old.tail.endsWith("\n") ? old.tail : `${old.tail}\n`;
  const mode = (state) => state.records.get(rel)?.split(" ")[0];
  return (
    mode(after) !== undefined &&
    mode(after) === mode(before) &&
    now.managed === fresh.managed &&
    now.head === old.head &&
    now.tail === tail
  );
}

// Expected value of one file by owner (L6 section 3 step 3); undefined means nobody owns it.
function expectedRecord(rel, before, { origin, post }) {
  const kept = before.records.get(rel);
  if (kept === undefined) return post.records.get(rel);
  const inBoth = origin.records.has(rel) && post.records.has(rel);
  return inBoth && isRefreshedOutput(rel) ? post.records.get(rel) : kept;
}

// Paths whose state is not the expected one, for both the upgraded and the rolled-back consumer.
function recordProblems(before, after, fresh) {
  if (!fresh?.origin?.records || !fresh?.post?.records) return ["fresh-install outputs are missing"];
  const rels = new Set([
    ...before.records.keys(),
    ...after.records.keys(),
    ...fresh.post.records.keys(),
  ]);
  return [...rels].filter((rel) => {
    if (BLOCK_FILES.has(rel)) return !blockKept(rel, before, after, fresh.post);
    const expected = expectedRecord(rel, before, fresh);
    return expected === undefined || after.records.get(rel) !== expected;
  });
}

// Existing outputs an upgrade leaves at the old version although a fresh install would differ (evidence only).
export function keptOldOutputs(beforeRecords, { origin, post }) {
  return [...post.records.keys()]
    .filter(
      (rel) =>
        beforeRecords.has(rel) &&
        origin.records.has(rel) &&
        origin.records.get(rel) !== post.records.get(rel) &&
        !BLOCK_FILES.has(rel) &&
        !isRefreshedOutput(rel),
    )
    .sort();
}

const STOCK_GUARD_TRANSITIONS = [
  {
    id: "agent-guard",
    matcher: "Agent|Task",
    statusMessage: "agent-guard: generic subagent type and model check",
  },
  {
    id: "work-guard",
    matcher: "Edit|Write|MultiEdit",
    statusMessage: "work-guard: foreign edit protection",
  },
];

function guardEntry({ id, matcher, statusMessage }, args) {
  return {
    matcher,
    hooks: [
      {
        type: "command",
        command: "node",
        args: [...args],
        timeout: hookTimeoutSeconds(id),
        onFailure: "block",
        statusMessage,
      },
    ],
  };
}

function expectedCanary14Settings(before) {
  const expected = JSON.parse(JSON.stringify(before));
  const entries = expected.hooks?.PreToolUse;
  if (!Array.isArray(entries)) return expected;
  expected.hooks.PreToolUse = entries.map((entry) => {
    const transition = STOCK_GUARD_TRANSITIONS.find(
      (candidate) => candidate.matcher === entry?.matcher,
    );
    if (!transition) return entry;
    const prior = guardEntry(transition, previousGuardBootstrapHookArgs(transition.id));
    // canary.14's known prior differs only by the published bootstrap argv; every field is exact.
    prior.hooks[0].timeout = 60;
    return isDeepStrictEqual(entry, prior)
      ? guardEntry(transition, guardBootstrapHookArgs(transition.id))
      : entry;
  });
  return expected;
}

// canary15 is byte-value stable; canary14 permits only the exact known stock guard migration.
export function settingsProblems(origin, before, after) {
  const expected = origin === "canary14" ? expectedCanary14Settings(before) : before;
  const problems = [];
  if (after?.[SEED_KEY] !== before?.[SEED_KEY]) problems.push(`user setting ${SEED_KEY} not kept`);
  if (!isDeepStrictEqual(expected, after)) problems.push("settings changed outside the fixed allowlist");
  return problems;
}

export function combineOrigins(results) {
  if (!Array.isArray(results) || results.length === 0) return EXIT.INPUT;
  const suppliedOrigins = results.map((result) => result?.origin);
  if (
    suppliedOrigins.some((origin) => !ORIGINS.includes(origin)) ||
    new Set(suppliedOrigins).size !== suppliedOrigins.length ||
    results.some(
      (result) => !Number.isInteger(result?.exit) || !Object.values(EXIT).includes(result.exit),
    )
  )
    return EXIT.INPUT;
  const bad = results.map((r) => r.exit).filter((c) => c !== EXIT.PASS);
  if (bad.length > 0) return Math.max(...bad);
  // A successful diagnostic for one origin is not the two-origin acceptance.
  return suppliedOrigins.length === ORIGINS.length ? EXIT.PASS : EXIT.CHECK;
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", windowsHide: true, ...opts });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function must(label, cmd, args, opts, code = EXIT.CHECK) {
  const r = run(cmd, args, opts);
  if (r.status !== 0) {
    throw new Stop(code, `${label} failed (exit ${r.status}): ${(r.stderr || r.stdout).slice(-1500)}`);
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

// L6 section 4: consumers never see the real HOME.
export function isolatedEnv(work) {
  const home = join(work, "consumer-home");
  return { ...process.env, HOME: home, USERPROFILE: home };
}

function smoke(consumer, env) {
  const r = run("node", [".ut-tdd/bin/ut-tdd.mjs", "doctor", "--setup-smoke"], { cwd: consumer, env });
  const m = /checked=(\d+), failed=(\d+)/.exec(r.stdout);
  return { exit: r.status, checked: m ? Number(m[1]) : -1, failed: m ? Number(m[2]) : -1 };
}

// release-upgrade.yml と同じ runbook の step (#2272、L6 契約 6): 使い捨ての Pack clone の package.json version を tag に揃える。
// 揃えないと distribution package が consumer_runtime_release_version_mismatch で止まる。
export function alignPackVersion(pack, tag) {
  const file = join(pack, "package.json");
  const json = readJson(file);
  json.version = tag.replace(/^v/, "");
  writeFileSync(file, `${JSON.stringify(json, null, 2)}\n`);
}

// sync-pack は source を process.cwd() から読み、Source-Commit も cwd の HEAD になる。cwd は必ず sourceDir にする。
export function syncPack({ cli, pack, sourceDir, env, tag = CURRENT_TAG }, exec = must) {
  exec("sync-pack", "node", [cli, "distribution", "sync-pack", "--repo-dir", pack, "--tag", tag, "--prune-local", "--json"], { cwd: sourceDir, env });
  alignPackVersion(pack, tag);
}

const ciHomeHelper = (sourceDir) => join(sourceDir, "dev/tests/support/release-upgrade-ci-home.ts");
const pinFile = (sourceDir, origin) => join(sourceDir, `dev/tests/fixtures/release-upgrade/${origin}-pin.json`);

// Builds the post-restructure 5 assets from the source (same sequence as release-upgrade.yml, CI-only, never published).
function buildPostAssets(sourceDir, work, log) {
  const home = join(work, "privacy-home");
  mkdirSync(home, { recursive: true });
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  must("synthetic denylist", "node", [ciHomeHelper(sourceDir), home], { env }, EXIT.INPUT);
  const pack = join(work, "pack");
  const out = join(work, "post-assets");
  const cli = join(sourceDir, "src/cli.ts");
  const sourceSha = must("source sha", "git", ["rev-parse", "HEAD"], { cwd: sourceDir }, EXIT.INPUT).trim();
  must("clone pack", "git", ["-c", "core.autocrlf=false", "clone", "--quiet", "https://github.com/unison-ai-product/UT-TDD_AGENT-HARNESS-Pack.git", pack], undefined, EXIT.INPUT);
  for (const [k, v] of [["core.autocrlf", "false"], ["user.name", "UT-TDD restructure acceptance"], ["user.email", "acceptance@example.invalid"]]) {
    must("git config", "git", ["-C", pack, "config", k, v]);
  }
  const packMain = must("pack main", "git", ["-C", pack, "rev-parse", "HEAD"]).trim();
  syncPack({ cli, pack, sourceDir, env });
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
  const release = { dir: out, tag: CURRENT_TAG, anchor };
  const fresh = freshInstall(join(work, "post-fresh"), release, isolatedEnv(work));
  return { release, fresh, sourceSha, c1, expectedEsm, packageKeys: Object.keys(pkg) };
}

// launcher (.ut-tdd/bin) も記録に含める: 版上げは書き換えない (consumer-runtime-update.md section 3.3)。
const NOT_RECORDS = [".git", ".ut-tdd/runtime", ".claude/settings.json"];

function captureFiles(consumer) {
  const texts = {};
  for (const rel of BLOCK_FILES.keys())
    if (existsSync(join(consumer, rel))) texts[rel] = readFileSync(join(consumer, rel), "utf8");
  return { records: listTree(consumer, NOT_RECORDS), texts };
}

function createConsumer(consumer, env) {
  mkdirSync(consumer);
  mkdirSync(env.HOME, { recursive: true });
  const g = (...a) => must("git", "git", a, { cwd: consumer, env });
  g("init", "--initial-branch=main");
  g("config", "user.name", "UT-TDD restructure acceptance");
  g("config", "user.email", "acceptance@example.invalid");
  g("config", "core.autocrlf", "false");
  g("remote", "add", "origin", "https://github.com/ut-tdd-fixture/restructure-upgrade-acceptance.git");
  writeFileSync(join(consumer, "README.md"), "# Disposable restructure-upgrade consumer\n");
  g("add", "README.md");
  g("commit", "-m", "test: initialize disposable consumer");
  writeFileSync(join(consumer, ".git/info/exclude"), "\n.ut-tdd/\n", { flag: "a" });
  return g;
}

function setupConsumer(label, consumer, { dir, tag, anchor }, env) {
  must(label, "node", [join(dir, `${tag}.ut-tdd.mjs`), "setup", "--solo", "--consumer-runtime-release", dir, "--expected-consumer-digest", anchor], { cwd: consumer, env });
}

// What a release writes into an empty consumer: the expected values for the judges (files present before setup excluded).
function freshInstall(consumer, release, env) {
  createConsumer(consumer, env);
  const existing = listTree(consumer, NOT_RECORDS);
  setupConsumer("fresh setup", consumer, release, env);
  const files = captureFiles(consumer);
  for (const rel of existing.keys()) files.records.delete(rel);
  return files;
}

// Consumer-owned lines outside the managed parts (order, duplicates and negation matter in .gitignore).
function seedUserLines(consumer) {
  for (const [rel, [start]] of BLOCK_FILES) {
    const path = join(consumer, rel);
    const [head, tail] = start.startsWith("#")
      ? ["build/\n!build/keep\n", "build/\n*.acceptance-tmp\n"]
      : ["# Consumer notes\n\n", "\nConsumer rule kept outside the managed block.\n"];
    writeFileSync(path, `${head}${readFileSync(path, "utf8")}${tail}`);
  }
}

// State captured from a real consumer; the judges below take only this, so negatives can be injected (L7 003-005).
export function captureState(consumer, bundlePath, env) {
  const status = run("node", [".ut-tdd/bin/ut-tdd.mjs", "status"], { cwd: consumer, env });
  const settingsText = readFileSync(join(consumer, ".claude/settings.json"), "utf8");
  return {
    ...captureFiles(consumer),
    settingsText,
    settings: JSON.parse(settingsText),
    esm: activeIdentity(consumer).esm,
    status: status.status,
    smoke: smoke(consumer, env),
    bundle: listTree(bundlePath),
    head: must("git", "git", ["rev-parse", "HEAD"], { cwd: consumer }).trim(),
  };
}

const verdict = (id, ok, detail = "") => ({ id, ok, detail });
const works = (s, minChecked, exactChecked) =>
  s.status === 0 && s.smoke.exit === 0 && s.smoke.failed === 0 && (exactChecked ? s.smoke.checked === minChecked : s.smoke.checked >= minChecked);

// Steps 5 (L6 section 3): records and settings kept, post version active and working, origin bundle and HEAD unchanged.
export function judgeUpgrade({ origin, before, after, originBundleAfter, expectedFromFreshInstall, expectedEsm }) {
  const lost = recordProblems(before, after, expectedFromFreshInstall);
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

// Step 7: pointer and settings are back; the manual rollback leaves the refreshed outputs at the post version.
export function judgeRollback({ before, after, expectedFromFreshInstall }) {
  const lost = recordProblems(before, after, expectedFromFreshInstall);
  return [
    verdict("005-active-is-origin", after.esm === before.esm, `esm=${after.esm}`),
    verdict("005-settings-cmp", after.settingsText === before.settingsText, "settings.json byte-identical to the pre-upgrade copy"),
    verdict("005-records-kept", lost.length === 0, lost.slice(0, 5).join(", ")),
    verdict("005-origin-works-again", works(after, before.smoke.checked, true), `status=${after.status} checked=${after.smoke.checked} failed=${after.smoke.failed}`),
  ];
}

// Collects the verdicts of one origin; the first failing group stops the origin with exit 1.
function stepRecorder(origin, log) {
  const steps = [];
  const t0 = Date.now();
  const markAll = (verdicts) => {
    for (const v of verdicts) {
      steps.push({ ...v, seconds: Math.round((Date.now() - t0) / 1000) });
      log(`${origin} ${v.id}: ${v.ok ? "ok" : "FAIL"}${v.detail ? ` - ${v.detail}` : ""}`);
    }
    const bad = verdicts.filter((v) => !v.ok);
    if (bad.length > 0) throw new Stop(EXIT.CHECK, `${origin} ${bad.map((v) => v.id).join(", ")}: ${bad[0].detail}`);
  };
  return { steps, markAll };
}

const settingsOf = (consumer) => join(consumer, ".claude/settings.json");
const pointerOf = (consumer) => join(consumer, ".ut-tdd/runtime/activation/active.json");
const recordList = ({ records }) => [...records.entries()].sort(([a], [b]) => a.localeCompare(b));

// Steps 2 and 3: origin setup, then a user setting, a tracked record, an untracked runtime-side record and user lines.
function installAndSeed(consumer, release, env) {
  const g = createConsumer(consumer, env);
  setupConsumer("origin setup", consumer, release, env);
  const seeded = readJson(settingsOf(consumer));
  seeded[SEED_KEY] = "kept";
  writeFileSync(settingsOf(consumer), `${JSON.stringify(seeded, null, 2)}\n`);
  mkdirSync(join(consumer, "docs/records"), { recursive: true });
  writeFileSync(join(consumer, "docs/records/acceptance-seed.md"), "# seeded consumer record\n");
  mkdirSync(join(consumer, ".ut-tdd/records"), { recursive: true });
  writeFileSync(join(consumer, ".ut-tdd/records/acceptance-seed.json"), '{"seed":"record"}\n');
  seedUserLines(consumer);
  g("add", "-A");
  g("commit", "-m", "test: record origin setup and seeded records");
}

function savePointer(consumer, saved) {
  mkdirSync(saved);
  cpSync(pointerOf(consumer), join(saved, "active.json"));
  cpSync(settingsOf(consumer), join(saved, "settings.json"));
}

// Step 6: the documented pointer restore (active.json is read-only, so it is removed first).
function restorePointer(consumer, saved) {
  rmSync(pointerOf(consumer), { force: true });
  cpSync(join(saved, "active.json"), pointerOf(consumer));
  cpSync(join(saved, "settings.json"), settingsOf(consumer));
}

// One origin: steps 2..7 of L6 section 3.
export async function runOrigin({ origin, work, post, pinPath, log }) {
  const { steps, markAll } = stepRecorder(origin, log);
  let verifiedPin;
  const recordEvidence = {};
  const env = isolatedEnv(work);
  try {
    const originDir = join(work, `${origin}-assets`);
    const pin = await fetchOrigin(pinPath, originDir, log);
    verifiedPin = pin;
    const consumer = join(work, `${origin}-consumer`);
    const saved = join(work, `${origin}-saved`);
    const release = { dir: originDir, tag: pin.tag, anchor: pin.consumer_anchor };
    const fresh = {
      origin: freshInstall(join(work, `${origin}-fresh`), release, env),
      post: post.fresh,
    };
    installAndSeed(consumer, release, env);
    const originBundlePath = activeIdentity(consumer).bundlePath;
    const before = captureState(consumer, originBundlePath, env);
    recordEvidence.before = recordList(before);
    markAll([verdict("002-origin-works", works(before, 0, false), `status=${before.status} checked=${before.smoke.checked} failed=${before.smoke.failed}`)]);
    savePointer(consumer, saved);

    // Step 4: in-place upgrade (same root, no clone).
    setupConsumer("upgrade setup", consumer, post.release, env);
    const afterUp = captureState(consumer, originBundlePath, env);
    recordEvidence.afterUpgrade = recordList(afterUp);
    recordEvidence.keptOldOutputs = keptOldOutputs(before.records, fresh);
    markAll(judgeUpgrade({ origin, before, after: afterUp, expectedFromFreshInstall: fresh, expectedEsm: post.expectedEsm }));

    restorePointer(consumer, saved);
    const afterRollback = captureState(consumer, originBundlePath, env);
    recordEvidence.afterRollback = recordList(afterRollback);
    markAll(judgeRollback({ before, after: afterRollback, expectedFromFreshInstall: fresh }));
    return {
      origin,
      exit: EXIT.PASS,
      pin: verifiedPin,
      records: recordEvidence,
      steps,
      smoke: { origin: before.smoke, post: afterUp.smoke },
    };
  } catch (error) {
    if (!(error instanceof Stop)) throw error;
    return {
      origin,
      exit: error.code,
      ...(verifiedPin ? { pin: verifiedPin } : {}),
      ...(Object.keys(recordEvidence).length ? { records: recordEvidence } : {}),
      error: error.message,
      steps,
    };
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

export function buildEvidence({ rehearse, exit, precondition, post, results, seconds }) {
  return {
    schema: "ut-tdd.at-restructure-upgrade-083/v1",
    rehearsal: rehearse && !precondition.ok,
    acceptance: exit === EXIT.PASS && precondition.ok,
    exit,
    precondition,
    frozenMoveTable: precondition.tablePath
      ? {
          path: precondition.tablePath,
          sha256: precondition.tableSha256,
          baseCommit: precondition.baseCommit,
        }
      : null,
    post: post && { sourceSha: post.sourceSha, c1: post.c1 },
    results,
    seconds,
  };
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
    if (pre.inputError) throw new Stop(EXIT.INPUT, pre.reason ?? "source Git state is invalid");
    log(
      `P0: table=${pre.present} path=${pre.tablePath ?? "<none>"} sha256=${pre.tableSha256 ?? "<unverified>"} remainingFrom=${pre.remainingFrom.length}`,
    );
    if (!pre.ok && !args.rehearse) {
      results = origins.map((origin) => ({
        origin,
        exit: EXIT.NO_POST,
        error: pre.reason ?? `moved sources remain: ${pre.remainingFrom.slice(0, 5).join(", ")}`,
      }));
      exit = combineOrigins(results);
    } else {
      // 入力の不足は work を作る前に exit 2 で止める (L6 §4: 2 = 取得・入力の誤り)。
      for (const need of [ciHomeHelper(sourceDir), ...origins.map((o) => pinFile(sourceDir, o))]) {
        if (!existsSync(need)) throw new Stop(EXIT.INPUT, `missing input in source: ${relative(sourceDir, need)}`);
      }
      mkdirSync(dirname(work), { recursive: true });
      try {
        mkdirSync(work); // 既存なら EEXIST。存在確認と作成を分けない。
      } catch (error) {
        if (error.code === "EEXIST") throw new Stop(EXIT.INPUT, `work directory already exists: ${work}`);
        throw error;
      }
      try {
        post = buildPostAssets(sourceDir, work, log);
      } catch (error) {
        if (!(error instanceof Stop)) throw error;
        // 更新先の asset が作れなければ、どの起点も版上げへ進まない。証跡は下で残す。
        log(`post assets: ${error.message}`);
        results = origins.map((origin) => ({ origin, exit: error.code, error: `post assets: ${error.message}` }));
      }
      for (const origin of post ? origins : []) {
        results.push(await runOrigin({ origin, work, post, pinPath: pinFile(sourceDir, origin), log }));
      }
      exit = combineOrigins(results);
    }
    const evidence = buildEvidence({
      rehearse: args.rehearse,
      exit,
      precondition: pre,
      post,
      results,
      seconds: Math.round((Date.now() - started) / 1000),
    });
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
