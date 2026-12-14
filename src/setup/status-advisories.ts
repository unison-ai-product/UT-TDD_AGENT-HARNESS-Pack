// `ut-tdd status` の advisory 部 (update-check + optional adapter 検出) を cli.ts から分離する。
// いずれも情報提示のみで gate ではない。

import {
  detectOptionalAdapters,
  type OptionalAdapterDetection,
} from "../runtime/optional-adapters.ts";
import {
  checkForUpdate,
  nodeUpdateCheckDeps,
  renderUpdateLine,
  UPDATE_CHECK_DISABLE_ENV,
  type UpdateCheckResult,
  updateCheckDisabled,
} from "./update-check.ts";

export interface StatusAdvisories {
  update: UpdateCheckResult;
  optionalAdapters: { antigravity: OptionalAdapterDetection };
  /** text 出力用の追加行 (update 行 + optional_adapters 行)。 */
  textLines: string[];
}

export function collectStatusAdvisories(): StatusAdvisories {
  // PLAN-L7-362: update-check advisory (fail-open、gate ではない)。基準は harness checkout。
  const update =
    process.env[UPDATE_CHECK_DISABLE_ENV] === "1"
      ? updateCheckDisabled(UPDATE_CHECK_DISABLE_ENV)
      : process.env.CI === "true"
        ? updateCheckDisabled("CI")
        : checkForUpdate(nodeUpdateCheckDeps());
  // Issue #2276: optional adapter の検出 (file 存在確認のみ、fail-soft、mode に加算しない)。
  const optionalAdapters = detectOptionalAdapters();
  const ag = optionalAdapters.antigravity;
  return {
    update,
    optionalAdapters,
    textLines: [
      renderUpdateLine(update),
      `optional_adapters: antigravity detected=${ag.detected} configured=${ag.configured}`,
    ],
  };
}
