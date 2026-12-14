import {
  PROJECT_IDENTITY_COMMIT_RECOVERY_COMMANDS,
  PROJECT_IDENTITY_ORIGIN_RECOVERY_COMMANDS,
} from "../kernel/project-identity.ts";
import type { SetupResult } from "../setup/index.ts";

/** setup の project identity 結果を標準出力・標準エラーへ報告する (denied は終了コード 2)。 */
export function reportSetupProjectIdentity(identity: SetupResult["projectIdentity"]): void {
  if (identity) {
    if (!identity.ok) {
      process.stderr.write(
        `identity: denied (${identity.error.ruleId}): ${identity.error.message}\n`,
      );
      for (const command of PROJECT_IDENTITY_ORIGIN_RECOVERY_COMMANDS) {
        process.stderr.write(`recovery: ${command}\n`);
      }
      process.exitCode = 2;
    } else if (identity.commitRequired) {
      process.stdout.write(`identity: commit required (${identity.path})\n`);
      for (const command of PROJECT_IDENTITY_COMMIT_RECOVERY_COMMANDS) {
        process.stdout.write(`  ${command}\n`);
      }
    }
  }
}
