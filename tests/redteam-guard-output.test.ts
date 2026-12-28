import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { emitGuardWithRedTeam } from "../src/redteam/guard-output.ts";
import { BASELINE_PATH } from "../src/redteam/repo-gate.ts";

const okResult = { ok: true, findings: [] } as unknown as Parameters<
  typeof emitGuardWithRedTeam
>[0]["result"];

const failResult = { ok: false, findings: [] } as unknown as typeof okResult;

function captureRun(
  cwd: string,
  json = true,
  result: typeof okResult = okResult,
): { code: number; out: string } {
  let out = "";
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    out += String(chunk);
    return true;
  });
  try {
    const code = emitGuardWithRedTeam({ result, baseRef: "main", json, cwd });
    return { code, out };
  } finally {
    spy.mockRestore();
  }
}

describe("emitGuardWithRedTeam の適用範囲", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const repo = (pkg: object): string => {
    const d = mkdtempSync(join(tmpdir(), "redteam-guard-"));
    dirs.push(d);
    writeFileSync(join(d, "package.json"), JSON.stringify(pkg));
    return d;
  };

  it("CANDIDATE-U-REDTEAM-024: consumer repo は not_applicable で exit 0", () => {
    const { code, out } = captureRun(repo({ name: "consumer" }));
    expect(code).toBe(0);
    const parsed = JSON.parse(out);
    expect(parsed.redteam.status).toBe("not_applicable");
    expect(parsed.redteam.reason).toBeTruthy();
  });

  it("CANDIDATE-U-REDTEAM-025: source repo は登録簿・baseline が無くても gate を評価して失敗する", () => {
    const { code, out } = captureRun(repo({ utTdd: { artifactProfile: "source" } }), false);
    expect(code).toBe(1);
    expect(out).toContain("redteam-gate:");
    expect(out).not.toContain("not_applicable");
  });

  it("CANDIDATE-U-REDTEAM-026: consumer でも既存 guard の失敗は非 0 のまま、redteam は not_applicable", () => {
    const { code, out } = captureRun(repo({ name: "consumer" }), true, failResult);
    expect(code).toBe(1);
    expect(JSON.parse(out).redteam.status).toBe("not_applicable");
  });

  it("CANDIDATE-U-REDTEAM-027: source repo は baseline を残して登録簿だけ無くても gate を評価して失敗する", () => {
    const dir = repo({ utTdd: { artifactProfile: "source" } });
    const baseline = join(dir, BASELINE_PATH);
    mkdirSync(dirname(baseline), { recursive: true });
    writeFileSync(baseline, "{}");
    const { code, out } = captureRun(dir, false);
    expect(code).toBe(1);
    expect(out).toContain("redteam-gate:");
    expect(out).not.toContain("not_applicable");
  });
});
