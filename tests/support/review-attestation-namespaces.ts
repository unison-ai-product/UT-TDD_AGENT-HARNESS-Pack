// strict review の attestation に載る author / reviewer の保存先 (#2480 AC-063 c)。fixture では
// 別々で、解決済みの値を使う。`role` と `exitCode` の 2 行をこの展開で置き換え、既存 test の行数を増やさない。
export function okAttestation(exitCode = 0, role = "blind-reviewer") {
  return {
    role,
    exitCode,
    authorContextNamespace: "/test/author-store",
    reviewerContextNamespace: "/test/reviewer-store",
    authorNamespaceResolved: true,
    reviewerNamespaceResolved: true,
  };
}
