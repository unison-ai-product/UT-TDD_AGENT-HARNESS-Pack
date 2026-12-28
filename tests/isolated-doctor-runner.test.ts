import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createIsolatedDoctorRunner,
  type IsolatedDoctorProcess,
} from "../src/restructure/isolated-doctor-runner.ts";

const NPM_CI_ARGS = ["ci", "--ignore-scripts", "--no-audit", "--no-fund", "--prefer-offline"];

const doctorJson = (messages: string[], timings: unknown[]) =>
  JSON.stringify({ messages, timings });
const violation = "doctor: coding-rules — violation 1 (src/example.ts:4:test-rule)";

// 引数の部分一致で判定しない。doctor 呼び出しの引数には mkdtemp の乱数名を含む path が入る。
function isNpmCi({ command, args }: { command: string; args: readonly string[] }): boolean {
  const windows = process.platform === "win32";
  const expected = windows ? ["/d", "/s", "/c", `npm ${NPM_CI_ARGS.join(" ")}`] : NPM_CI_ARGS;
  return (
    (windows ? basename(command).toLowerCase() === "cmd.exe" : command === "npm") &&
    args.length === expected.length &&
    expected.every((value, index) => args[index] === value)
  );
}

// 名前に "ci" を含む dir で全ケースを走らせ、path の部分一致による誤判定を毎回検出する。
function makeParent(): string {
  return mkdtempSync(join(tmpdir(), "doctor-runner-ci-"));
}

