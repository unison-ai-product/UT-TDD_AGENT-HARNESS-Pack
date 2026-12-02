import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { removeTestTree } from "./temp-tree.ts";

/**
 * FR-084 / AC-100 の Red 用 fixture。凍結済み L6 `autofix-before-fail.md` の CLI 契約
 * (`ut-tdd autofix [--check] [--base <sha>] [--json]`、終了コード 0 / 10 / 11 / 1) を、
 * temp の git repo に対する黒箱の呼び出しで確かめる。実 repo は読まない。
 */
export const AUTOFIX_SCHEMA = "autofix-result.v1";

const cliPath = resolve("src", "cli.ts");
const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
  GIT_CONFIG_GLOBAL: "",
  GIT_CONFIG_SYSTEM: "",
};

export interface FixedEntry {
  path: string;
  classes: string[];
}
export interface AutofixResult {
  schema_version: string;
  mode: string;
  fixed: FixedEntry[];
  pending: FixedEntry[];
  backups: string[];
  wouldFix: string[];
  skippedDirty: string[];
  skippedChanged: string[];
  unfixable: { path: string; rule: string }[];
  ok: boolean;
}
export interface AutofixRun {
  status: number | null;
  stdout: string;
  stderr: string;
  result: AutofixResult;
  gitTrace: string;
}

