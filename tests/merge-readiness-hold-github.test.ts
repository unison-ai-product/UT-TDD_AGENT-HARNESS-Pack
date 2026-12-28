import { describe, expect, it } from "vitest";
import { readGhHoldFacts, readGhHoldFactsAsync } from "../src/feedback/merge-hold-github.ts";

// Issue #2793 / L7-merge-readiness-required-check-test-design (GitHub facts adapter).

describe("merge-hold async GitHub facts adapter", () => {
  const prJson = JSON.stringify({
    labels: [{ name: "hold" }],
    body: "Refs #7",
    closingIssuesReferences: [],
  });
  const issueJson = JSON.stringify({ state: "OPEN", labels: [{ name: "hold" }] });

  it("同期版と同じ事実を返す", async () => {
    const sync = readGhHoldFacts(9, (_command, args) => (args[0] === "pr" ? prJson : issueJson));
    const asyncResult = await readGhHoldFactsAsync(9, async (args) =>
      args[0] === "pr" ? prJson : issueJson,
    );
    expect(asyncResult).toEqual(sync);
    expect(asyncResult).toEqual({
      prLabels: ["hold"],
      issues: [{ number: 7, state: "OPEN", labels: ["hold"] }],
      unreadable: [],
      labelsReadable: true,
    });
  });

  it("非同期 PR 読取の reject と不正 JSON は unreadable にする", async () => {
    await expect(
      readGhHoldFactsAsync(9, async () => Promise.reject(new Error("offline"))),
    ).resolves.toEqual({
      prLabels: [],
      issues: [],
      unreadable: [],
      labelsReadable: false,
    });
    await expect(readGhHoldFactsAsync(9, async () => "{")).resolves.toMatchObject({
      labelsReadable: false,
    });
  });

  it("非同期 Issue 読取の reject と不正 JSON は Issue だけを unreadable にする", async () => {
    for (const badIssue of [() => Promise.reject(new Error("offline")), () => "{"]) {
      const facts = await readGhHoldFactsAsync(9, async (args) =>
        args[0] === "pr" ? prJson : await badIssue(),
      );
      expect(facts).toEqual({
        prLabels: ["hold"],
        issues: [],
        unreadable: [7],
        labelsReadable: true,
      });
    }
  });
});
