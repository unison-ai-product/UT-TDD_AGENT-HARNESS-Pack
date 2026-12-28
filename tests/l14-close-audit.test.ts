import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  analyzeL14CloseAudit,
  l14CloseAuditMessages,
  loadL14CloseAuditDocs,
} from "../src/lint/l14-close-audit.ts";
import { placedAuthoringSourcePath } from "../src/shared/design-root.ts";
import { logicalName } from "../src/shared/logical-scan.ts";
import { citedPathsOf, OLD_TESTS, withCitedTree } from "./support/cited-evidence-tree.ts";
import { removeTestTree } from "./support/temp-tree.ts";

const compliant = `# A-TEST

## L14 Close System Foundation Audit Matrix

| Item | Audit question | Current evidence | Gap / boundary | Next action | Status |
|---|---|---|---|---|---|
| workflow-definition | Workflow docs are coherent to L14. | \`dev/docs/process/forward/L08-L14-verification-phase.md\`, \`dev/docs/process/forward/overview.md\`, \`src/gate/right-arm-static.ts\`, \`tests/release-consumer-gates.test.ts\`, \`plans-archive-20261102:src/lint/roadmap-registry.ts\`, \`plans-archive-20261102:tests/roadmap.test.ts\` | none | keep doctor wired | \`closed\` |
| system-foundation | Core gates prove system foundation. | \`src/doctor/index.ts\`, \`tests/doctor.test.ts\`, \`src/lint/runtime-portability.ts\`, \`tests/runtime-portability.test.ts\`, \`package.json\` | none | keep doctor wired | \`closed\` |
| claude-codex-parity | Claude and Codex both work. | \`AGENTS.md\`, \`CLAUDE.md\`, \`.claude/CLAUDE.md\`, \`src/lint/codex-hook-adapter.ts\`, \`tests/codex-hook-adapter.test.ts\`, \`tests/runtime-hook-entrypoints.test.ts\` | Codex hosted/API tools cannot be repo-hook intercepted | keep hosted/API Codex preflight visible | \`partial\` |
| clean-distribution-package | Clean package can install. | \`src/setup/index.ts\`, \`tests/setup.test.ts\`, \`tests/distribution-acceptance.test.ts\`, \`docs/templates/adapter/.claude/settings.json\`, \`docs/templates/adapter/.codex/hooks.json\`, \`README.md\`, \`LICENSE\` | signed tarball signature is not published | record signature | \`external_required\` |
| version-up-nonbreaking | Version bump is nonbreaking. | \`src/setup/index.ts\`, \`tests/setup.test.ts\`, \`dev/docs/process/modes/version-up.md\` | multi-version consumer upgrade is not proven | run tag-pin rollback smoke | \`external_required\` |
| brownfield-onboarding | Existing project is preserved. | \`src/setup/index.ts\`, \`tests/setup.test.ts\`, \`docs/templates/adapter/AGENTS.md\`, \`docs/templates/adapter/CLAUDE.md\`, \`docs/templates/adapter/.claude/settings.json\` | none | keep setup tests | \`closed\` |
| cross-project-test-workflow | Tests work outside dogfood repo. | \`tests/distribution-acceptance.test.ts\`, \`tests/runtime-portability.test.ts\`, \`src/setup/index.ts\`, \`.github/workflows/harness-check.yml\` | true external repo not mutated | run after publication | \`partial\` |
| l1-l2-mock-roundtrip | L2 mock feeds back into L1. | \`dev/docs/design/harness/L2-screen/wireframe.md\`, \`dev/docs/design/harness/L2-screen/screen-list.md\`, \`src/lint/screen-impl-pair-freeze.ts\`, \`src/lint/doc-consistency.ts\`, \`tests/screen-impl-pair-freeze.test.ts\`, \`tests/projection-writer.test.ts\` | prototype review not run | require L1 back-prop when high-fi exists | \`partial\` |
| l10-ux-close | v3.1 L10 UX close is explicit. | \`docs/design/harness/L10-ux/visual-design.md\`, \`.ut-tdd/evidence/g10-ux/20260629-ux-minimum.json\`, \`src/lint/g10-ux-workflow.ts\`, \`tests/g10-ux-workflow.test.ts\`, \`tests/screen-impl-pair-freeze.test.ts\` | none | keep G10 workflow gate | \`closed\` |
| l11-uat-boundary | v3.1 L11 UAT boundary is explicit. | \`tests/l14-close-audit.test.ts\` | PO UAT not run locally | require PO UAT evidence | \`human_required\` |
| l12-release-acceptance-boundary | L12 acceptance boundary is explicit. | \`tests/l14-close-audit.test.ts\` | approved release target and human signoff are missing | require release acceptance evidence | \`human_required\` |
| l13-post-deploy-boundary | L13 post-deploy boundary is explicit. | \`tests/l14-close-audit.test.ts\` | public consumer deployment is not available | after publication record post-deploy observation | \`external_required\` |
| l14-ops-feedback-boundary | L14 operational feedback boundary is explicit. | \`tests/l14-close-audit.test.ts\` | real operations data from a released consumer project is not available | feed post-release operations into feedback_events | \`partial\` |
| drive-model-bookbinding | Drive models merge back to V-model. | \`dev/docs/design/harness/L4-basic-design/function.md\`, \`dev/docs/process/modes/README.md\`, \`src/lint/forward-convergence.ts\`, \`tests/forward-convergence.test.ts\`, \`src/lint/drive-model-passage.ts\` | none | keep convergence lint | \`closed\` |
| l8-l14-right-arm | Right arm is locally closed. | \`tests/l14-close-audit.test.ts\` | PO final signoff and post-deploy evidence are external | PO signoff after post-deploy evidence | \`human_required\` |
| release-publication-boundary | Release publication is controlled. | \`tests/l14-close-audit.test.ts\` | signed tarball signature is not published | record signature | \`external_required\` |
| green-evidence-integrity | Green evidence is trustworthy. | \`tests/l14-close-audit.test.ts\`, \`plans-archive-20261102:src/lint/green-command-digest.ts\`, \`plans-archive-20261102:tests/green-command-digest.test.ts\`, \`.ut-tdd/audit/A-155-green-command-digest-rebind-2026-07-01.md\`, \`.ut-tdd/audit/A-156-pack-repo-default-and-digest-rebind-2026-07-01.md\` | review Green evidence is moving to custody receipt and merge gate | retire the digest lint and strict flag; keep review Green evidence owned by the custody receipt and merge gate | \`partial\` |
`;

