/**
 * 落とす前の自動修正の I/O adapter (UTV4-FR-084 / AC-100)。
 * 契約: dev/docs/design/harness/L6-function-design/autofix-before-fail.md (§4 処理の流れ)。
 * git は読み取りだけ (stage、commit、stash、checkout、reset をしない)。書くのは対象 file とその退避だけ。
 */

import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { logicalRootDirs } from "../shared/logical-roots.ts";
import {
  type AutofixResult,
  type AutofixTools,
  classifyTarget,
  emptyResult,
  exitCodeOf,
  finalizeResult,
  hasGeneratedMarker,
  mergeResults,
  planFile,
  renderAutofixResult,
  type ToolText,
} from "./autofix.ts";
import { writeWithBackup } from "./autofix-write.ts";

export interface AutofixOptions {
  cwd: string;
  check: boolean;
  base?: string;
  /** pre-push の stdin。無ければ `--base` か `origin/main` を起点にする。 */
  stdin?: string;
  json: boolean;
}

interface Range {
  base: string;
  target: string;
}

const ZERO_SHA = /^0+$/;
const BACKUP_NAME = /^(.+)\.autofix-orig\.([0-9a-f]{12})\.[A-Za-z0-9]+$/;
const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");
const _rand = (): string => randomBytes(4).toString("hex");

function git(root: string, args: string[]): Buffer | null {
  const run = spawnSync("git", args, {
    cwd: root,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    windowsHide: true,
    maxBuffer: 256 * 1024 * 1024,
  });
  return run.status === 0 && run.error === undefined ? run.stdout : null;
}

function gitText(root: string, args: string[]): string | null {
  return git(root, args)?.toString("utf8").trim() ?? null;
}

function failure(rule: string, subject: string, mode: AutofixResult["mode"]): AutofixResult {
  const result = emptyResult(mode);
  result.unfixable.push({ path: subject, rule });
  return finalizeResult(result);
}

/**
 * §4 の 1。`--base`、pre-push の stdin、`origin/main` の順で範囲を決める。
 * `--check` は `--base` (CI) か stdin を必須とし、無ければ空範囲として通さず fail-close。
 */
