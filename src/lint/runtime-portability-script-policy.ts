/** Exact standalone Node scripts approved for execution under scripts/. */
const WINDOWS_CI_SHARD_CHECKS = ["aggregate", "evidence", "partition", "measurement"];

export const ALLOWED_NODE_SCRIPTS = new Set([
  "scripts/build-node.mjs",
  "scripts/node-generation-ci.mjs",
  "scripts/node-generation-ci-aggregate.mjs",
  "scripts/oracle-baseline-ratchet.mjs",
  "scripts/pack-canary-acceptance.mjs",
  "scripts/hosted-pack-build.mjs",
  // AT-DIST-003 collector companions: standalone Node verification and public reads without source dependencies.
  "scripts/pack-canary-public-read.mjs",
  "scripts/pack-canary-publish-comment.mjs",
  "scripts/pack-canary-published-input.mjs",
  ...["005", "005b"].map((id) => `scripts/at-canary-upgrade-${id}.mjs`),
  "scripts/ci-unit-selection.mjs",
  ...WINDOWS_CI_SHARD_CHECKS.map((check) => `scripts/windows-ci-shard-${check}.mjs`),
]);
