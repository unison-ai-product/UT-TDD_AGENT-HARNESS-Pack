export interface OldVocabAllowedFile {
  path: string;
  reason: string;
  ownerIssue: number;
  retirementCondition: string;
  requiresHeaderNote: boolean;
}

export const OLD_VOCAB_ALLOWED_FILES: readonly OldVocabAllowedFile[] = [
  {
    path: "dev/docs/governance/candidates/ut-tdd-concept-v4-requirements.md",
    reason: "#1791 の層番号の旧→新対応表を持つ",
    ownerIssue: 1791,
    retirementCondition: "なし (対応表は旧語を持たないと成り立たない)",
    requiresHeaderNote: false,
  },
  {
    path: "dev/docs/governance/ut-tdd-agent-harness-concept_v3.1.md",
    reason: "版の付いた v3.1 の構想書。改訂しない",
    ownerIssue: 2419,
    retirementCondition: "なし (版の付いた記録)",
    requiresHeaderNote: true,
  },
  {
    path: "dev/docs/governance/ut-tdd-agent-harness-requirements_v1.2.md",
    reason:
      "版の付いた v3.1 期の要件書。層の表・gate の表・テストの種類の表を v3.1 の番号で持つ。v4 の要件は candidates/ut-tdd-concept-v4-requirements.md が持つ (r4、control の決定 2026-12-09、#2196 のコメント 7538630400)",
    ownerIssue: 1005,
    retirementCondition:
      "工程 ⑥ (要件の再整理と凍結。dev/docs/governance/roadmap.json の S06、親 Issue #1005) で本書が置き換わった時点で登録を消す",
    requiresHeaderNote: true,
  },
  {
    path: "dev/docs/design/harness/L6-function-design/target-placement-registry.md",
    reason: "目標構造の registry の設計。旧 path と旧番号を移動の元として持つ",
    ownerIssue: 2412,
    retirementCondition: "なし",
    requiresHeaderNote: false,
  },
  {
    path: "dev/docs/test-design/harness/L7-unit/L7-target-placement-registry-test-design.md",
    reason: "同上の対の L7",
    ownerIssue: 2412,
    retirementCondition: "なし",
    requiresHeaderNote: false,
  },
  {
    path: "dev/docs/design/harness/L6-function-design/old-vocabulary-boundary.md",
    reason: "本書。旧語を定義する",
    ownerIssue: 2419,
    retirementCondition: "なし",
    requiresHeaderNote: false,
  },
  {
    path: "dev/docs/test-design/harness/L7-unit/L7-old-vocabulary-boundary-test-design.md",
    reason: "本書の対の L7",
    ownerIssue: 2419,
    retirementCondition: "なし",
    requiresHeaderNote: false,
  },
  {
    path: "dev/docs/design/harness/L6-function-design/vmodel-layer-registry.md",
    reason: "層の registry の設計。v3.1 の層と retired_layers を定義する",
    ownerIssue: 2338,
    retirementCondition: "なし",
    requiresHeaderNote: false,
  },
  {
    path: "dev/docs/test-design/harness/L7-unit/L7-vmodel-layer-registry-test-design.md",
    reason: "同上の対の L7",
    ownerIssue: 2338,
    retirementCondition: "なし",
    requiresHeaderNote: false,
  },
  {
    path: "dev/tests/ac082-vocabulary-red.test.ts",
    reason: "本検査器の試験。旧語の一覧と当たる例を刺激と期待値に持つ (r5)",
    ownerIssue: 2419,
    retirementCondition: "なし (検査器がある間は旧語を持たないと成り立たない)",
    requiresHeaderNote: false,
  },
  {
    path: "dev/tests/fixtures/layer-gate-transition-consumer/docs/test-design/L9-system-test-design.md",
    reason: "v3.1 の番号の配置を持つ導入先の文書の写し。表題と本文に旧工程名を持つ (r5)",
    ownerIssue: 2848,
    retirementCondition:
      "導入先の v3.1 の番号の配置を gate が受け付けなくなり、この fixture を消す時点で登録を消す",
    requiresHeaderNote: false,
  },
  {
    path: "dev/tests/fixtures/team-suggest-design-docs-pre-retirement.json",
    reason:
      "team suggest の出力の写し。src/ の定数が返す旧 path を値に持ち、JSON なので引用を書けない (r5)",
    ownerIssue: 2420,
    retirementCondition: "src/ の旧語の残りを 0 件にし、写しの path も改める時点で登録を消す",
    requiresHeaderNote: false,
  },
] as const;

export function validateOldVocabAllowedFiles(rows: readonly OldVocabAllowedFile[]): string[] {
  const errors: string[] = [];
  const paths = new Set<string>();
  for (const [index, row] of rows.entries()) {
    if (!row || typeof row !== "object") {
      errors.push(`allowedFiles[${index}] must be a record`);
      continue;
    }
    const { path, reason, ownerIssue, retirementCondition, requiresHeaderNote } = row;
    if (
      typeof path !== "string" ||
      !path ||
      path.includes("*") ||
      path.includes("?") ||
      path.includes("[") ||
      path.endsWith("/")
    ) {
      errors.push(`allowedFiles[${index}].path must be an exact file path`);
    } else if (paths.has(path)) {
      errors.push(`duplicate allowed file path: ${path}`);
    } else {
      paths.add(path);
    }
    if (typeof reason !== "string" || !reason.trim())
      errors.push(`allowedFiles[${index}].reason must be non-empty`);
    if (!Number.isInteger(ownerIssue) || ownerIssue <= 0)
      errors.push(`allowedFiles[${index}].ownerIssue must be a positive integer`);
    if (typeof retirementCondition !== "string" || !retirementCondition.trim())
      errors.push(`allowedFiles[${index}].retirementCondition must be non-empty`);
    if (typeof requiresHeaderNote !== "boolean")
      errors.push(`allowedFiles[${index}].requiresHeaderNote must be boolean`);
  }
  return errors;
}
