/** 右肺のテスト設計の文書を指す証跡 path の判定 (Refs #2868)。 */
import { withPlacedAuthoringPaths } from "../shared/design-root.ts";

/** 配布名。再編の変換が移動先の名前へ書き換えないよう、dir と file 名を分けて組む。 */
const TEST_DESIGN_DIR = "docs/test-design/harness";
const RIGHT_LUNG_TEST_DESIGN_PATHS = new Set(
  ["L8-integration", "L9-system", "L10-ux-validation", "L12-acceptance", "L14-operational"].map(
    (name) => `${TEST_DESIGN_DIR}/${name}-test-design.md`,
  ),
);

/** 本体だけが移動先の path も証跡とする。導入先は配布名だけを読む (logical-path-roots.md §4)。 */
const HARNESS_EVIDENCE_PATHS = withPlacedAuthoringPaths(RIGHT_LUNG_TEST_DESIGN_PATHS);

export function isRightLungTestDesignEvidence(path: string, harness: boolean): boolean {
  const paths = harness ? HARNESS_EVIDENCE_PATHS : RIGHT_LUNG_TEST_DESIGN_PATHS;
  return paths.has(path.replace(/\\/g, "/"));
}
