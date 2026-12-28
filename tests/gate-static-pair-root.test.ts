import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { analyzeLayerPairGate, evaluateStaticGate } from "../src/gate/static.ts";
import { analyzePairFreeze, loadPairDocs, type PairDoc } from "../src/vmodel/lint.ts";
import { removeTestTree } from "./support/temp-tree.ts";

const OLD_HARNESS_PAIR = "docs/test-design/harness/L10-ux-validation-test-design.md"; // v3.1 の配置の path
const CONSUMER_PAIR = "docs/test-design/L10-ux-validation-test-design.md"; // v3.1 の番号の導入先の path

type PairLayout = "old-harness" | "new-harness" | "consumer";

const layouts: Record<
  PairLayout,
  { designRoot: string; testDesignRoot: string; expectedPair: string }
> = {
  "old-harness": {
    designRoot: "docs/design/harness",
    testDesignRoot: "docs/test-design/harness",
    expectedPair: OLD_HARNESS_PAIR,
  },
  "new-harness": {
    designRoot: "dev/docs/design/harness",
    testDesignRoot: "dev/docs/test-design/harness",
    expectedPair: "dev/docs/test-design/harness/L11-ux/L11-ux-validation-test-design.md",
  },
  consumer: {
    designRoot: "docs/design",
    testDesignRoot: "docs/test-design",
    expectedPair: CONSUMER_PAIR,
  },
};

function createRoot(
  layout: PairLayout,
  options: {
    wireframePair?: string | null;
    includePair?: boolean;
    includeLegacyPair?: boolean;
    includeL4?: boolean;
  } = {},
): string {
  const root = mkdtempSync(join(tmpdir(), "ut-static-pair-root-"));
  const paths = layouts[layout];
  mkdirSync(join(root, paths.designRoot), { recursive: true });
  mkdirSync(join(root, paths.testDesignRoot), { recursive: true });
  const write = (relativePath: string, content: string) => {
    const target = join(root, relativePath);
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, content, "utf8");
  };
  try {
    const field =
      options.wireframePair === null
        ? ""
        : `pair_artifact: ${options.wireframePair ?? paths.expectedPair}\n`;
    write(
      `${paths.designRoot}/L2-screen/wireframe.md`,
      `---\nlayer: L2\nstatus: confirmed\n${field}---\nwireframe fixture\n`,
    );
    if (options.includePair !== false) {
      write(
        paths.expectedPair,
        `---\nlayer: L2\nstatus: confirmed\npair_artifact: ${paths.designRoot}/L2-screen/\n---\nL2 test design fixture\n`,
      );
    }
    if (options.includeLegacyPair) {
      write(
        OLD_HARNESS_PAIR,
        "---\nlayer: L2\nstatus: confirmed\npair_artifact: docs/design/harness/L2-screen/\n---\nlegacy pair fixture\n",
      );
    }
    if (options.includeL4) {
      const design = `${paths.designRoot}/L4-basic-design/function.md`;
      const pair = `${paths.testDesignRoot}/L12-acceptance-test-design.md`;
      write(design, `---\nlayer: L4\nstatus: confirmed\npair_artifact: ${pair}\n---\nL4 fixture\n`);
      write(
        pair,
        `---\nlayer: L4\nstatus: confirmed\npair_artifact: ${paths.designRoot}/L4-basic-design/\n---\nL4 test fixture\n`,
      );
    }
    return root;
  } catch (error) {
    removeTestTree(root);
    throw error;
  }
}

const pairDoc = (path: string, layer: string, pairArtifact: string): PairDoc => ({
  path,
  layer,
  pairArtifact,
  status: "confirmed",
});

