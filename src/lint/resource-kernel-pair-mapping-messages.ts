import {
  ALLOWED_LANES,
  EXPECTED_CONTRACT_COUNT,
  EXPECTED_ORACLE_COUNT,
  REAL_RUNNER_LANES,
  type ResourceKernelPairMappingResult,
} from "./resource-kernel-pair-mapping.ts";

/** 失敗時の人間向け説明。 */
export function resourceKernelPairMappingMessages(r: ResourceKernelPairMappingResult): string[] {
  const msgs: string[] = [];
  if (r.oracleIdsMissing.length > 0) {
    msgs.push(
      `期待集合 IT-RGK-PHYS-001..${String(EXPECTED_ORACLE_COUNT).padStart(3, "0")} の欠番: ${r.oracleIdsMissing.join(", ")}`,
    );
  }
  if (r.oracleIdsUnknown.length > 0) {
    msgs.push(`期待集合外の oracle ID: ${r.oracleIdsUnknown.join(", ")}`);
  }
  if (r.oracleIdsDuplicated.length > 0) {
    msgs.push(`freeze 属性表で重複する oracle ID: ${r.oracleIdsDuplicated.join(", ")}`);
  }
  if (r.laneDeclarationsMissing.length > 0) {
    msgs.push(`lane 別内訳の宣言が無い lane: ${r.laneDeclarationsMissing.join(", ")}`);
  }
  if (r.laneDeclarationsDuplicated.length > 0) {
    msgs.push(`lane 別内訳の宣言が重複する lane: ${r.laneDeclarationsDuplicated.join(", ")}`);
  }
  for (const mismatch of r.laneCountMismatch) {
    msgs.push(
      `lane 固定件数不一致 (${mismatch.lane}): 期待 ${mismatch.expected} 件 / 実数 ${mismatch.actual} 件`,
    );
  }
  for (const m of r.laneDeclarationMismatch) {
    msgs.push(
      `lane 分布不一致 (${m.lane}): 宣言 ${m.declaredCount} 件 / 宣言 ID ${m.declaredIdCount} 件 / 表 ${m.tableCount} 件` +
        (m.onlyInDeclaration.length > 0 ? `、宣言のみ: ${m.onlyInDeclaration.join(", ")}` : "") +
        (m.onlyInTable.length > 0 ? `、表のみ: ${m.onlyInTable.join(", ")}` : ""),
    );
  }
  if (r.realRunnerTotalMismatch) {
    const { declared, counted } = r.realRunnerTotalMismatch;
    msgs.push(
      counted === 0
        ? `実 runner lane (${REAL_RUNNER_LANES.join(" / ")}) が 0 件 — 全 mock 化された freeze は confirmed 昇格条件を消すため不正`
        : `実 runner lane 合計の宣言 (${declared ?? "宣言なし"}) と実数 (${counted}) が不一致`,
    );
  }
  if (r.oraclesMissingFromMapping.length > 0) {
    msgs.push(
      `PLAN-L5-25 §7.1 の全数写像に現れない L8 oracle: ${r.oraclesMissingFromMapping.join(", ")}`,
    );
  }
  if (r.oraclesMissingFromFreeze.length > 0) {
    msgs.push(
      `写像表が参照するが L8 freeze 属性表に実在しない oracle: ${r.oraclesMissingFromFreeze.join(", ")}`,
    );
  }
  if (r.rowsWithEmptyAttribute.length > 0) {
    msgs.push(`freeze 属性が欠けている行: ${r.rowsWithEmptyAttribute.join(", ")}`);
  }
  if (r.rowsWithUnknownLane.length > 0) {
    msgs.push(
      `lane 語彙外 (${ALLOWED_LANES.join(" / ")}) の行: ${r.rowsWithUnknownLane.join(", ")}`,
    );
  }
  if (r.contractsWithoutOracle.length > 0) {
    msgs.push(`被覆 oracle 0 件の物理契約: ${r.contractsWithoutOracle.join(", ")}`);
  }
  if (r.contractIdsMissing.length > 0) {
    msgs.push(
      `期待集合 C-RGK-01..${EXPECTED_CONTRACT_COUNT} の欠番: ${r.contractIdsMissing.join(", ")}`,
    );
  }
  if (r.contractIdsUnknown.length > 0) {
    msgs.push(`期待集合外の契約 ID: ${r.contractIdsUnknown.join(", ")}`);
  }
  if (r.contractIdsDuplicated.length > 0) {
    msgs.push(`重複する契約 ID: ${r.contractIdsDuplicated.join(", ")}`);
  }
  if (r.contractsWithInvalidSource.length > 0) {
    msgs.push(`出典が §1〜§6 の正規範囲外の契約行: ${r.contractsWithInvalidSource.join(", ")}`);
  }
  return msgs;
}
