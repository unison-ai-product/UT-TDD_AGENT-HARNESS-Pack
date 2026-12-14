import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { removeTestTree } from "./support/temp-tree.ts";

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) removeTestTree(r);
});

function run(doc: unknown | undefined, json: boolean) {
  const root = mkdtempSync(join(tmpdir(), "ut-overrides-cli-"));
  roots.push(root);
  if (doc !== undefined) {
    mkdirSync(join(root, ".ut-tdd", "overrides"), { recursive: true });
    writeFileSync(join(root, ".ut-tdd", "overrides", "o.json"), JSON.stringify(doc));
  }
  return spawnSync(
    process.execPath,
    ["src/cli.ts", "overrides", "check", "--root", root, ...(json ? ["--json"] : [])],
    { encoding: "utf8", timeout: 60_000 },
  );
}

describe("ut-tdd overrides check", () => {
  it("CANDIDATE-U-CONOVR-016 exits 0 for none/strengthening and 1 for weakening", () => {
    const none = run(undefined, true);
    expect(none.status).toBe(0);
    expect(JSON.parse(none.stdout).ok).toBe(true);
    const strong = run({ thresholds: { "code-size.maxFileLines": 400 } }, true);
    expect(strong.status).toBe(0);
    expect(JSON.parse(strong.stdout).effective.thresholds["code-size.maxFileLines"]).toBe(400);
    const weak = run({ thresholds: { "code-size.maxFileLines": 900 } }, true);
    expect(weak.status).toBe(1);
    const parsed = JSON.parse(weak.stdout);
    expect(parsed.ok).toBe(false);
    expect(parsed.rejections[0].reason).toBe("override_threshold_weakened");
    expect("effective" in parsed).toBe(false);
    const plain = run({ thresholds: { "code-size.maxFileLines": 900 } }, false);
    expect(plain.status).toBe(1);
    expect(plain.stderr).toContain("override_threshold_weakened");
  });
});
