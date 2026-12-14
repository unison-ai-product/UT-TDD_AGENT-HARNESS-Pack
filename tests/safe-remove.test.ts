import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { detachLinksBeforeRemove, type LinkOps } from "../src/runtime/safe-remove.ts";

// #661: 再帰削除が junction / symlink を辿ってリンク先を消す事故の再発防止。
const created: string[] = [];
afterEach(() => {
  for (const d of created.splice(0)) rmSync(d, { recursive: true, force: true });
});

function fixture(): { victim: string; dir: string; sentinel: string } {
  const victim = mkdtempSync(join(tmpdir(), "ut-safeRm-victim-"));
  const dir = mkdtempSync(join(tmpdir(), "ut-safeRm-dir-"));
  created.push(dir, victim);
  const sentinel = join(victim, "keep.txt");
  writeFileSync(sentinel, "keep");
  writeFileSync(join(dir, "own.txt"), "own");
  return { victim, dir, sentinel };
}

describe("detachLinksBeforeRemove", () => {
  it("U-SAFERM-001 直下の node_modules junction だけを外し、リンク先は残す", () => {
    const { victim, dir, sentinel } = fixture();
    symlinkSync(victim, join(dir, "node_modules"), "junction");
    detachLinksBeforeRemove(dir);
    rmSync(dir, { recursive: true, force: true });
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(sentinel)).toBe(true);
  });

  it("U-SAFERM-002 対象そのものがリンクなら、リンクだけを外す", () => {
    const { victim, sentinel } = fixture();
    const link = join(tmpdir(), `ut-safeRm-link-${process.pid}`);
    created.push(link);
    symlinkSync(victim, link, "junction");
    detachLinksBeforeRemove(link);
    expect(existsSync(link)).toBe(false);
    expect(existsSync(sentinel)).toBe(true);
  });

  it("U-SAFERM-003 通常ディレクトリの実体と無い対象には何もしない", () => {
    const { dir } = fixture();
    mkdirSync(join(dir, "node_modules"));
    detachLinksBeforeRemove(dir);
    expect(existsSync(join(dir, "node_modules"))).toBe(true);
    expect(() => detachLinksBeforeRemove(join(dir, "missing"))).not.toThrow();
  });

  it("U-SAFERM-004 リンクを外せないときは例外で拒否する", () => {
    const ops: LinkOps = {
      lstatIsLink: () => true,
      unlinkLink: () => {
        throw new Error("EPERM");
      },
      listChildren: () => [],
    };
    expect(() => detachLinksBeforeRemove("x", ops)).toThrow(/safe_remove_unlink_failed/);
  });

  it("U-SAFERM-005 外した後もリンクが残るなら例外で拒否する", () => {
    const ops: LinkOps = { lstatIsLink: () => true, unlinkLink: () => {}, listChildren: () => [] };
    expect(() => detachLinksBeforeRemove("x", ops)).toThrow(/safe_remove_link_remains/);
  });

  it("U-SAFERM-006 子の列挙に失敗したら (ENOTDIR 以外) 例外で拒否する", () => {
    const ops: LinkOps = {
      lstatIsLink: () => false,
      unlinkLink: () => {},
      listChildren: () => {
        throw Object.assign(new Error("denied"), { code: "EACCES" });
      },
    };
    expect(() => detachLinksBeforeRemove("x", ops)).toThrow(/safe_remove_inspect_failed/);
    const notDir: LinkOps = {
      ...ops,
      listChildren: () => {
        throw Object.assign(new Error("nd"), { code: "ENOTDIR" });
      },
    };
    expect(() => detachLinksBeforeRemove("x", notDir)).not.toThrow();
  });
});
