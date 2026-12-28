import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";

export interface GitShim {
  directory: string;
  logFile: string;
  env: NodeJS.ProcessEnv;
  read(): Array<{
    args: string[];
    optionalLocks: string | null;
    site: { path: string; line: number } | null;
  }>;
}

const windowsShimSource = `using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;

public static class GitShim {
  static string Encode(string value) { return Convert.ToBase64String(Encoding.UTF8.GetBytes(value)); }
  static string Quote(string value) {
    if (value.Length > 0 && value.IndexOfAny(new char[] {' ', '\t', '"'}) < 0) return value;
    var result = new StringBuilder(((char)34).ToString());
    var slashes = 0;
    foreach (var character in value) {
      if (character == '\\\\') { slashes++; continue; }
      if (character == '"') { result.Append('\\\\', slashes * 2 + 1).Append('"'); slashes = 0; continue; }
      result.Append('\\\\', slashes).Append(character); slashes = 0;
    }
    result.Append('\\\\', slashes * 2).Append((char)34);
    return result.ToString();
  }
  public static void Main() {
    var config = File.ReadAllLines(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "git-shim-config.txt"));
    var args = Environment.GetCommandLineArgs().Skip(1).ToArray();
    var optionalLocks = Environment.GetEnvironmentVariable("GIT_OPTIONAL_LOCKS") ?? "<unset>";
    var site = Environment.GetEnvironmentVariable("HGIT_CALL_SITE") ?? "null";
    var record = String.Join("\\t", new string[] { Encode(optionalLocks), Encode(site) }.Concat(args.Select(Encode)));
    File.AppendAllText(config[1], record + Environment.NewLine, new UTF8Encoding(false));
    var processInfo = new ProcessStartInfo(config[0]);
    processInfo.UseShellExecute = false;
    processInfo.EnvironmentVariables.Remove("HGIT_CALL_SITE");
    processInfo.Arguments = String.Join(" ", args.Select(Quote));
    using (var child = Process.Start(processInfo)) {
      child.WaitForExit();
      Environment.ExitCode = child.ExitCode;
    }
  }
}`;

function findRealGit(): string {
  const command = process.platform === "win32" ? "where.exe" : "which";
  const args = process.platform === "win32" ? ["git.exe"] : ["git"];
  const result = spawnSync(command, args, { encoding: "utf8", windowsHide: true });
  if (result.error || result.status !== 0) {
    throw new Error(
      `Could not find the native Git executable: ${result.error?.message ?? result.stderr}`,
    );
  }
  const executable = result.stdout.split(/\r?\n/).find((path) => path.length > 0);
  if (!executable || !existsSync(executable)) throw new Error("Git executable path was not found");
  return executable;
}

function compileWindowsShim(directory: string): void {
  const sourcePath = join(directory, "git-shim.cs");
  const compilePath = join(directory, "compile-git-shim.ps1");
  const executablePath = join(directory, "git.exe");
  const configPath = join(directory, "git-shim-config.txt");
  const powershell = join(
    process.env.SystemRoot ?? "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  writeFileSync(sourcePath, windowsShimSource, "utf8");
  const script = [
    "param([string]$SourcePath, [string]$OutputPath)",
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -Path $SourcePath -OutputAssembly $OutputPath -OutputType ConsoleApplication",
  ].join("\r\n");
  writeFileSync(
    compilePath,
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(`${script}\r\n`)]),
  );
  const compile = spawnSync(
    powershell,
    [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      compilePath,
      sourcePath,
      executablePath,
    ],
    {
      encoding: "utf8",
      timeout: 30_000,
      windowsHide: true,
    },
  );
  if (compile.error || compile.status !== 0 || !existsSync(executablePath)) {
    throw new Error(
      `Could not compile the native Git shim: ${compile.error?.message ?? compile.stderr}`,
    );
  }
  writeFileSync(configPath, `${findRealGit()}\n${join(directory, "invocations.log")}\n`, "utf8");
}

function writePosixShim(directory: string): void {
  const realGit = JSON.stringify(findRealGit());
  const logFile = JSON.stringify(join(directory, "invocations.log"));
  const source = [
    "#!/usr/bin/env node",
    'const { appendFileSync } = require("node:fs");',
    'const { spawnSync } = require("node:child_process");',
    "const encode = (value) => Buffer.from(value, 'utf8').toString('base64');",
    `const logFile = ${logFile};`,
    `const realGit = ${realGit};`,
    "const args = process.argv.slice(2);",
    "const lockValue = process.env.GIT_OPTIONAL_LOCKS ?? '<unset>';",
    "appendFileSync(logFile, [lockValue, process.env.HGIT_CALL_SITE ?? 'null', ...args].map(encode).join('\\t') + '\\n');",
    "delete process.env.HGIT_CALL_SITE;",
    "const child = spawnSync(realGit, args, { stdio: 'inherit', env: process.env });",
    "if (child.error) { process.stderr.write(child.error.message + '\\n'); process.exit(1); }",
    "process.exit(child.status ?? 1);",
  ].join("\n");
  const shimPath = join(directory, "git");
  writeFileSync(shimPath, `${source}\n`, "utf8");
  chmodSync(shimPath, 0o755);
}

export function createRuntimeGitShim(directory: string, sourceRoot?: string): GitShim {
  mkdirSync(directory, { recursive: true });
  const logFile = join(directory, "invocations.log");
  if (process.platform === "win32") compileWindowsShim(directory);
  else writePosixShim(directory);

  const originalPath =
    Object.entries(process.env).find(([key]) => key.toLowerCase() === "path")?.[1] ?? "";
  const pathValue = [directory, originalPath].filter(Boolean).join(delimiter);
  const env: NodeJS.ProcessEnv = { PATH: pathValue };
  if (sourceRoot) {
    const preload = join(sourceRoot, "dev/tests", "support", "hook-git-site-preload.cjs");
    env.HGIT_SOURCE_ROOT = sourceRoot;
    env.NODE_OPTIONS = [
      process.env.NODE_OPTIONS,
      `--require=${JSON.stringify(preload.replaceAll("\\", "/"))}`,
    ]
      .filter(Boolean)
      .join(" ");
  }
  if (process.platform === "win32") env.Path = pathValue;

  return {
    directory,
    logFile,
    env,
    read() {
      if (!existsSync(logFile)) return [];
      return readFileSync(logFile, "utf8")
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => {
          const [encodedLocks = "", encodedSite = "", ...encodedArgs] = line.split("\t");
          const decode = (value: string) => Buffer.from(value, "base64").toString("utf8");
          const lockValue = decode(encodedLocks);
          return {
            optionalLocks: lockValue === "<unset>" ? null : lockValue,
            site: JSON.parse(decode(encodedSite)),
            args: encodedArgs.map(decode),
          };
        });
    },
  };
}