function createAuditFixture(content: string = compliant): string {
  const root = mkdtempSync(join(tmpdir(), "ut-tdd-l14-audit-fixture-"));
  const evidencePaths = new Set(
    [...compliant.matchAll(/`([^`]+)`/g)]
      .map((match) => match[1] ?? "")
      .filter(
        (path) =>
          !logicalName(path).startsWith("docs/plans/") &&
          ([".ut-tdd/", ".claude/", ".codex/", "docs/", "src/", "tests/", ".github/"].some(
            (prefix) => logicalName(path).startsWith(prefix),
          ) ||
            ["package.json", "LICENSE", "README.md", "AGENTS.md", "CLAUDE.md"].includes(path)),
      ),
  );
  for (const path of evidencePaths) {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, "fixture evidence\n");
  }
  const auditPath = join(root, ".ut-tdd", "audit", "A-143-l14-close-system-foundation-audit.md");
  mkdirSync(dirname(auditPath), { recursive: true });
  writeFileSync(auditPath, content);
  return root;
}

describe("l14-close-audit", () => {
  it("U-L14CLOSE-001: accepts the complete L14 close audit inventory", () => {
    const root = createAuditFixture();
    try {
      const result = analyzeL14CloseAudit([{ file: "A.md", content: compliant }], root);

      expect(result.ok).toBe(true);
      expect(result.rows).toHaveLength(17);
      expect(l14CloseAuditMessages(result)[0]).toContain("OK");
    } finally {
      removeTestTree(root);
    }
  });

  it("U-L14CLOSE-002: fails when an expected audit item is missing", () => {
    const root = createAuditFixture();
    try {
      const content = compliant.replace(
        "| green-evidence-integrity | Green evidence is trustworthy. | `tests/l14-close-audit.test.ts`, `plans-archive-20261102:src/lint/green-command-digest.ts`, `plans-archive-20261102:tests/green-command-digest.test.ts`, `.ut-tdd/audit/A-155-green-command-digest-rebind-2026-07-01.md`, `.ut-tdd/audit/A-156-pack-repo-default-and-digest-rebind-2026-07-01.md` | review Green evidence is moving to custody receipt and merge gate | retire the digest lint and strict flag; keep review Green evidence owned by the custody receipt and merge gate | `partial` |\n",
        "",
      );
      const result = analyzeL14CloseAudit([{ file: "A.md", content }], root);

      expect(result.ok).toBe(false);
      expect(result.violations).toContainEqual({
        file: "A.md",
        item: "green-evidence-integrity",
        reason: "missing_expected_item",
      });
    } finally {
      removeTestTree(root);
    }
  });

  it("U-L14CLOSE-003: fails open rows without a next action", () => {
    const root = createAuditFixture();
    try {
      const content = compliant.replace(
        "retire the digest lint and strict flag; keep review Green evidence owned by the custody receipt and merge gate | `partial`",
        "none | `partial`",
      );
      const result = analyzeL14CloseAudit([{ file: "A.md", content }], root);

      expect(result.ok).toBe(false);
      expect(result.violations).toContainEqual({
        file: "A.md",
        item: "green-evidence-integrity",
        reason: "open_without_next_action",
      });
    } finally {
      removeTestTree(root);
    }
  });

  it("U-L14CLOSE-004: fails evidence paths that do not exist", () => {
    const root = createAuditFixture();
    try {
      const content = compliant.replace(
        "`dev/docs/process/forward/L08-L14-verification-phase.md`",
        "`docs/missing.md`",
      );
      const result = analyzeL14CloseAudit([{ file: "A.md", content }], root);

      expect(result.ok).toBe(false);
      expect(result.violations).toContainEqual({
        file: "A.md",
        item: "workflow-definition",
        reason: "missing_evidence_path",
      });
    } finally {
      removeTestTree(root);
    }
  });

  it("U-L14CLOSE-005: loads and validates the isolated A-143 audit item order", () => {
    const root = createAuditFixture();
    try {
      const docs = loadL14CloseAuditDocs(root);
      const result = analyzeL14CloseAudit(docs, root);

      expect(docs.length).toBeGreaterThan(0);
      expect(result.ok).toBe(true);
      expect(result.rows.map((row) => row.item)).toEqual([
        "workflow-definition",
        "system-foundation",
        "claude-codex-parity",
        "clean-distribution-package",
        "version-up-nonbreaking",
        "brownfield-onboarding",
        "cross-project-test-workflow",
        "l1-l2-mock-roundtrip",
        "l10-ux-close",
        "l11-uat-boundary",
        "l12-release-acceptance-boundary",
        "l13-post-deploy-boundary",
        "l14-ops-feedback-boundary",
        "drive-model-bookbinding",
        "l8-l14-right-arm",
        "release-publication-boundary",
        "green-evidence-integrity",
      ]);
    } finally {
      removeTestTree(root);
    }
  });

  it("U-L14CLOSE-006: fails when item-specific required evidence is omitted", () => {
    const root = createAuditFixture();
    try {
      const content = compliant.replace(
        "`.ut-tdd/audit/A-155-green-command-digest-rebind-2026-07-01.md`, ",
        "",
      );
      const result = analyzeL14CloseAudit([{ file: "A.md", content }], root);

      expect(result.ok).toBe(false);
      expect(result.violations).toContainEqual({
        file: "A.md",
        item: "green-evidence-integrity",
        reason: "missing_required_evidence_path",
      });
    } finally {
      removeTestTree(root);
    }
  });

  it("U-L14CLOSE-007: reports missing audit file as a violation", () => {
    const root = mkdtempSync(join(tmpdir(), "ut-tdd-l14-audit-"));
    try {
      mkdirSync(join(root, ".ut-tdd", "audit"), { recursive: true });
      writeFileSync(join(root, ".ut-tdd", "audit", ".gitkeep"), "");
      const docs = loadL14CloseAuditDocs(root);
      const result = analyzeL14CloseAudit(docs, root);

      expect(docs).toEqual([]);
      expect(result.ok).toBe(false);
      expect(l14CloseAuditMessages(result)[0]).toContain("A-143 audit not found");
    } finally {
      removeTestTree(root);
    }
  });

  it("U-L14CLOSE-008: fails boundary rows that drop the required external or human marker", () => {
    const root = createAuditFixture();
    try {
      const content = compliant.replace(
        "signed tarball signature is not published",
        "release work remains",
      );
      const result = analyzeL14CloseAudit([{ file: "A.md", content }], root);

      expect(result.ok).toBe(false);
      expect(result.violations).toContainEqual({
        file: "A.md",
        item: "clean-distribution-package",
        reason: "missing_boundary_marker",
      });
    } finally {
      removeTestTree(root);
    }
  });

  const analyzeCited = (placement: "old" | "new", omit: string[] = [], content = compliant) =>
    withCitedTree({ cited: citedPathsOf(compliant), placement, omit }, (root) =>
      analyzeL14CloseAudit([{ file: "A.md", content }], root),
    );

  it("CANDIDATE-U-LGTRANS-011: a record citing old paths passes in both placements", () => {
    const old = analyzeCited("old");
    expect(old.violations).toEqual([]);
    expect(analyzeCited("new")).toEqual(old);
  });

  it("CANDIDATE-U-LGTRANS-011: a citation missing from both placements is reported", () => {
    expect(analyzeCited("new", [`${OLD_TESTS}forward-convergence.test.ts`]).violations).toEqual([
      { file: "A.md", item: "drive-model-bookbinding", reason: "missing_evidence_path" },
    ]);
  });

  it.each([
    "old",
    "new",
  ] as const)("CANDIDATE-U-LGTRANS-012: an old citation is never dropped in the %s placement", (placement) => {
    const missing = `${OLD_TESTS}not-there.test.ts`;
    const cells = "| l11-uat-boundary | v3.1 L11 UAT boundary is explicit. | ";
    const content = compliant.replace(cells, `${cells}\`package.json\`, \`${missing}\`, `);
    const result = analyzeCited(placement, [], content);
    expect(result.violations).toEqual([
      { file: "A.md", item: "l11-uat-boundary", reason: "missing_evidence_path" },
    ]);
    const row = result.rows.find((entry) => entry.item === "l11-uat-boundary");
    expect(row?.evidencePaths).toContain(missing);
  });

  const movedCitations = compliant.replace(
    /`((?:docs|tests)\/[^`]+)`/g,
    (_match, path: string) => `\`${placedAuthoringSourcePath(path) ?? path}\``,
  );

  it("CANDIDATE-U-LGTRANS-011: a record citing moved paths satisfies the required evidence", () => {
    expect(analyzeCited("new", [], movedCitations).violations).toEqual([]);
  });

  it.each([
    ["old", compliant, "tests/doctor.test.ts"],
    ["new", movedCitations, "dev/tests/doctor.test.ts"],
  ] as const)("CANDIDATE-U-LGTRANS-011: a dropped required citation is reported (%s)", (placement, record, cited) => {
    const content = record.replace(`\`${cited}\`, `, "");
    expect(content).not.toBe(record);
    expect(analyzeCited(placement, [], content).violations).toEqual([
      { file: "A.md", item: "system-foundation", reason: "missing_required_evidence_path" },
    ]);
  });

  it("CANDIDATE-U-LGTRANS-012: a missing moved citation is not dropped", () => {
    const missing = "dev/tests/not-there.test.ts";
    const cells = "| l11-uat-boundary | v3.1 L11 UAT boundary is explicit. | ";
    const content = compliant.replace(cells, `${cells}\`package.json\`, \`${missing}\`, `);
    const result = analyzeCited("new", [], content);
    expect(result.violations).toEqual([
      { file: "A.md", item: "l11-uat-boundary", reason: "missing_evidence_path" },
    ]);
  });

  /** l11 の行の正常な引用に、`cited` を混ぜた記録。 */
  const mixed = (cited: string) => {
    const cells = "| l11-uat-boundary | v3.1 L11 UAT boundary is explicit. | ";
    return compliant.replace(cells, `${cells}\`package.json\`, \`${cited}\`, `);
  };
  const l11 = (reason: string) => [{ file: "A.md", item: "l11-uat-boundary", reason }];

  it.each([
    "./tests/not-there.test.ts",
    "./dev/tests/not-there.test.ts",
  ])("CANDIDATE-U-LGTRANS-012: a missing citation written as %s is not dropped", (cited) => {
    expect(analyzeCited("new", [], mixed(cited)).violations).toEqual(l11("missing_evidence_path"));
  });

  it.each([
    "../outside/x.ts",
    "/abs/x.ts",
    "C:/abs/x.ts",
    "vendor/x.ts",
  ])("CANDIDATE-U-LGTRANS-012: an uninterpretable citation %s is a violation", (cited) => {
    expect(analyzeCited("new", [], mixed(cited)).violations).toEqual(
      l11("unresolvable_evidence_path"),
    );
  });

  it("CANDIDATE-U-LGTRANS-012: a ./ citation of an existing file and a command pass", () => {
    const content = mixed("./src/doctor/index.ts`, `bun run test");
    expect(analyzeCited("new", [], content).violations).toEqual([]);
  });
});
