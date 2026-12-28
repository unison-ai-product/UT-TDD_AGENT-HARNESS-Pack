import { logicalCommand, logicalName } from "../shared/logical-scan.ts";

/** Exact standalone Node scripts approved for execution under dev/scripts/. */
const WINDOWS_CI_SHARD_CHECKS = ["aggregate", "evidence", "partition", "measurement"];

export const ALLOWED_NODE_SCRIPTS = new Set([
  "dev/scripts/build-node.mjs",
  "dev/scripts/node-generation-ci.mjs",
  "dev/scripts/node-generation-ci-aggregate.mjs",
  "dev/scripts/oracle-baseline-ratchet.mjs",
  "dev/scripts/measure-path-impact.mjs",
  "dev/scripts/pack-canary-acceptance.mjs",
  "dev/scripts/codemod-restructure.mjs",
  // Internal gate entry defined by restructure-codemod §13; it receives effectiveTree outside the CLI.
  "dev/scripts/codemod-restructure-internal.mjs",
  // The pinned tree-hash acceptance test invokes this verifier from the execution snapshot with Node.
  "dev/scripts/verify-restructure-tree.mjs",
  "dev/scripts/hosted-pack-build.mjs",
  // AT-DIST-003 collector companions: standalone Node verification and public reads without source dependencies.
  "dev/scripts/pack-canary-public-read.mjs",
  "dev/scripts/pack-canary-publish-comment.mjs",
  "dev/scripts/pack-canary-published-input.mjs",
  ...["005", "005b"].map((id) => `dev/scripts/at-canary-upgrade-${id}.mjs`),
  // UTV4-AC-083 restructure upgrade acceptance (#2421): standalone Node script run by dev/tests/restructure-upgrade-acceptance.test.ts.
  "dev/scripts/at-restructure-upgrade-083.mjs",
  // 共通の実証シナリオ ランナー (#2470): 受入の証跡を取る standalone の Node script。
  "dev/scripts/scenario-run.mjs",
  "dev/scripts/ci-unit-selection.mjs",
  // 6 単位の各ジョブの完了印を書く (#2524、L6 ci-unit-selection §13)。
  "dev/scripts/ci-unit-done.mjs",
  // release-upgrade の前段 job: 依存の install なしで PR の diff から版上げを省けるかを判定する (#2321)。
  "dev/scripts/release-upgrade-scope.mjs",
  // harness-check-pr-discipline の step 入口: Policy Guard 段 A を実行する (#2556)。
  "dev/scripts/harness-policy-stage-a.mjs",
  ...WINDOWS_CI_SHARD_CHECKS.map((check) => `dev/scripts/windows-ci-shard-${check}.mjs`),
]);

/** package.json の script が snapshot runner か vitest run を起動するか。照合は論理名で行う。 */
export function runsVitest(script: string): boolean {
  const command = logicalCommand(script);
  // runner は path の前後の終端まで照合する (`…runner.tsDISABLED` のような別の名前は起動とみなさない)。
  const runner = logicalName("dev/scripts/run-vitest-snapshot.ts").replaceAll(".", "\\.");
  return (
    /\bvitest\s+run\b/.test(command) || new RegExp(`\\b${runner}(?=$|[\\s"'&|;)])`).test(command)
  );
}

/** build の script が Node の builder を起動するか。 */
export function runsNodeBuilder(script: string): boolean {
  const builder = logicalName("dev/scripts/build-node.mjs");
  return [...logicalCommand(script).matchAll(/\bnode\s+(\S+)/g)].some(
    ([, path]) => path === builder,
  );
}
