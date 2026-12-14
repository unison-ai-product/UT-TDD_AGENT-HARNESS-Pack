import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkFilePlacementForRepo } from "../src/doctor/file-placement.ts";

/* CANDIDATE-U-PLACEGUARD-016 (ii): doctor 登録の check は ok:true。段階 1 の実 registry では registry-unavailable を出さない。 */
function fixtureRepo(files: string[]): string {
  const root = mkdtempSync(join(tmpdir(), "ut-tdd-file-placement-"));
  execFileSync("git", ["init", "-q"], { cwd: root });
  for (const f of files) {
    mkdirSync(dirname(join(root, f)), { recursive: true });
    writeFileSync(join(root, f), "x\n");
  }
  execFileSync("git", ["add", "-A"], { cwd: root });
  return root;
}

describe("doctor file-placement check (b)", () => {
  it("CANDIDATE-U-PLACEGUARD-016: 実 registry で判定し ok:true、registry-unavailable を出さない", () => {
    const root = fixtureRepo(["docs/adr/a.md", "src/cli.ts", "docs/scratch-notes/x.md"]);
    try {
      const r = checkFilePlacementForRepo(root);
      expect(r.ok).toBe(true);
      expect(r.messages.some((m) => m.includes("registry-unavailable"))).toBe(false);
      expect(r.messages).toContain("file-placement - warning: misplaced:docs/scratch-notes/x.md");
      expect(r.messages).toContain("file-placement - misplaced=1");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
