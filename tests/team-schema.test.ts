import { describe, expect, it } from "vitest";
import { modelOverrideSchema, reasoningEffortSchema } from "../src/schema/team.ts";

// team 定義 (teamDefinitionSchema / mustSerialize) は #1119 群4 で退役した。
// 正規委譲経路 (adapter / delegation-routing) が使う入力検証だけを残す。
describe("modelOverrideSchema / reasoningEffortSchema (delegation input validation)", () => {
  it("effort は low/medium/middle/high/xhigh のみ受理する", () => {
    for (const effort of ["low", "medium", "middle", "high", "xhigh"]) {
      expect(() => reasoningEffortSchema.parse(effort)).not.toThrow();
    }
    expect(() => reasoningEffortSchema.parse("extreme")).toThrow();
  });

  it("model override は provider model id か family alias のみ受理する", () => {
    expect(() => modelOverrideSchema.parse("typo")).toThrow();
    expect(() => modelOverrideSchema.parse("sonnet")).not.toThrow();
    expect(() => modelOverrideSchema.parse("codex-local")).not.toThrow();
    expect(() => modelOverrideSchema.parse("gpt-5.4")).not.toThrow();
  });

  it("model override rejects shell metacharacters and path-like injection payloads", () => {
    const validModels = [
      "gpt-5.4",
      "gpt-5_4",
      "claude-opus-4-1",
      "codex-gpt-5",
      "haiku",
      "sonnet",
      "opus",
      "local",
    ];
    const invalidModels = [
      "gpt-5;Remove-Item",
      "claude-opus|whoami",
      "codex-local&whoami",
      "gpt-5 $(whoami)",
      "gpt-5 `whoami`",
      "gpt-5 > out.txt",
      "../gpt-5",
      "gpt-\n5",
      "gpt-",
    ];

    for (const model of validModels) expect(() => modelOverrideSchema.parse(model)).not.toThrow();
    for (const model of invalidModels) expect(() => modelOverrideSchema.parse(model)).toThrow();
  });
});
