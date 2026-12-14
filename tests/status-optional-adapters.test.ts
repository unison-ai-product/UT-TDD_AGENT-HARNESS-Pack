import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  detectAntigravity,
  detectOptionalAdapters,
  type OptionalAdapterFs,
} from "../src/runtime/optional-adapters.ts";

// L7 status-optional-adapters-test-design: CANDIDATE-U-OPTAD-001〜008。
// Green: 実装済み。

interface FakeFs extends OptionalAdapterFs {
  asked: string[];
}

function fakeFs(files: string[], dirs: string[]): FakeFs {
  const asked: string[] = [];
  return {
    asked,
    isFile: (p) => {
      asked.push(p);
      return files.includes(p);
    },
    canExecute: (p) => files.includes(p),
    isDirectory: (p) => {
      asked.push(p);
      return dirs.includes(p);
    },
  };
}

const WIN_HOME = "C:\\Users\\u";
const POSIX_HOME = "/home/u";

describe("U-OPTAD detectAntigravity", () => {
  it("001 PATH で検出 (Windows / POSIX)", () => {
    const win = detectAntigravity({
      platform: "win32",
      env: { PATH: "C:\\tools", PATHEXT: ".EXE" },
      homeDir: WIN_HOME,
      fs: fakeFs(["C:\\tools\\agy.exe"], []),
    });
    expect(win.detected).toBe(true);
    const posix = detectAntigravity({
      platform: "linux",
      env: { PATH: "/opt/bin" },
      homeDir: POSIX_HOME,
      fs: fakeFs(["/opt/bin/agy"], []),
    });
    expect(posix.detected).toBe(true);
  });

  it("001 cwd の decoy と相対の PATH 要素は拾わない", () => {
    const cwd = join(tmpdir(), "optad-decoy-cwd");
    const fs = fakeFs([`${cwd}/agy`, `${cwd}/rel/agy`], []);
    const r = detectAntigravity({
      platform: "linux",
      env: { PATH: ":.:rel" },
      homeDir: POSIX_HOME,
      fs,
    });
    expect(r.detected).toBe(false);
  });

  it("002 既知の置き場で検出 (PATH 外)", () => {
    const win = detectAntigravity({
      platform: "win32",
      env: { PATH: "C:\\none" },
      homeDir: WIN_HOME,
      fs: fakeFs([`${WIN_HOME}\\.gemini\\bin\\agy.exe`], []),
    });
    expect(win.detected).toBe(true);
    const posix = detectAntigravity({
      platform: "linux",
      env: { PATH: "/none" },
      homeDir: POSIX_HOME,
      fs: fakeFs([`${POSIX_HOME}/.gemini/bin/agy`], []),
    });
    expect(posix.detected).toBe(true);
  });

  it("002 置き場が dir、または ~/.gemini だけでは detected にしない", () => {
    const asDir = detectAntigravity({
      platform: "linux",
      env: { PATH: "/none" },
      homeDir: POSIX_HOME,
      fs: fakeFs([], [`${POSIX_HOME}/.gemini/bin/agy`, `${POSIX_HOME}/.gemini`]),
    });
    expect(asDir.detected).toBe(false);
  });

  it("003 不在は false / false で例外なし", () => {
    for (const dirs of [[], [`${POSIX_HOME}/.gemini`]]) {
      expect(
        detectAntigravity({
          platform: "linux",
          env: { PATH: "/none" },
          homeDir: POSIX_HOME,
          fs: fakeFs([], dirs),
        }),
      ).toEqual({ detected: false, configured: false });
    }
  });

  it("004 configured は antigravity dir の存在だけで決まり、中身を見ない", () => {
    const cfgDir = `${POSIX_HOME}/.gemini/antigravity`;
    const base = { platform: "linux" as const, env: { PATH: "/none" }, homeDir: POSIX_HOME };
    const fsA = fakeFs([], [cfgDir]);
    expect(detectAntigravity({ ...base, fs: fsA })).toEqual({ detected: false, configured: true });
    expect(fsA.asked.filter((p) => p.startsWith(`${cfgDir}/`))).toEqual([]);
    expect(detectAntigravity({ ...base, fs: fakeFs([], []) }).configured).toBe(false);
    expect(detectAntigravity({ ...base, fs: fakeFs([cfgDir], []) }).configured).toBe(false);
  });

  it("005 fs が例外を投げても false (例外なし)", () => {
    const boom = (): never => {
      throw new Error("EACCES");
    };
    const throwing: OptionalAdapterFs = {
      isFile: boom,
      canExecute: boom,
      isDirectory: boom,
    };
    expect(
      detectAntigravity({
        platform: "linux",
        env: { PATH: "/opt/bin" },
        homeDir: POSIX_HOME,
        fs: throwing,
      }),
    ).toEqual({ detected: false, configured: false });
  });

  it("005 home が相対 path でも PATH 検出は巻き込まれない", () => {
    const r = detectAntigravity({
      platform: "linux",
      env: { PATH: "/opt/bin" },
      homeDir: "relative/home",
      fs: fakeFs(["/opt/bin/agy"], ["relative/home/.gemini/antigravity"]),
    });
    expect(r).toEqual({ detected: true, configured: false });
  });
});

