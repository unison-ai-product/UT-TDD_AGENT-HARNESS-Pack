import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkDesignFreezeOwnerGate } from "../src/github/design-freeze-owner.ts";
import { SystemGitCommandPort } from "../src/github/git-diff.ts";
import { gitTextRaw as git } from "./support/git.ts";
import { removeTestTree } from "./support/temp-tree.ts";

/**
 * 再編 (#2868) で docs/ が dev/docs/ へ移っても、L3 / L4 の freeze 検査の対象が減らないことを固定する。
 * 契約: dev/docs/design/harness/L6-function-design/design-freeze-owner-gate.md §2 (oracle: U-DFRZ-010)。
 */
const L3 = "docs/design/harness/L3-functional/a.md";
const L4 = "docs/design/harness/L4-basic-design/d.md";
const L5 = "docs/design/harness/L5-detailed-design/c.md";
const placed = (path: string) => `dev/${path}`;
const doc = (status: "draft" | "confirmed", body = "") =>
  `---\nstatus: ${status}\nowner: PM (codex)\n---\n\n# 本文\n${body}`;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) removeTestTree(root);
});

function write(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text, "utf8");
}

function commit(root: string, message: string): string {
  git(root, "add", "-A");
  git(root, "commit", "--quiet", "-m", message);
  return git(root, "rev-parse", "HEAD").trim();
}

/** owner (codex) と違う family (claude) の commit で before から after へ変え、finding を返す。 */
function findings(before: Record<string, string>, change: (root: string) => void): string[] {
  const root = mkdtempSync(join(tmpdir(), "ut-tdd-freeze-placed-"));
  roots.push(root);
  git(root, "init", "--quiet");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "user.name", "UT-TDD test");
  for (const [path, text] of Object.entries(before)) write(root, path, text);
  const baseRef = commit(root, "seed");
  change(root);
  const headRef = commit(root, "docs: x\n\nCo-Authored-By: Claude <noreply@anthropic.com>");
  const result = checkDesignFreezeOwnerGate({
    baseRef,
    headRef,
    git: new SystemGitCommandPort(root),
  });
  expect(result.error).toBeUndefined();
  return result.findings.map((finding) => `${finding.code}:${finding.path}`);
}

describe("design freeze owner gate: 旧配置と新配置 (dev/docs/) の両方を検査する (#2868)", () => {
  it("U-DFRZ-010: どちらの配置の L3 / L4 も対象、L5 と他の root は対象外", () => {
    const freeze = (path: string) =>
      findings({ [path]: doc("draft") }, (root) => write(root, path, doc("confirmed")));
    for (const path of [L3, L4, placed(L3), placed(L4)])
      expect(freeze(path)).toEqual([`dfrz.freezer_not_owner:${path}`]);
    for (const path of [L5, placed(L5), `product/${L3}`, `dev/${placed(L3)}`])
      expect(freeze(path), path).toEqual([]);
  });

  it("U-DFRZ-010: 移動は移動元の status と比べる (rename でも、削除と追加に分かれても)", () => {
    const move = (from: "draft" | "confirmed", body: string) =>
      findings({ [L3]: doc(from) }, (root) => {
        git(root, "rm", "--quiet", L3);
        write(root, placed(L3), doc("confirmed", body));
      });
    // 2 つ目は本文を大きく変え、git が rename と見なさない場合。
    for (const body of ["", "書き換えた行\n".repeat(200)]) {
      expect(move("confirmed", body)).toEqual([]);
      expect(move("draft", body)).toHaveLength(1);
    }
  });
});
