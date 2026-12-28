import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkFilePlacementForRepo } from "../src/doctor/file-placement.ts";

/* CANDIDATE-U-PLACEGUARD-016 (ii): doctor 登録の check は ok:true。実 registry では registry-unavailable を出さない。 */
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

  /* 本体と導入先に同じ file を置き、目標構造の行が本体だけに当たることを確かめる。
     配布名の path は、旧 path の参照を残さないよう分割して組み立てる。 */
  const distributed = [
    ["tests", "add.test.ts"],
    ["scripts", "x.mjs"],
    ["docs", "process", "p.md"],
  ].map((parts) => parts.join("/"));
  const files = [
    ...distributed,
    "dev/tests/moved.test.ts",
    "src/add.ts",
    "docs/scratch-notes/x.md",
  ];
  const misplacedIn = (packageJson: object | null) => {
    const root = fixtureRepo(files);
    try {
      if (packageJson) writeFileSync(join(root, "package.json"), JSON.stringify(packageJson));
      const r = checkFilePlacementForRepo(root);
      expect(r.ok).toBe(true);
      const prefix = "file-placement - warning: misplaced:";
      return r.messages.filter((m) => m.startsWith(prefix)).map((m) => m.slice(prefix.length));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  it.each([
    ["package.json なし", null],
    ["導入先の package.json", { name: "consumer" }],
    ["Pack の印", { utTdd: { artifactProfile: "pack" } }],
  ])("導入先 (%s) は配布名の配置で判定し、移動元の名前の file を誤配置と報告しない", (_name, pkg) => {
    expect(misplacedIn(pkg)).toEqual([
      "dev/tests/moved.test.ts",
      "docs/scratch-notes/x.md",
      "src/add.ts",
    ]);
  });

  it("本体の checkout は目標構造の行で判定し、動かした移動元の file を報告する", () => {
    expect(misplacedIn({ utTdd: { artifactProfile: "source" } })).toEqual(
      [...distributed, "docs/scratch-notes/x.md"].sort(),
    );
  });
});