describe("U-OPTAD 006 起動しない", () => {
  afterEach(() => {
    vi.doUnmock("node:child_process");
    vi.resetModules();
  });

  it("PATH 上に agy があっても child_process を呼ばない", async () => {
    const calls: string[] = [];
    vi.resetModules();
    vi.doMock("node:child_process", () => {
      const spy = (name: string) => () => {
        calls.push(name);
        throw new Error(`unexpected ${name}`);
      };
      return {
        spawn: spy("spawn"),
        spawnSync: spy("spawnSync"),
        exec: spy("exec"),
        execSync: spy("execSync"),
        execFile: spy("execFile"),
        execFileSync: spy("execFileSync"),
        fork: spy("fork"),
      };
    });
    const mod = await import("../src/runtime/optional-adapters.ts");
    const r = mod.detectOptionalAdapters({
      platform: "linux",
      env: { PATH: "/opt/bin" },
      homeDir: POSIX_HOME,
      fs: fakeFs(["/opt/bin/agy"], []),
    });
    expect(r.antigravity.detected).toBe(true);
    expect(calls).toEqual([]);
  });
});

describe("U-OPTAD detectOptionalAdapters", () => {
  it("antigravity key だけを返す", () => {
    const r = detectOptionalAdapters({
      platform: "linux",
      env: { PATH: "/none" },
      homeDir: POSIX_HOME,
      fs: fakeFs([], []),
    });
    expect(Object.keys(r)).toEqual(["antigravity"]);
  });
});

describe("U-OPTAD status (CLI process)", () => {
  const cliPath = resolve("src", "cli.ts");
  const roots: string[] = [];

  function runStatus(withAgy: boolean, json: boolean) {
    const root = mkdtempSync(join(tmpdir(), "ut-tdd-optad-"));
    roots.push(root);
    const home = join(root, "home");
    const emptyPath = join(root, "path");
    mkdirSync(emptyPath, { recursive: true });
    mkdirSync(home, { recursive: true });
    if (withAgy) {
      mkdirSync(join(home, ".gemini", "bin"), { recursive: true });
      const agyName = process.platform === "win32" ? "agy.exe" : "agy";
      writeFileSync(join(home, ".gemini", "bin", agyName), "", { mode: 0o755 });
      mkdirSync(join(home, ".gemini", "antigravity"), { recursive: true });
    }
    const env: NodeJS.ProcessEnv = {
      SystemRoot: process.env.SystemRoot,
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
      HOME: home,
      USERPROFILE: home,
      APPDATA: join(home, "AppData"),
      PATH: emptyPath,
      UT_TDD_SKIP_UPDATE_CHECK: "1",
    };
    return spawnSync(process.execPath, [cliPath, "status", ...(json ? ["--json"] : [])], {
      cwd: root,
      env,
      encoding: "utf8",
      timeout: 60_000,
    });
  }

  afterEach(() => {
    for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
  });

  it("007 status --json: 不在 / 在 の両方で exit 0、既存 field と mode は不変", () => {
    const absent = runStatus(false, true);
    expect(absent.status).toBe(0);
    const a = JSON.parse(absent.stdout);
    expect(a.optional_adapters).toEqual({ antigravity: { detected: false, configured: false } });
    for (const k of [
      "mode",
      "claude",
      "codex",
      "currentRuntime",
      "availableRuntimes",
      "missingRuntimes",
      "nextAction",
      "outstanding",
      "update",
    ]) {
      expect(a).toHaveProperty(k);
    }
    const present = runStatus(true, true);
    expect(present.status).toBe(0);
    const p = JSON.parse(present.stdout);
    expect(p.optional_adapters).toEqual({ antigravity: { detected: true, configured: true } });
    // 不在時を baseline とし、optional_adapters 以外の既存 field が全て同じ (計数・family に影響しない)。
    for (const k of [
      "mode",
      "claude",
      "codex",
      "currentRuntime",
      "availableRuntimes",
      "missingRuntimes",
      "nextAction",
    ]) {
      expect(p[k]).toEqual(a[k]);
    }
    expect(p.availableRuntimes).not.toContain("antigravity");
  });

  it("008 status (text): optional_adapters の行がちょうど 1 行", () => {
    const absent = runStatus(false, false);
    expect(absent.status).toBe(0);
    const line = (out: string, v: string) =>
      out.split("\n").filter((l) => l === `optional_adapters: antigravity ${v}`);
    expect(line(absent.stdout, "detected=false configured=false")).toHaveLength(1);
    expect(absent.stdout).toContain("mode:");
    const present = runStatus(true, false);
    expect(present.status).toBe(0);
    expect(line(present.stdout, "detected=true configured=true")).toHaveLength(1);
  });
});
