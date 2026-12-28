/**
 * 送り手 (Codex adapter) の案内: 途中経過は --notify-claude で送らない (Pack#46、issue #1062)。
 * oracle: dev/docs/test-design/harness/L7-unit/L7-consumer-generated-instructions-test-design.md
 *   CANDIDATE-U-CGENI-011 (契約: notification-kind.md §5)。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BUILTIN_GITHUB_TEMPLATES } from "../src/setup/templates.ts";

const MANAGED = /<!-- UT-TDD:managed:start -->[\s\S]*?<!-- UT-TDD:managed:end -->/;

function senderBullets(text: string): string[] {
  const block = MANAGED.exec(text)?.[0] ?? "";
  return block
    .split(/\r?\n/)
    .filter((line) => /^\s*-\s/.test(line) && line.includes("--notify-claude"));
}

describe("途中経過を --notify-claude で送らない案内", () => {
  it("CANDIDATE-U-CGENI-011: AGENTS の managed block は 1 項目で (a)(b)(c) を案内する", () => {
    const template = readFileSync(
      join(process.cwd(), "docs", "templates", "adapter", "AGENTS.md"),
      "utf8",
    );
    const bullets = senderBullets(template);
    expect(bullets).toHaveLength(1);
    const [bullet = ""] = bullets;
    expect(bullet).toContain("返事・review 依頼・引き継ぎ");
    expect(bullet).toContain("途中経過");
    expect(bullet).toContain("Issue / PR のコメント");
    expect(bullet).toContain("--notice-kind status");
  });

  it("CANDIDATE-U-CGENI-011: setup が生成する案内は template と同じ本文で、CLAUDE.md 側には置かない", () => {
    const adapterDir = join(process.cwd(), "docs", "templates", "adapter");
    const tail = (text: string): string | undefined => /途中経過.*$/m.exec(text)?.[0].trim();
    const templateTail = tail(
      senderBullets(readFileSync(join(adapterDir, "AGENTS.md"), "utf8"))[0] ?? "",
    );
    const generated = Object.values(BUILTIN_GITHUB_TEMPLATES).find((text) =>
      text.includes("--notify-claude"),
    );
    expect(templateTail).toBeDefined();
    expect(tail(senderBullets(generated ?? "")[0] ?? "")).toBe(templateTail);
    expect(readFileSync(join(adapterDir, "CLAUDE.md"), "utf8")).not.toContain("--notice-kind");
    expect(generated ?? "").not.toContain("CLAUDE.md --notice-kind");
  });
});