describe("static G2 pair root resolution", () => {
  it.each([
    ["CANDIDATE-U-LPGROOT-001", "old-harness"],
    ["CANDIDATE-U-LPGROOT-002", "new-harness"],
    ["CANDIDATE-U-LPGROOT-003", "consumer"],
  ] as const)("%s accepts the %s layout pair through public G2", (_id, layout) => {
    const root = createRoot(layout);
    try {
      const result = evaluateStaticGate({ gate: "G2", repoRoot: root });
      expect(result).toMatchObject({ gate: "G2", applicable: true, passed: true });
      expect(result.messages.join("\n")).not.toContain("mock=missing");
    } finally {
      removeTestTree(root);
    }
  });

  it("CANDIDATE-U-LPGROOT-004 prefers the new root and does not fall back to an old pair", () => {
    const valid = createRoot("new-harness", { includeLegacyPair: true });
    const missing = createRoot("new-harness", {
      includePair: false,
      includeLegacyPair: true,
    });
    try {
      expect(evaluateStaticGate({ gate: "G2", repoRoot: valid }).passed).toBe(true);
      const result = evaluateStaticGate({ gate: "G2", repoRoot: missing });
      expect(result).toMatchObject({ applicable: true, passed: false });
      expect(result.messages.join("\n")).toContain("orphan paths:");
      expect(result.messages.join("\n")).not.toContain("mock=missing");
    } finally {
      removeTestTree(valid);
      removeTestTree(missing);
    }
  });

  it.each([
    "dev/docs/test-design/harness/L10-ux-validation-test-design.md", // v3.1 の名前を拒否する入力
    "docs/test-design/harness/L11-ux/L11-ux-validation-test-design.md",
    "dev/docs/test-design/L11-ux/L11-ux-validation-test-design.md",
    "dev/dev/docs/test-design/harness/L11-ux/L11-ux-validation-test-design.md",
  ])("CANDIDATE-U-LPGROOT-005 rejects wrong new-root path %s", (wireframePair) => {
    const root = createRoot("new-harness", { wireframePair });
    try {
      const result = evaluateStaticGate({ gate: "G2", repoRoot: root });
      expect(result).toMatchObject({ applicable: true, passed: false });
      expect(result.messages.join("\n")).toContain("mock=missing");
    } finally {
      removeTestTree(root);
    }
  });

  it.each([
    ["old-harness", "docs/test-design/harness/L10-ux-validation.md"], // v3.1 の名前を拒否する入力
    ["old-harness", "docs/test-design/harness/L11-ux/L11-ux-validation-test-design.md"],
    ["new-harness", "dev/docs/test-design/harness/L11-ux/L10-ux-validation-test-design.md"], // v3.1 の名前を拒否する入力
    ["new-harness", "dev/docs/test-design/harness/L11-ux/L11-ux-validation.md"],
    ["consumer", "docs/test-design/L10-ux-validation.md"], // v3.1 の名前を拒否する入力
    ["consumer", "docs/test-design/L11-ux/L11-ux-validation-test-design.md"],
  ] as const)("CANDIDATE-U-LPGROOT-006 rejects wrong %s filename %s", (layout, wireframePair) => {
    const root = createRoot(layout, { wireframePair });
    try {
      const result = evaluateStaticGate({ gate: "G2", repoRoot: root });
      expect(result).toMatchObject({ applicable: true, passed: false });
      expect(result.messages.join("\n")).toContain("mock=missing");
      expect(
        analyzeLayerPairGate(loadPairDocs(root), "G2", {
          layer: "L2",
          l10PairPath: layouts[layout].expectedPair,
        }).mockMissing,
      ).toBe(true);
    } finally {
      removeTestTree(root);
    }
  });

  it.each([
    "old-harness",
    "new-harness",
    "consumer",
  ] as const)("CANDIDATE-U-LPGROOT-007 distinguishes missing/wrong strings and missing targets in %s", (layout) => {
    const missingField = createRoot(layout, { wireframePair: null });
    const wrongField = createRoot(layout, { wireframePair: "docs/test-design/wrong.md" });
    const missingTarget = createRoot(layout, { includePair: false });
    try {
      for (const root of [missingField, wrongField]) {
        const result = evaluateStaticGate({ gate: "G2", repoRoot: root });
        expect(result).toMatchObject({ applicable: true, passed: false });
        expect(result.messages.join("\n")).toContain("mock=missing");
        expect(
          analyzeLayerPairGate(loadPairDocs(root), "G2", {
            layer: "L2",
            l10PairPath: layouts[layout].expectedPair,
          }).mockMissing,
        ).toBe(true);
      }

      const result = evaluateStaticGate({ gate: "G2", repoRoot: missingTarget });
      expect(result).toMatchObject({ applicable: true, passed: false });
      expect(result.messages.join("\n")).toContain("orphan paths:");
      expect(result.messages.join("\n")).not.toContain("mock=missing");
      const docs = loadPairDocs(missingTarget);
      expect(analyzePairFreeze(docs).orphans).toContainEqual(
        expect.objectContaining({ reason: "ref-unresolved" }),
      );
      expect(
        analyzeLayerPairGate(docs, "G2", {
          layer: "L2",
          l10PairPath: layouts[layout].expectedPair,
        }).mockMissing,
      ).toBe(false);
    } finally {
      removeTestTree(missingField);
      removeTestTree(wrongField);
      removeTestTree(missingTarget);
    }
  });

  it("CANDIDATE-U-LPGROOT-008 preserves the legacy string API and uses explicit object paths", () => {
    const docs = [
      pairDoc("docs/design/harness/L2-screen/wireframe.md", "L2", OLD_HARNESS_PAIR),
      pairDoc(OLD_HARNESS_PAIR, "L2", "docs/design/harness/L2-screen/"),
    ];
    expect(analyzeLayerPairGate(docs, "G2", "L2").ok).toBe(true);
    expect(
      analyzeLayerPairGate(docs, "G2", {
        layer: "L2",
        l10PairPath: OLD_HARNESS_PAIR,
      }).ok,
    ).toBe(true);
    expect(
      analyzeLayerPairGate(docs, "G2", { layer: "L2", l10PairPath: "wrong.md" }).mockMissing,
    ).toBe(true);
  });

  it("CANDIDATE-U-LPGROOT-009 keeps the public G4 pair gate independent of L2 mapping", () => {
    const root = createRoot("new-harness", { includeL4: true });
    try {
      const result = evaluateStaticGate({ gate: "G4", repoRoot: root });
      expect(result).toMatchObject({ gate: "G4", applicable: true, passed: true });
      expect(result.messages.join("\n")).not.toContain("mock=missing");
    } finally {
      removeTestTree(root);
    }
  });

  it("CANDIDATE-U-LPGROOT-010 keeps public failures applicable and classifies all pair failures", () => {
    const success = createRoot("new-harness");
    const missingField = createRoot("new-harness", { wireframePair: null });
    const wrongField = createRoot("new-harness", { wireframePair: "wrong.md" });
    const orphan = createRoot("new-harness", { includePair: false });
    try {
      expect(evaluateStaticGate({ gate: "G2", repoRoot: success })).toMatchObject({
        applicable: true,
        passed: true,
      });
      for (const root of [missingField, wrongField]) {
        const result = evaluateStaticGate({ gate: "G2", repoRoot: root });
        expect(result).toMatchObject({ applicable: true, passed: false });
        expect(result.messages.join("\n")).toContain("mock=missing");
      }
      const orphanResult = evaluateStaticGate({ gate: "G2", repoRoot: orphan });
      expect(orphanResult).toMatchObject({ applicable: true, passed: false });
      expect(orphanResult.messages.join("\n")).toContain("orphan paths:");
      expect(orphanResult.messages.join("\n")).not.toContain("mock=missing");
    } finally {
      removeTestTree(success);
      removeTestTree(missingField);
      removeTestTree(wrongField);
      removeTestTree(orphan);
    }
  });
});
