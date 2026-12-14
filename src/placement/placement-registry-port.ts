/** 置き場の registry を読む口 (L6 placement-guard §1)。registry の実体は別 Issue の `src/schema/file-placement.ts`。 */
export type PlacementStatus = "placed" | "unplaced" | "outside-governed";

export interface PlacementClassification {
  status: PlacementStatus;
  suggestedPaths: readonly string[];
}

export interface PlacementRegistryPort {
  classify(path: string): PlacementClassification;
}
