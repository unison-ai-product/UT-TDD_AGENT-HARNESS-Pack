import { describe, expect, it } from "vitest";
import publication from "./fixtures/pack-canary-11-publication.json" with { type: "json" };
import copy from "./fixtures/pack-canary-11-publish-record.json" with { type: "json" };

const record = JSON.parse(copy.raw);
const tag = "v0.2.0-canary.11";
const modulePath = "../scripts/pack-canary-publish-comment.mjs";
const { verifyPublishCommentRecord } = (await import(modulePath)) as {
  verifyPublishCommentRecord(input: { body: string; record: unknown; tag: string }): unknown;
};
const verify = (body: string) => verifyPublishCommentRecord({ body, record, tag });

describe("published comment fence boundary", () => {
  it("reads the actual top-level record and raw JSON", () => {
    expect(verify(publication.comment.body)).toEqual(record);
    expect(verify(copy.raw)).toEqual(record);
  });

  it("does not promote JSON nested in an outer fence with multiword info", () => {
    const nested = `~~~text multiple words\n\`\`\`json\n${copy.raw}\n\`\`\`\n~~~~  \n`;
    expect(() => verify(nested)).toThrow("publish-record-copy-mismatch");
    expect(() => verify(`${publication.comment.body}\n${nested}`)).not.toThrow();
  });

  it("rejects an unclosed outer fence rather than promoting its inner JSON", () => {
    const nested = `\`\`\`\`text multiple words\n\`\`\`json\n${copy.raw}\n\`\`\`\n`;
    expect(() => verify(nested)).toThrow("publish-record-copy-mismatch");
  });
});
