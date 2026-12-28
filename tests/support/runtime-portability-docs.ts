import {
  analyzeRuntimePortability,
  type RuntimePortabilityDoc,
  type RuntimePortabilityResult,
} from "../../src/lint/runtime-portability.ts";
import { logicalName } from "../../src/shared/logical-scan.ts";

/**
 * 本体の checkout を装う fixture を検査する。実際の読み手 (loadRuntimePortabilityDocs) と同じく
 * 論理名を付けて渡すので、fixture の path が移動 (#2868) の前後どちらの配置でも同じ規則が当たる。
 */
export function analyzeHarnessDocs(docs: RuntimePortabilityDoc[]): RuntimePortabilityResult {
  return analyzeRuntimePortability(
    docs.map((doc) => ({ ...doc, logicalPath: logicalName(doc.path) })),
  );
}
