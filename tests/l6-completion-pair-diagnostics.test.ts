import { describe, expect, it } from "vitest";
import { analyzeL6Completion, l6CompletionMessages } from "../src/lint/l6-completion.ts";

describe("L6 completion selected L7 pair diagnostics", () => {
  it("U-L6COMP-011: reports distinct unconfirmed selected L7 pair filenames", () => {
    const l6Docs = [
      {
        path: "dev/docs/design/harness/L6-function-design/pair-draft-a.md",
        text: "---\nstatus: confirmed\nissue: 1374\npair_artifact: docs/test-design/harness/L7-shared-draft.md\n---\nL6 contract marker: f(x: X) => Y. DbC pre/post. U-L6COMP-011.",
      },
      {
        path: "dev/docs/design/harness/L6-function-design/pair-draft-b.md",
        text: "---\nstatus: confirmed\nissue: 1374\npair_artifact: docs/test-design/harness/L7-shared-draft.md\n---\nL6 contract marker: g(x: X) => Y. DbC pre/post. U-L6COMP-011.",
      },
      {
        path: "dev/docs/design/harness/L6-function-design/pair-no-status.md",
        text: "---\nstatus: confirmed\nissue: 1374\npair_artifact: docs/test-design/harness/L7-no-status.md\n---\nL6 contract marker: h(x: X) => Y. DbC pre/post. U-L6COMP-011.",
      },
      {
        path: "dev/docs/design/harness/L6-function-design/pair-confirmed.md",
        text: "---\nstatus: confirmed\nissue: 1374\npair_artifact: docs/test-design/harness/L7-confirmed.md\n---\nL6 contract marker: i(x: X) => Y. DbC pre/post. U-L6COMP-011.",
      },
    ];
    const l7Docs = [
      {
        path: "docs/test-design/harness/L7-shared-draft.md",
        text: "---\nartifact_type: test_design\nexecuted_at_layer: L7\nstatus: draft\n---\npair-draft-a.md pair-draft-b.md",
      },
      {
        path: "docs/test-design/harness/L7-no-status.md",
        text: "---\nartifact_type: test_design\nexecuted_at_layer: L7\n---\npair-no-status.md",
      },
      {
        path: "docs/test-design/harness/L7-confirmed.md",
        text: "---\nartifact_type: test_design\nexecuted_at_layer: L7\nstatus: confirmed\n---\npair-confirmed.md",
      },
      {
        path: "docs/test-design/harness/L7-unselected-draft.md",
        text: "---\nartifact_type: test_design\nexecuted_at_layer: L7\nstatus: draft\n---\nunrelated.md",
      },
    ];
    const result = analyzeL6Completion({
      l6Docs,
      l6Plans: [],
      l7Text: l7Docs[0].text,
      l7Docs,
      gateText: "| Gate | Status | Evidence |\n|---|---|---|\n| G6 | PASS | fixture |",
    });

    expect(result.ready).toBe(false);
    expect(result.l7Status).toBe("draft");
    expect(result.g6Status).toBe("PASS");
    expect(result.missingDocPairArtifacts).toEqual([]);
    expect(result.missingL7DocRefs).toEqual([]);
    expect(
      l6CompletionMessages(result).filter((message) =>
        message.includes("selected L7 pair docs not confirmed"),
      ),
    ).toEqual([
      "l6-completion — selected L7 pair docs not confirmed: L7-no-status.md, L7-shared-draft.md",
    ]);
  });
});
