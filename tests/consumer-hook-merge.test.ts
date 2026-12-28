import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkSetupSmoke } from "../src/doctor/setup-smoke.ts";
import { emitSetup, planSetup } from "../src/setup/index.ts";
import { BUILTIN_GITHUB_TEMPLATES } from "../src/setup/templates.ts";
import { mockDeps } from "./support/setup-test-helpers.ts";

const claudePath = join(".claude", "settings.json");
const codexPath = join(".codex", "hooks.json");
const ownHook = { hooks: [{ type: "command", command: "npm run lint" }] };

function setup(existing: Record<string, string>) {
  const deps = mockDeps({ templates: BUILTIN_GITHUB_TEMPLATES });
  for (const [path, text] of Object.entries(existing)) deps.files.set(join("/repo", path), text);
  const run = () => emitSetup(planSetup("0-A", { dryRun: false }), deps.templates, deps);
  const written = run();
  return {
    written,
    run,
    text: (path: string) => deps.files.get(join("/repo", path)) ?? "",
    write: (path: string, text: string) => deps.files.set(join("/repo", path), text),
    smoke: () => checkSetupSmoke(deps),
  };
}

describe("B09: existing hook settings", () => {
  it("adds the harness hooks to settings that have none and keeps the consumer's own", () => {
    const result = setup({
      [claudePath]: JSON.stringify({ permissions: { allow: ["Bash(ls:*)"] } }),
      [codexPath]: JSON.stringify({ hooks: { Stop: [ownHook] } }),
    });
    expect(result.written).toEqual(expect.arrayContaining([claudePath, codexPath]));
    expect(JSON.parse(result.text(claudePath)).permissions).toEqual({ allow: ["Bash(ls:*)"] });
    expect(JSON.parse(result.text(codexPath)).hooks.Stop[0]).toEqual(ownHook);
    expect(result.smoke().messages).toEqual([
      expect.stringContaining("setup-smoke - OK (checked=23, failed=0)"),
    ]);
    expect(result.run()).toEqual([]);
  });

  it("leaves partly wired, unreadable and unexpected settings untouched", () => {
    const partly = JSON.stringify({
      hooks: { Stop: [{ hooks: [{ command: "node .ut-tdd/bin/ut-tdd.mjs session summary" }] }] },
    });
    // CP932 の「テスト」を UTF-8 として読んだ文字列。書き戻すと元の文字を失う。
    const cp932 = `{"env":{"NOTE":"${Buffer.from([0x83, 0x65, 0x83, 0x58, 0x83, 0x67]).toString("utf8")}"}}`;
    for (const text of [partly, cp932, "{ // comment\n}", "[]", '{"hooks":[]}'])
      expect(setup({ [claudePath]: text }).text(claudePath)).toBe(text);
  });

  it("smoke accepts an extra consumer hook but rejects a harness hook outside the launcher", () => {
    const result = setup({});
    const settings = JSON.parse(result.text(claudePath));
    const withHook = (command: string) =>
      JSON.stringify({
        ...settings,
        hooks: { ...settings.hooks, Stop: [...settings.hooks.Stop, { hooks: [{ command }] }] },
      });
    result.write(claudePath, withHook("npm run lint"));
    expect(result.smoke().ok).toBe(true);
    result.write(claudePath, withHook("node /opt/ut-tdd/src/cli.ts session summary"));
    expect(result.smoke().messages.join("\n")).toContain("missing portable-hook-paths");
    result.write(claudePath, JSON.stringify({ hooks: { Stop: [ownHook] } }));
    expect(result.smoke().messages.join("\n")).toContain("missing claude-hook:");
  });
});
