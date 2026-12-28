import type { DesignDocGranularity, RequiredDocument } from "./classify.ts";

export interface DocumentPack {
  pattern: string;
  level: DesignDocGranularity;
  keywords: string[];
  designDocs: RequiredDocument[];
  testDocs: RequiredDocument[];
  evidence: string[];
  gates: string[];
}

export const LEVEL_RANK: Record<DesignDocGranularity, number> = {
  G0: 0,
  G1: 1,
  G2: 2,
  G3: 3,
  G4: 4,
  G5: 5,
};

export const RANK_LEVEL = Object.fromEntries(
  Object.entries(LEVEL_RANK).map(([level, rank]) => [rank, level]),
) as Record<number, DesignDocGranularity>;

export function doc(id: string, path: string, reason: string): RequiredDocument {
  return { id, path, reason };
}

/** 複数の pack が理由だけを変えて指すテスト設計文書。id と path の組はここだけに置く。 */
const testDesign =
  (id: string, path: string) =>
  (reason: string): RequiredDocument =>
    doc(id, path, reason);

export const acceptanceTestDesign = testDesign(
  "acceptance-test-design",
  "docs/test-design/harness/L12-acceptance-test-design.md",
);
export const integrationTestDesign = testDesign(
  "integration-test-design",
  "docs/test-design/harness/L8-integration-test-design.md",
);
export const operationalTestDesign = testDesign(
  "operational-test-design",
  "docs/test-design/harness/L14-operational-test-design.md",
);
export const systemTestDesign = testDesign(
  "system-test-design",
  "docs/test-design/harness/L9-system-test-design.md",
);
export const unitTestDesign = testDesign(
  "unit-test-design",
  "docs/test-design/harness/L7-unit-test-design.md",
);

// Japanese triggers are represented with escapes so the source stays ASCII while
// proposal text written in Japanese still classifies deterministically.