export function git(dir: string, args: string[]): string {
  const run = spawnSync("git", args, {
    cwd: dir,
    encoding: "utf8",
    env: gitEnv,
    windowsHide: true,
  });
  if (run.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${run.stderr}`);
  return run.stdout;
}

export function write(dir: string, path: string, text: string): void {
  const full = join(dir, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, text);
}

export function read(dir: string, path: string): string {
  return readFileSync(join(dir, path), "utf8");
}

/** 整形済みの `src/a.ts` だけを持つ repo。`base` はその commit。 */
export function makeRepo(): { dir: string; base: string } {
  const dir = mkdtempSync(join(tmpdir(), "utautofix-"));
  git(dir, ["init", "-q", "-b", "main"]);
  write(
    dir,
    "biome.json",
    JSON.stringify({
      files: { includes: ["src/**/*.ts"] },
      formatter: { indentStyle: "space", indentWidth: 2, lineWidth: 100 },
      javascript: { formatter: { quoteStyle: "double", semicolons: "always" } },
    }),
  );
  write(dir, ".gitattributes", "* text=auto eol=lf\n");
  write(dir, ".gitignore", "*.autofix-orig.*\n");
  write(dir, "package.json", '{"name":"autofix-fixture","private":true}\n');
  write(dir, "src/a.ts", "export const a = 1;\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-q", "-m", "base"]);
  return { dir, base: git(dir, ["rev-parse", "HEAD"]).trim() };
}

/** 明示 path だけ stage して commit する。 */
export function commit(dir: string, files: Record<string, string>): string {
  for (const [path, text] of Object.entries(files)) {
    write(dir, path, text);
    git(dir, ["add", path]);
  }
  git(dir, ["commit", "-q", "-m", "change"]);
  return git(dir, ["rev-parse", "HEAD"]).trim();
}

const FORBIDDEN_GIT = new Set([
  "add",
  "commit",
  "stash",
  "checkout",
  "switch",
  "reset",
  "restore",
  "rm",
  "mv",
  "rebase",
  "merge",
  "cherry-pick",
  "apply",
  "update-index",
]);

/** `GIT_TRACE` の出力から、実行された git の subcommand の一覧を取る。 */
export function gitSubcommands(traceText: string): string[] {
  const names: string[] = [];
  for (const line of traceText.split(/\r?\n/)) {
    const marker = /(?:built-in|run_command|exec): /.exec(line);
    if (marker === null) continue;
    const tokens = line
      .slice(marker.index + marker[0].length)
      .split(" ")
      .map((token) => token.replaceAll('"', ""))
      .filter((token) => token !== "");
    const first = tokens[0] ?? "";
    if (first.startsWith("git-")) {
      names.push(first.slice(4));
      continue;
    }
    if (first !== "git") continue;
    let index = 1;
    while ((tokens[index] ?? "").startsWith("-")) {
      const option = tokens[index] ?? "";
      index += ["-c", "-C"].includes(option) ? 2 : 1;
    }
    const name = tokens[index];
    if (name !== undefined) names.push(name);
  }
  return names;
}

export function forbiddenGitCalls(traceText: string): string[] {
  return gitSubcommands(traceText).filter((name) => FORBIDDEN_GIT.has(name));
}

const STRING_ARRAYS = ["wouldFix", "skippedDirty", "skippedChanged", "backups"] as const;

function isAscending(values: string[]): boolean {
  return values.every((value, index) => index === 0 || (values[index - 1] ?? "") < value);
}

/** L7 §3 の結果型 (autofix-result.v1) を、全フィールドの型と path 昇順まで実行時に検証する。 */
export function validateResultShape(value: unknown): string[] {
  const problems: string[] = [];
  const r = value as Record<string, unknown>;
  if (typeof r !== "object" || r === null) return ["result is not an object"];
  if (r.schema_version !== AUTOFIX_SCHEMA) problems.push("schema_version");
  if (r.mode !== "write" && r.mode !== "check-only") problems.push("mode");
  if (typeof r.ok !== "boolean") problems.push("ok");
  for (const key of STRING_ARRAYS) {
    const v = r[key];
    if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) problems.push(key);
    else if (!isAscending(v as string[])) problems.push(`${key} not ascending`);
  }
  for (const key of ["fixed", "pending"] as const) {
    const v = r[key];
    const ok =
      Array.isArray(v) &&
      v.every(
        (x) =>
          typeof x?.path === "string" &&
          Array.isArray(x.classes) &&
          x.classes.every((c: unknown) => c === "A" || c === "B" || c === "C"),
      );
    if (!ok) problems.push(key);
    else if (!isAscending((v as FixedEntry[]).map((x) => x.path)))
      problems.push(`${key} not ascending`);
  }
  const u = r.unfixable;
  if (
    !Array.isArray(u) ||
    u.some((x) => typeof x?.path !== "string" || typeof x?.rule !== "string")
  )
    problems.push("unfixable");
  else if (!isAscending((u as { path: string }[]).map((x) => x.path)))
    problems.push("unfixable not ascending");
  return problems;
}

export interface RunOptions {
  /** `GIT_TRACE` を有効にして、実行された git subcommand を `gitTrace` に載せる。 */
  trace?: boolean;
}

/**
 * `ut-tdd autofix --json` を実行する。結果が契約の JSON でなければ、ここで assert の形で落とす
 * (未実装のコマンドが「何も変えなかった」ことを理由に通ってしまわないため)。
 */
export function runAutofix(dir: string, args: string[], options: RunOptions = {}): AutofixRun {
  const traceDir = options.trace ? mkdtempSync(join(tmpdir(), "utautofix-trace-")) : "";
  const traceFile = traceDir === "" ? "" : join(traceDir, "git.log");
  try {
    const run = spawnSync("node", [cliPath, "autofix", "--json", ...args], {
      cwd: dir,
      encoding: "utf8",
      env: options.trace ? { ...gitEnv, GIT_TRACE: traceFile } : gitEnv,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    });
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(run.stdout);
    } catch {
      parsed = null;
    }
    const detail = `exit=${run.status} stdout=${run.stdout.slice(0, 300)} stderr=${run.stderr.slice(0, 300)}`;
    const problems = parsed === null ? ["stdout is not JSON"] : validateResultShape(parsed);
    if (problems.length > 0) {
      throw new Error(
        `autofix did not return a valid ${AUTOFIX_SCHEMA} (${problems.join(", ")}): ${detail}`,
      );
    }
    const gitTrace =
      traceFile !== "" && existsSync(traceFile) ? readFileSync(traceFile, "utf8") : "";
    return {
      status: run.status,
      stdout: run.stdout,
      stderr: run.stderr,
      result: parsed as AutofixResult,
      gitTrace,
    };
  } finally {
    if (traceDir !== "") removeTestTree(traceDir);
  }
}
