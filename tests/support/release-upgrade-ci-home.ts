// issue #2066 slice B (L6 release-harness-development §5.3): release-upgrade.yml の現行の組み立て step が、
// 合成の denylist を置いた一時 home を用意するための入口。CI 検証専用で、私有の denylist も secret も使わない。
// 合成語と置き場は test と同じ helper (privacy-denylist-home.ts) に任せ、workflow には書かない (U-PRIVSCAN-016)。
// home は絶対 path で渡す。repo の中に置いた denylist は product の側が in-repo として拒否する。
import { isAbsolute } from "node:path";
import { writeSyntheticPrivacyDenylist } from "./privacy-denylist-home.ts";

const [home] = process.argv.slice(2);
if (!home || !isAbsolute(home)) {
  console.error("usage: node dev/tests/support/release-upgrade-ci-home.ts <absolute home>");
  process.exit(2);
}
writeSyntheticPrivacyDenylist(home);
console.log(`synthetic home ready: ${home}`);
