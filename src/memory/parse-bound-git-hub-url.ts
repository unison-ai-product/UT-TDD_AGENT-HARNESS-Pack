/** GitHub URL を repository identity に束縛して解析する (PR / Issue のみ)。 */
export function parseBoundGitHubUrl(
  value: string,
  repositoryIdentity: string,
): { kind: "pull" | "issue"; number: number } | null {
  const escapedIdentity = repositoryIdentity.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(
    `^https://github\\.com/${escapedIdentity}/(pull|issues)/([1-9][0-9]*)$`,
  ).exec(value);
  if (!match) return null;
  const number = Number(match[2]);
  if (!Number.isSafeInteger(number)) return null;
  return { kind: match[1] === "pull" ? "pull" : "issue", number };
}
