export interface SourceFixture {
  readonly name: string;
  readonly source: string;
  readonly line: number;
  readonly symbol: string;
  readonly reason: string;
  readonly category?: "git" | "shell" | "nonliteral" | "exec";
}

export function runnerReferenceCorpus(): SourceFixture[] {
  const direct = `import { runHookReadOnlyGit } from "./git/hook-read-only-git.ts";`;
  const reason = "runner is available only as a direct named import and call";
  const source = (body: string) => `${direct}\n${body}`;
  const cases: SourceFixture[] = [
    {
      name: "local alias",
      source: source('const alias = runHookReadOnlyGit; alias(["status"]);'),
      line: 2,
      symbol: "runHookReadOnlyGit",
      reason,
    },
    {
      name: "argument passing",
      source: source("invoke(runHookReadOnlyGit);"),
      line: 2,
      symbol: "runHookReadOnlyGit",
      reason,
    },
    {
      name: "call member",
      source: source('runHookReadOnlyGit.call(null, ["status"]);'),
      line: 2,
      symbol: "runHookReadOnlyGit",
      reason,
    },
    {
      name: "apply member",
      source: source('runHookReadOnlyGit.apply(null, [["status"]]);'),
      line: 2,
      symbol: "runHookReadOnlyGit",
      reason,
    },
    {
      name: "bind member",
      source: source('runHookReadOnlyGit.bind(null)(["status"]);'),
      line: 2,
      symbol: "runHookReadOnlyGit",
      reason,
    },
    {
      name: "stored property",
      source: source("const holder = { runHookReadOnlyGit };"),
      line: 2,
      symbol: "runHookReadOnlyGit",
      reason,
    },
    {
      name: "computed namespace member",
      source: source('namespace["runHookReadOnlyGit"](["status"]);'),
      line: 2,
      symbol: "runHookReadOnlyGit",
      reason,
    },
    {
      name: "reassignment",
      source: source("runHookReadOnlyGit = replacement;"),
      line: 2,
      symbol: "runHookReadOnlyGit",
      reason,
    },
    {
      name: "unbound default-denial",
      source: 'function unused() { runHookReadOnlyGit(["status"]); }',
      line: 1,
      symbol: "runHookReadOnlyGit",
      reason,
    },
    {
      name: "import alias",
      source:
        'import { runHookReadOnlyGit as run } from "./git/hook-read-only-git.ts";\nrun(["status"]);',
      line: 1,
      symbol: "runHookReadOnlyGit",
      reason,
    },
    {
      name: "namespace import and property use",
      source:
        'import * as runner from "./git/hook-read-only-git.ts";\nrunner.runHookReadOnlyGit(["status"]);',
      line: 2,
      symbol: "runHookReadOnlyGit",
      reason,
    },
    {
      name: "named re-export",
      source: 'export { runHookReadOnlyGit } from "./git/hook-read-only-git.ts";',
      line: 1,
      symbol: "runHookReadOnlyGit",
      reason,
    },
    {
      name: "star re-export",
      source: 'export * from "./git/hook-read-only-git.ts";',
      line: 1,
      symbol: "runHookReadOnlyGit",
      reason,
    },
    {
      name: "namespace re-export",
      source: 'export * as runner from "./git/hook-read-only-git.ts";',
      line: 1,
      symbol: "runHookReadOnlyGit",
      reason,
    },
    {
      name: "callback argument",
      source: source("function register() { invoke(runHookReadOnlyGit); }"),
      line: 2,
      symbol: "runHookReadOnlyGit",
      reason,
    },
    {
      name: "registered callback member",
      source: source('process.on("exit", runHookReadOnlyGit);'),
      line: 2,
      symbol: "runHookReadOnlyGit",
      reason,
    },
  ];
  return cases;
}

