/** 導入先は切替の後も旧番号の file 名で文書を持つ (C1 名は Pack の契約で固定)。 */
export const C1_NAME = {
  l8: "L8-integration-test-design.md", // v3.1 の配置の file 名
  l9: "L9-system-test-design.md", // v3.1 の配置の file 名
  l10: "L10-ux-validation-test-design.md", // v3.1 の配置の file 名
} as const;

export const C1_DOC = {
  l8: `docs/test-design/${C1_NAME.l8}`,
  l9: `docs/test-design/${C1_NAME.l9}`,
  l10: `docs/test-design/${C1_NAME.l10}`,
} as const;
