// `ut-tdd github guard` の出力へ、レッドチームの gate (AC-092 / AC-094、Issue #2482) を合算する。
// gate は harness の source repository (package.json の utTdd.artifactProfile = source) でだけ評価する。
// consumer へは未配布 (L6 redteam-mechanism §11 適用範囲)。登録簿の有無では判定しない。

import { isHarnessSourceCheckout } from "../git/hooks-path.ts";
import { renderGithubOpsGuard } from "../github/ops-guard.ts";
import { createGitRepoGatePort, resolveBaseRef } from "./git-port.ts";
import { evaluateRedTeamRepoGate, renderRedTeamFindings } from "./repo-gate.ts";

const NOT_APPLICABLE = {
  ok: true,
  status: "not_applicable",
  reason: "harness source repository ではない (consumer へのレッドチーム gate は未配布)",
} as const;

/** guard の結果とレッドチームの gate を出力し、終了コード (どちらかが失敗なら 1) を返す。 */
export function emitGuardWithRedTeam(input: {
  result: Parameters<typeof renderGithubOpsGuard>[0];
  baseRef: string;
  json?: boolean;
  cwd?: string;
}): number {
  const { result, baseRef, json } = input;
  const cwd = input.cwd ?? process.cwd();
  if (!isHarnessSourceCheckout(cwd)) {
    if (json)
      process.stdout.write(`${JSON.stringify({ ...result, redteam: NOT_APPLICABLE }, null, 2)}\n`);
    else
      process.stdout.write(
        `${renderGithubOpsGuard(result)}redteam-gate: not_applicable (${NOT_APPLICABLE.reason})\n`,
      );
    return result.ok ? 0 : 1;
  }
  const redteam = evaluateRedTeamRepoGate({
    git: createGitRepoGatePort(cwd),
    baseRef: resolveBaseRef(baseRef, cwd),
  });
  if (json) process.stdout.write(`${JSON.stringify({ ...result, redteam }, null, 2)}\n`);
  else process.stdout.write(renderGithubOpsGuard(result) + renderRedTeamFindings(redteam));
  return result.ok && redteam.ok ? 0 : 1;
}