export function nativeBindingCorpus(): SourceFixture[] {
  const nativeReason = "native process module outside the runner import";
  const bindingReason = "native process binding used outside the single runner launch";
  const loaderReason = "built-in module loader outside the runner import";
  return [
    ...[
      [
        "same-file initializer",
        'function warmup() { execFileSync("git", ["add", "p"]); } warmup();',
      ],
      ["IIFE", '(() => execFileSync("git", ["add", "p"]))();'],
      ["Promise executor", 'new Promise(() => execFileSync("git", ["add", "p"]));'],
      ["top-level registration", 'process.once("exit", () => execFileSync("git", ["status"]));'],
      [
        "registered callback member",
        'const handlers = { flush() { execFileSync("git", ["add", "p"]); } }; process.on("exit", handlers.flush);',
      ],
    ].map(
      ([name, body]): SourceFixture => ({
        name,
        source: ['import { execFileSync } from "node:child_process";', body].join("\n"),
        line: 2,
        symbol: "execFileSync:git",
        reason: bindingReason,
        category: "git",
      }),
    ),
    {
      name: "namespace import and destructuring",
      source: [
        'import * as childProcess from "node:child_process";',
        "const { execFileSync: runGit } = childProcess;",
        'runGit("git", ["status"]);',
      ].join("\n"),
      line: 1,
      symbol: "node:child_process",
      reason: nativeReason,
    },
    {
      name: "named import launch",
      source: [
        'import { execFileSync } from "node:child_process";',
        'execFileSync("git", ["status"]);',
      ].join("\n"),
      line: 2,
      symbol: "execFileSync:git",
      reason: bindingReason,
      category: "git",
    },
    {
      name: "aliased named import launch",
      source: [
        'import { execFileSync as runGit } from "child_process";',
        'runGit("git", ["status"]);',
      ].join("\n"),
      line: 2,
      symbol: "runGit:git",
      reason: bindingReason,
      category: "git",
    },
    {
      name: "native star export",
      source: 'export * from "node:child_process";',
      line: 1,
      symbol: "node:child_process",
      reason: nativeReason,
    },
    {
      name: "native namespace export",
      source: 'export * as childProcess from "node:child_process";',
      line: 1,
      symbol: "node:child_process",
      reason: nativeReason,
    },
    {
      name: "native dynamic import",
      source: 'import("node:child_process");',
      line: 1,
      symbol: "node:child_process",
      reason: nativeReason,
    },
    {
      name: "native require",
      source: 'require("node:child_process");',
      line: 1,
      symbol: "node:child_process",
      reason: nativeReason,
    },
    {
      name: "createRequire native load",
      source: [
        'import { createRequire } from "node:module";',
        "const requireHere = createRequire(import.meta.url);",
        'requireHere("node:child_process");',
      ].join("\n"),
      line: 3,
      symbol: "node:child_process",
      reason: nativeReason,
    },
    {
      name: "built-in module loader",
      source: 'process.getBuiltinModule("node:child_process");',
      line: 1,
      symbol: "getBuiltinModule",
      reason: loaderReason,
    },
    {
      name: "built-in loader destructuring",
      source: [
        'const { execFileSync: runGit } = process.getBuiltinModule("node:child_process");',
        'runGit("git", ["status"]);',
      ].join("\n"),
      line: 1,
      symbol: "getBuiltinModule",
      reason: loaderReason,
    },
    {
      name: "native first-class callback argument",
      source: ['import { execFileSync } from "node:child_process";', "invoke(execFileSync);"].join(
        "\n",
      ),
      line: 2,
      symbol: "execFileSync",
      reason: bindingReason,
    },
    {
      name: "reassigned native executor",
      source: [
        'import { execFileSync } from "node:child_process";',
        "let runner;",
        "runner = execFileSync;",
        'runner("git", ["status"]);',
      ].join("\n"),
      line: 3,
      symbol: "execFileSync",
      reason: bindingReason,
    },
  ];
}

export function directExecutableCorpus(): { allowed: string[]; rejected: SourceFixture[] } {
  const reason = "native process binding used outside the single runner launch";
  return {
    allowed: [
      [
        'import { execFileSync } from "node:child_process";',
        'execFileSync("gh", ["--version"]);',
      ].join("\n"),
      ['import { spawn } from "child_process";', 'spawn("node", ["--version"]);'].join("\n"),
      [
        'import { spawn } from "node:child_process";',
        'spawn("node", ["--version"], { shell: false });',
      ].join("\n"),
    ],
    rejected: [
      {
        name: "git command",
        source: [
          'import { execFileSync } from "node:child_process";',
          'execFileSync("git", ["status"]);',
        ].join("\n"),
        line: 2,
        symbol: "execFileSync:git",
        reason,
        category: "git",
      },
      {
        name: "git.exe command",
        source: [
          'import { spawn } from "node:child_process";',
          'spawn("git.exe", ["status"]);',
        ].join("\n"),
        line: 2,
        symbol: "spawn:git.exe",
        reason,
        category: "git",
      },
      ...["bash", "sh", "cmd", "cmd.exe", "powershell", "pwsh"].map(
        (shell): SourceFixture => ({
          name: `shell command ${shell}`,
          source: [
            'import { execFileSync } from "node:child_process";',
            `execFileSync("${shell}", ["-c", "echo test"]);`,
          ].join("\n"),
          line: 2,
          symbol: `execFileSync:${shell}`,
          reason,
          category: "shell",
        }),
      ),
      {
        name: "shell option",
        source: [
          'import { spawn } from "node:child_process";',
          'spawn("gh", ["--version"], {',
          "  shell: true,",
          "});",
        ].join("\n"),
        line: 2,
        symbol: "spawn:gh",
        reason,
        category: "shell",
      },
      {
        name: "nonliteral executable",
        source: [
          'import { execFileSync } from "node:child_process";',
          'execFileSync(binary, ["--version"]);',
        ].join("\n"),
        line: 2,
        symbol: "execFileSync:unresolved",
        reason,
        category: "nonliteral",
      },
      {
        name: "process.execPath default-denial",
        source: [
          'import { execFileSync } from "node:child_process";',
          'execFileSync(process.execPath, ["--version"]);',
        ].join("\n"),
        line: 2,
        symbol: "execFileSync:unresolved",
        reason,
        category: "nonliteral",
      },
      {
        name: "exec command string",
        source: ['import { exec } from "node:child_process";', 'exec("gh --version");'].join("\n"),
        line: 2,
        symbol: "exec:gh --version",
        reason,
        category: "exec",
      },
      {
        name: "execSync command string",
        source: ['import { execSync } from "node:child_process";', 'execSync("git status");'].join(
          "\n",
        ),
        line: 2,
        symbol: "execSync:git status",
        reason,
        category: "exec",
      },
    ],
  };
}
