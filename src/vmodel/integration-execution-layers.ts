import { basename } from "node:path";

/**
 * 結合テスト設計の `executed_at_layer` に許す値。旧配置 (L8-*) では L8 だけ。
 * 移動後 (L9-*) は、値を振り直す前の L8 も許す。残った L8 は `test-design-naming` が拒む。
 */
export function integrationExecutionLayers(testDesignPath: string): ReadonlySet<string> {
  const fileLayer = /^L\d+/.exec(basename(testDesignPath))?.[0];
  return new Set(["L8", ...(fileLayer ? [fileLayer] : [])]);
}

/** 実施層が許す値でなければ `forward-freeze-contracts` の違反を返す。 */
export function executionLayerViolation(testDesignPath: string, value: string | undefined) {
  if (value !== undefined && integrationExecutionLayers(testDesignPath).has(value)) return null;
  return {
    path: testDesignPath,
    reason: "l8-execution-layer-mismatch" as const,
    detail: value ?? "missing executed_at_layer",
  };
}
