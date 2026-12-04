import { describe, expect, it } from "vitest";
import { inspectHostedBuildWorkflow } from "./support/hosted-pack-build-workflow.ts";

// These structural controls only exercise the reader. The admission suite loads the real template.
const command = "node source/scripts/hosted-pack-build.mjs --input run-input.json";
const ref = "${{ needs.verify.outputs.source_sha }}";
const yaml = [
  "on:",
  "  push: { tags: ['v*-canary.*'] }",
  "  workflow_dispatch:",
  "jobs:",
  "  verify:",
  '    outputs: { source_sha: "${{ steps.verify.outputs.source_sha }}" }',
  "    steps: [{ id: verify, run: verify-inputs }]",
  "  build:",
  "    needs: verify",
  "    steps:",
  "      - uses: actions/checkout@0000000000000000000000000000000000000001",
  "        with:",
  "          repository: unison-ai-product/UT-TDD_AGENT-HARNESS",
  `          ref: "${ref}"`,
  "          path: source",
  `      - run: ${command}`,
  "  accept:",
  "    needs: build",
  "    steps: [{ run: accept-candidate }]",
  "  publish:",
  "    needs: accept",
  "    permissions: { contents: write }",
  "    steps: [{ run: gh release create candidate }]",
].join("\n");

describe("U-HPR-025 workflow structure controls", () => {
  it("follows the shared invocation and transitive success dependency", () => {
    expect(inspectHostedBuildWorkflow(yaml)).toEqual({
      kind: "ready",
      buildJob: "build",
      publishJob: "publish",
    });
    expect(
      inspectHostedBuildWorkflow(
        yaml.replace(
          "    needs: accept",
          "    needs: accept\n    if: always() && needs.accept.result == 'success'",
        ),
      ).kind,
    ).toBe("ready");
  });

  it.each([
    ["dispatch absent", "  workflow_dispatch:", ""],
    ["excluded canary tag", "['v*-canary.*']", "['v*-canary.*', '!v0.*']"],
    ["checkout from Pack", "unison-ai-product/UT-TDD_AGENT-HARNESS", "example/pack"],
    ["mutable ref", ref, "main"],
    ["unbound SHA", ref, "0000000000000000000000000000000000000001"],
    ["missing verified output", ref, "${{ needs.absent.outputs.source_sha }}"],
    ["script outside pinned source", command, command.replace("node source/", "node other/")],
    ["unrelated input", command, command.replace("run-input.json", "/dev/null")],
    ["printed command", command, `echo "${command}"`],
    ["commented command", `run: ${command}`, `run: |\n          # ${command}`],
    [
      "build already stopped",
      `      - run: ${command}`,
      `      - run: exit 1\n      - run: ${command}`,
    ],
    [
      "dispatch-only build",
      `      - run: ${command}`,
      `      - if: github.event_name == 'workflow_dispatch'\n        run: ${command}`,
    ],
    [
      "two invocations",
      `      - run: ${command}`,
      `      - run: ${command}\n      - if: github.event_name == 'push'\n        run: ${command}`,
    ],
    ["publication detached", "    needs: accept", "    needs: verify"],
    ["failed build allowed", "    needs: build", "    needs: build\n    if: always()"],
    [
      "skipped acceptance allowed",
      "    needs: accept",
      "    needs: accept\n    if: always() && needs.accept.result != 'failure'",
    ],
    ["unrelated write job", "gh release create candidate", "echo no-release"],
  ])("rejects %s", (_name, original, replacement) => {
    expect(yaml).toContain(original);
    expect(inspectHostedBuildWorkflow(yaml.replace(original, replacement)).kind).toBe(
      "invalid-workflow",
    );
  });
});