export function resolveRanges(
  root: string,
  opts: { base?: string; stdin?: string; check?: boolean },
): Range[] | { rule: string; subject: string } {
  const head = gitText(root, ["rev-parse", "HEAD"]);
  if (head === null) return { rule: "autofix-range-unavailable", subject: "HEAD" };
  const resolve = (ref: string): string | null =>
    gitText(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  if (opts.base !== undefined) {
    const base = resolve(opts.base);
    return base === null
      ? { rule: "autofix-range-unavailable", subject: opts.base }
      : [{ base, target: head }];
  }
  if (opts.stdin === undefined) {
    if (opts.check)
      return { rule: "autofix-range-unavailable", subject: "--check requires --base" };
    const base = resolve("origin/main");
    return base === null
      ? { rule: "autofix-range-unavailable", subject: "origin/main" }
      : [{ base, target: head }];
  }
  const ranges: Range[] = [];
  for (const line of opts.stdin.split(/\r?\n/)) {
    const [, local, , remote] = line.trim().split(/\s+/);
    if (local === undefined || ZERO_SHA.test(local)) continue;
    const base =
      remote === undefined || ZERO_SHA.test(remote)
        ? gitText(root, ["merge-base", local, "origin/main"])
        : remote;
    if (base === null || base === "")
      return { rule: "autofix-range-unavailable", subject: local.slice(0, 12) };
    ranges.push({ base, target: local });
  }
  return ranges;
}

/** JSONC のコメントと末尾 comma を除く (文字列の中は触らない)。 */
function stripJsonc(src: string): string {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (c === '"') {
      let j = i + 1;
      while (j < src.length && src[j] !== '"') j += src[j] === "\\" ? 2 : 1;
      out += src.slice(i, j + 1);
      i = j + 1;
    } else if (c === "/" && n === "/") {
      while (i < src.length && src[i] !== "\n") i++;
    } else if (c === "/" && n === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end < 0 ? src.length : end + 2;
    } else {
      out += c;
      i++;
    }
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

/** biome の設定が無いときの対象。本体の tests は実在する root から作る (logical-path-roots.md §4)。 */
export function defaultIncludes(root: string): string[] {
  return ["src/**/*.ts", ...logicalRootDirs(root, "tests").map((dir) => `${dir}/**/*.ts`)];
}

/** 設定を読めないときは null (対象なしとして成功させない)。 */
function biomeIncludes(root: string): string[] | null {
  for (const name of ["biome.json", "biome.jsonc"]) {
    const path = join(root, name);
    if (!existsSync(path)) continue;
    try {
      const raw = readFileSync(path, "utf8").replace(/^﻿/, "");
      const parsed = JSON.parse(stripJsonc(raw)) as { files?: { includes?: string[] } };
      return parsed.files?.includes ?? [];
    } catch {
      return null;
    }
  }
  try {
    return defaultIncludes(root);
  } catch {
    // 本体で tests の root が無いときは、対象を狭めたまま成功させない。
    return null;
  }
}

function biomeBinary(): string | null {
  try {
    const require = createRequire(import.meta.url);
    const pkg = require.resolve("@biomejs/biome/package.json");
    const bin = join(dirname(pkg), "bin", "biome");
    return existsSync(bin) ? bin : null;
  } catch {
    return null;
  }
}

export function makeTools(root: string): AutofixTools {
  const bin = biomeBinary();
  const run = (args: string[], cwd: string) =>
    spawnSync(process.execPath, [bin ?? "", ...args], {
      cwd,
      encoding: "utf8",
      windowsHide: true,
      maxBuffer: 64 * 1024 * 1024,
    });
  /** 一時 dir に biome 設定と対象 file を UTF-8 で置いて use を呼ぶ。`--stdin-file-path` 経路は非 ASCII (U+26A0 等) を "!" に化かすので使わない。 */
  const inTempDir = <T>(path: string, text: string, use: (dir: string) => T): T => {
    const dir = mkdtempSync(join(tmpdir(), "utautofix-biome-"));
    try {
      for (const name of ["biome.json", "biome.jsonc"])
        if (existsSync(join(root, name))) copyFileSync(join(root, name), join(dir, name));
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text, "utf8");
      return use(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const writeTool =
    (sub: string[]) =>
    (path: string, text: string): ToolText => {
      if (bin === null) return { kind: "unavailable" };
      return inTempDir(path, text, (dir) => {
        const out = run([...sub, "--write", path], dir);
        if (out.error !== undefined || out.status === null) return { kind: "unavailable" };
        return out.status === 0
          ? { kind: "ok", text: readFileSync(join(dir, path), "utf8") }
          : { kind: "rejected" };
      });
    };
  return {
    format: writeTool(["format"]),
    safeFix: writeTool(["check"]),
    hasDiagnostics: (path, text) => {
      if (bin === null) return null;
      return inTempDir(path, text, (dir) => {
        const out = run(["check", "--error-on-warnings", path], dir);
        return out.error !== undefined || out.status === null ? null : out.status !== 0;
      });
    },
  };
}

function worktreeEol(root: string, path: string): "lf" | "crlf" {
  const out = gitText(root, ["check-attr", "eol", "--", path]);
  return out?.endsWith("eol: crlf") ? "crlf" : "lf";
}

/** `git status` の XY。clean なら空。untracked は見ない。git が失敗したら `??` (dirty 扱い)。 */
function statusOf(root: string, path: string): string {
  const out = git(root, ["status", "--porcelain=v1", "--untracked-files=no", "--", path]);
  return out === null ? "??" : out.toString("utf8").slice(0, 2);
}

/** repo にある退避 (`*.autofix-orig.*`) を、今回の変更範囲に依らずに探す。 */
function findBackups(root: string): string[] {
  const listed = git(root, [
    "ls-files",
    "-o",
    "-z",
    "--",
    ":(glob)**/*.autofix-orig.*",
    ":(exclude)node_modules",
  ]);
  return (listed?.toString("utf8").split("\0") ?? []).filter((rel) =>
    BACKUP_NAME.test(basename(rel)),
  );
}

/** 退避の後始末 (実行ごとに 1 度、評価の前)。write mode では hash 一致のものだけ消し、check-only は報告だけ。 */
function settleBackups(input: {
  root: string;
  mode: AutofixResult["mode"];
  result: AutofixResult;
  notices: string[];
}): void {
  const { root, mode, result, notices } = input;
  for (const rel of findBackups(root)) {
    const match = BACKUP_NAME.exec(basename(rel));
    const hash = match?.[2] ?? "";
    const targetRel = rel.slice(0, rel.length - basename(rel).length) + (match?.[1] ?? "");
    if (mode === "check-only") {
      notices.push(
        `autofix: 退避 ${rel} が残っている (次の write 実行で後始末される。check-only では消さない)`,
      );
      continue;
    }
    const matches = sha256(readFileSync(join(root, rel))).startsWith(hash);
    if (matches && existsSync(join(root, targetRel))) rmSync(join(root, rel), { force: true });
    else result.unfixable.push({ path: rel, rule: "autofix-conflict" });
  }
}

function evaluateRange(
  root: string,
  range: Range,
  input: { opts: AutofixOptions; tools: AutofixTools },
): AutofixResult {
  const { opts, tools } = input;
  const head = gitText(root, ["rev-parse", "HEAD"]);
  const mode: AutofixResult["mode"] = !opts.check && range.target === head ? "write" : "check-only";
  const result = emptyResult(mode);
  const listed = git(root, [
    "diff",
    "--name-only",
    "-z",
    "--diff-filter=ACMR",
    `${range.base}..${range.target}`,
  ]);
  if (listed === null) return failure("autofix-range-unavailable", range.base.slice(0, 12), mode);
  const includes = biomeIncludes(root);
  if (includes === null) return failure("autofix-tool-unavailable", "biome.json", mode);
  for (const path of listed.toString("utf8").split("\0").filter(Boolean)) {
    try {
      evaluateFile({ root, range, mode, includes, tools, result }, path);
    } catch {
      result.unfixable.push({ path, rule: "autofix-tool-unavailable" });
    }
  }
  return finalizeResult(result);
}

function evaluateFile(
  ctx: {
    root: string;
    range: Range;
    mode: AutofixResult["mode"];
    includes: string[];
    tools: AutofixTools;
    result: AutofixResult;
  },
  path: string,
): void {
  const { root, range, mode, includes, tools, result } = ctx;
  const entry = gitText(root, ["ls-tree", range.target, "--", path]) ?? "";
  const blob = git(root, ["show", `${range.target}:${path}`]);
  if (blob === null) return;
  const text = blob.includes(0) ? null : decodeUtf8(blob);
  const target = classifyTarget(path, {
    biomeIncludes: includes,
    isBinary: blob.includes(0),
    isSymlink: entry.startsWith("120000"),
    generated: text !== null && hasGeneratedMarker(text),
  });
  if (!target.eligible) return;
  if (text === null) {
    result.unfixable.push({ path, rule: "readability" });
    return;
  }
  const plan = planFile(path, text, { classes: target.classes, tools });
  result.unfixable.push(...plan.unfixable);
  if (plan.fixedText === null) return;
  const entryResult = { path, classes: plan.classes };
  const abs = join(root, path);
  // 評価時の working tree の bytes と hash を先に取り、その後で clean を確かめる。
  // clean の確認の後に入った編集は、書く前の再確認 (評価時 hash との比較) で見つかる。
  const worktree = existsSync(abs) ? readFileSync(abs) : Buffer.alloc(0);
  const evalHash = sha256(worktree);
  const status = statusOf(root, path);
  const normalized = worktree.toString("utf8").replaceAll("\r\n", "\n");
  if (mode === "write" && normalized === plan.fixedText && status[0] === " ") {
    result.pending.push(entryResult);
    return;
  }
  if (mode === "check-only") {
    result.wouldFix.push(path);
    return;
  }
  if (status.trim() !== "") {
    result.skippedDirty.push(path);
    return;
  }
  // 書く直前にも、対象が HEAD のままで、評価した blob が HEAD の blob と同じことを確かめる。
  if (
    gitText(root, ["rev-parse", "HEAD"]) !== range.target ||
    (gitText(root, ["ls-tree", "HEAD", "--", path]) ?? "") !== entry
  ) {
    result.skippedChanged.push(path);
    return;
  }
  const written = writeWithBackup({ abs, evalHash, eol: worktreeEol(root, path) }, plan.fixedText);
  if (written.outcome === "fixed") {
    result.fixed.push(entryResult);
    if (written.backup !== undefined) result.backups.push(relativeTo(root, written.backup));
  } else if (written.outcome === "skippedChanged") result.skippedChanged.push(path);
  else if (written.outcome === "conflict")
    result.unfixable.push({
      path: written.backup === undefined ? path : relativeTo(root, written.backup),
      rule: "autofix-conflict",
    });
  else result.unfixable.push({ path, rule: "autofix-write-failed" });
}

function relativeTo(root: string, abs: string): string {
  return abs.slice(root.length + 1).replaceAll("\\", "/");
}

function decodeUtf8(bytes: Buffer): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** CLI の本体。結果の出力と終了コードを返す (標準出力 / 標準エラーへは書かない)。 */
export function runAutofix(opts: AutofixOptions): {
  exitCode: number;
  stdout: string;
  stderr: string;
} {
  const mode: AutofixResult["mode"] = opts.check ? "check-only" : "write";
  const render = (result: AutofixResult, notices: string[] = []) => ({
    exitCode: exitCodeOf(result),
    stdout: renderAutofixResult(result, opts.json ? "json" : "text"),
    stderr: notices.map((n) => `${n}\n`).join(""),
  });
  const root = gitText(opts.cwd, ["rev-parse", "--show-toplevel"]);
  if (root === null)
    return render(failure("autofix-range-unavailable", "(not a git repository)", mode));
  const ranges = resolveRanges(root, opts);
  if (!Array.isArray(ranges)) return render(failure(ranges.rule, ranges.subject, mode));
  const tools = makeTools(root);
  const head = gitText(root, ["rev-parse", "HEAD"]);
  const anyWrite = !opts.check && ranges.some((range) => range.target === head);
  const cleanup = emptyResult(anyWrite ? "write" : "check-only");
  const notices: string[] = [];
  try {
    settleBackups({ root, mode: cleanup.mode, result: cleanup, notices });
  } catch {
    cleanup.unfixable.push({ path: "(backups)", rule: "autofix-tool-unavailable" });
  }
  const results = [cleanup, ...ranges.map((range) => evaluateRange(root, range, { opts, tools }))];
  return render(mergeResults(results), [...new Set(notices)]);
}
