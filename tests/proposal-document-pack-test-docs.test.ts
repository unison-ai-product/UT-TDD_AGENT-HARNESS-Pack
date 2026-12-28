import { describe, expect, it } from "vitest";
import { DOCUMENT_PACKS } from "../src/task/proposal-coverage-data.ts";

const TEST_DOCS_BY_PATTERN: Record<string, string[]> = {
  "screen-ui": [
    "acceptance-test-design: user-visible screen behavior",
    "integration-test-design: screen integration path",
  ],
  "business-flow": ["acceptance-test-design: business acceptance"],
  "frontend-design": [
    "acceptance-test-design: UX acceptance",
    "system-test-design: visual/system checks",
  ],
  "ux-research-usability": [
    "acceptance-test-design: UX acceptance task",
    "system-test-design: usability/system validation",
  ],
  "api-if": [
    "integration-test-design: contract/integration path",
    "system-test-design: external behavior",
  ],
  "data-db": [
    "unit-test-design: data unit oracle",
    "integration-test-design: migration/data integration",
  ],
  "batch-report": [
    "unit-test-design: batch/report unit oracle",
    "integration-test-design: batch/report integration",
    "system-test-design: batch/report operational behavior",
  ],
  "report-output": [
    "unit-test-design: report/output unit oracle",
    "system-test-design: report/output validation",
  ],
  "async-job-flow": [
    "unit-test-design: async unit oracle",
    "integration-test-design: async integration",
    "system-test-design: async operational behavior",
  ],
  "notification-message": [
    "unit-test-design: message rendering oracle",
    "integration-test-design: notification integration",
  ],
  "common-component": [
    "unit-test-design: component unit oracle",
    "integration-test-design: component integration",
  ],
  "security-privacy": [
    "acceptance-test-design: security acceptance",
    "system-test-design: security/privacy system checks",
  ],
  "error-observability-audit": [
    "unit-test-design: error/audit unit oracle",
    "system-test-design: observability system behavior",
  ],
  "ops-release-migration": [
    "operational-test-design: operation test plan",
    "system-test-design: release/system verification",
  ],
  "nfr-quality": [
    "acceptance-test-design: quality acceptance",
    "system-test-design: quality/security system check",
  ],
  "test-design": [
    "operational-test-design: overall test strategy",
    "acceptance-test-design: acceptance criteria and UAT",
    "unit-test-design: unit test design",
    "integration-test-design: integration test design",
    "system-test-design: system/regression test design",
  ],
  "backend-function": ["unit-test-design: unit oracle"],
  "workflow-gate": [
    "unit-test-design: workflow unit oracle",
    "integration-test-design: workflow integration",
  ],
  "agent-orchestration": [
    "unit-test-design: agent routing oracle",
    "integration-test-design: agent integration",
  ],
  discovery: ["acceptance-test-design: success condition"],
};

describe("proposal document packs: test design documents", () => {
  it("keeps the order, id, and reason of the test documents for every pattern", () => {
    const actual = Object.fromEntries(
      DOCUMENT_PACKS.map((pack) => [
        pack.pattern,
        pack.testDocs.map((document) => `${document.id}: ${document.reason}`),
      ]),
    );
    expect(actual).toEqual(TEST_DOCS_BY_PATTERN);
    expect(DOCUMENT_PACKS.map((pack) => pack.pattern)).toEqual(Object.keys(TEST_DOCS_BY_PATTERN));
  });

  it("points each test document id at the one document that carries the same name", () => {
    const pathsById = new Map<string, Set<string>>();
    for (const document of DOCUMENT_PACKS.flatMap((pack) => pack.testDocs)) {
      pathsById.set(document.id, (pathsById.get(document.id) ?? new Set()).add(document.path));
    }
    for (const [id, paths] of pathsById) {
      expect([...paths]).toEqual([expect.stringMatching(new RegExp(`/L\\d+-${id}\\.md$`))]);
    }
  });
});