describe("isolated doctor runner", () => {
  it.each([
    "GIT_INDEX_FILE",
    "git_index_file",
    "Git_Index_File",
  ] as const)("drops inherited %s and preserves ordinary doctor findings", async (gitIndexKey) => {
    const parent = makeParent();
    const root = join(parent, "checkout");
    mkdirSync(join(root, ".git"), { recursive: true });
    const calls: Array<{ command: string; args: readonly string[]; cwd: string }> = [];
    const gitEnvKeys = [gitIndexKey, "GIT_DIR", "GIT_WORK_TREE"];
    const inheritedGitEnv = new Map(gitEnvKeys.map((key) => [key, process.env[key]]));
    for (const key of gitEnvKeys) process.env[key] = join(parent, key);
    const run: IsolatedDoctorProcess = ({ command, args, cwd, env }) => {
      calls.push({ command, args, cwd });
      expect(env.NODE_OPTIONS).toBeUndefined();
      const childKeys = Object.keys(env).map((key) => key.toLowerCase());
      for (const key of gitEnvKeys) expect(childKeys).not.toContain(key.toLowerCase());
      if (args[0] === "rev-parse") {
        return {
          status: 0,
          stdout: args[1] === "--show-toplevel" ? `${root}\n` : ".git\n",
          stderr: "",
          signal: null,
        };
      }
      if (isNpmCi({ command, args })) {
        return { status: 0, stdout: "", stderr: "", signal: null };
      }
      return {
        status: 1,
        stdout: doctorJson(
          ["doctor: mode=fixture", violation],
          [{ id: "coding-rules", ok: false, message_count: 1 }],
        ),
        stderr: "",
        signal: null,
      };
    };
    try {
      const result = await createIsolatedDoctorRunner(run)({ checkoutPath: root });
      expect(result.ok).toBe(false);
      expect(result.exitCode).toBe(1);
      expect(result.messages).toContain(violation);
      expect(result.checks).toEqual([{ id: "coding-rules", ok: false, start: 1, end: 2 }]);
      expect([calls[2]?.command, ...(calls[2]?.args ?? [])].join(" ")).toContain(
        "npm ci --ignore-scripts --no-audit --no-fund --prefer-offline",
      );
      expect(calls[3]).toEqual({
        command: process.execPath,
        args: [join(root, "src", "cli.ts"), "doctor", "--json", "--timing"],
        cwd: root,
      });
    } finally {
      for (const [key, value] of inheritedGitEnv) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it.each([
    ["plain text", `${violation}\n`],
    ["no per-check result", JSON.stringify({ messages: [violation] })],
    [
      "more check lines than messages",
      doctorJson([violation], [{ id: "a", ok: true, message_count: 2 }]),
    ],
    [
      "a duplicated check id",
      doctorJson(
        [violation, "doctor: a — OK"],
        [
          { id: "a", ok: true, message_count: 1 },
          { id: "a", ok: true, message_count: 1 },
        ],
      ),
    ],
    ["a check without ok", doctorJson([violation], [{ id: "a", message_count: 1 }])],
    ["a message hiding a second line", doctorJson([`doctor: a — OK\n${violation}`], [])],
  ])("rejects doctor output with %s", async (_label, stdout) => {
    const parent = makeParent();
    const root = join(parent, "checkout");
    mkdirSync(join(root, ".git"), { recursive: true });
    const run: IsolatedDoctorProcess = ({ command, args }) => {
      if (command === process.execPath) return { status: 1, stdout, stderr: "", signal: null };
      const gitText = args[1] === "--show-toplevel" ? `${root}\n` : ".git\n";
      return { status: 0, stdout: gitText, stderr: "", signal: null };
    };
    try {
      await expect(createIsolatedDoctorRunner(run)({ checkoutPath: root })).rejects.toThrow(
        "without doctor diagnostics",
      );
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it("distinguishes dependency installation failure from a doctor result", async () => {
    const parent = makeParent();
    const root = join(parent, "checkout");
    mkdirSync(join(root, ".git"), { recursive: true });
    const run: IsolatedDoctorProcess = ({ command, args }) => {
      if (args[0] === "rev-parse") {
        return {
          status: 0,
          stdout: args[1] === "--show-toplevel" ? `${root}\n` : ".git\n",
          stderr: "",
          signal: null,
        };
      }
      if (!isNpmCi({ command, args })) {
        return { status: 1, stdout: "", stderr: "", signal: null };
      }
      return { status: 2, stdout: "", stderr: "offline\n", signal: null };
    };
    try {
      await expect(createIsolatedDoctorRunner(run)({ checkoutPath: root })).rejects.toThrow(
        "isolated npm ci failed",
      );
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it("rejects a failed git root check even when it prints a plausible path", async () => {
    const parent = makeParent();
    const root = join(parent, "checkout");
    mkdirSync(join(root, ".git"), { recursive: true });
    const run: IsolatedDoctorProcess = ({ args }) => ({
      status: args[0] === "rev-parse" ? 1 : 0,
      stdout: `${root}\n`,
      stderr: "",
      signal: null,
    });
    try {
      await expect(createIsolatedDoctorRunner(run)({ checkoutPath: root })).rejects.toThrow(
        "git root check failed",
      );
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it("rejects a shared git common-dir and a Node startup error", async () => {
    const parent = makeParent();
    const root = join(parent, "checkout");
    const other = join(parent, "other");
    mkdirSync(join(root, ".git"), { recursive: true });
    mkdirSync(join(other, ".git"), { recursive: true });
    const shared: IsolatedDoctorProcess = ({ args }) => ({
      status: 0,
      stdout: args[1] === "--show-toplevel" ? `${root}\n` : `${other}/.git\n`,
      stderr: "",
      signal: null,
    });
    const startupFailure: IsolatedDoctorProcess = ({ command, args }) => {
      if (args[0] === "rev-parse") {
        return {
          status: 0,
          stdout: args[1] === "--show-toplevel" ? `${root}\n` : ".git\n",
          stderr: "",
          signal: null,
        };
      }
      return isNpmCi({ command, args })
        ? { status: 0, stdout: "", stderr: "", signal: null }
        : {
            status: 1,
            stdout: "unrelated startup noise\n",
            stderr: "node: bad option\n",
            signal: null,
          };
    };
    const emptyFailure: IsolatedDoctorProcess = ({ command, args }) => {
      if (args[0] === "rev-parse") {
        return {
          status: 0,
          stdout: args[1] === "--show-toplevel" ? `${root}\n` : ".git\n",
          stderr: "",
          signal: null,
        };
      }
      return isNpmCi({ command, args })
        ? { status: 0, stdout: "", stderr: "", signal: null }
        : { status: 1, stdout: "", stderr: "", signal: null };
    };
    const okOnlyFailure: IsolatedDoctorProcess = ({ command, args }) => {
      if (args[0] === "rev-parse") {
        return {
          status: 0,
          stdout: args[1] === "--show-toplevel" ? `${root}\n` : ".git\n",
          stderr: "",
          signal: null,
        };
      }
      return isNpmCi({ command, args })
        ? { status: 0, stdout: "", stderr: "", signal: null }
        : {
            status: 1,
            stdout: doctorJson(
              ["doctor: test-design-naming - OK (checked=2)"],
              [{ id: "test-design-naming", ok: true, message_count: 1 }],
            ),
            stderr: "",
            signal: null,
          };
    };
    try {
      await expect(createIsolatedDoctorRunner(shared)({ checkoutPath: root })).rejects.toThrow(
        "canonical isolated Git root",
      );
      await expect(
        createIsolatedDoctorRunner(startupFailure)({ checkoutPath: root }),
      ).rejects.toThrow("without doctor diagnostics");
      await expect(
        createIsolatedDoctorRunner(emptyFailure)({ checkoutPath: root }),
      ).rejects.toThrow("without doctor diagnostics");
      await expect(
        createIsolatedDoctorRunner(okOnlyFailure)({ checkoutPath: root }),
      ).rejects.toThrow("without doctor diagnostics");
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });
});
