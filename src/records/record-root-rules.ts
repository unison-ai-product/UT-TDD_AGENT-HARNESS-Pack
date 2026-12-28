import { GATE_RUN_EVIDENCE_ROOT, GATE_RUN_TMP_PREFIX } from "../gate/run-evidence-envelope.ts";

/**
 * 置き場ごとの列挙の規則 (L6 record-schema-update-gate.md §13)。宣言の無い置き場は規則なしで数える。
 * - `transient_prefix`: root 直下の通常の file でこの prefix で始まるものは記録ではない (atomic write の中間物)。
 */
export interface RecordRootRule {
  readonly transient_prefix?: string;
}
export const RECORD_ROOT_RULES: Readonly<Record<string, RecordRootRule>> = {
  [GATE_RUN_EVIDENCE_ROOT]: {
    transient_prefix: GATE_RUN_TMP_PREFIX,
  },
};
