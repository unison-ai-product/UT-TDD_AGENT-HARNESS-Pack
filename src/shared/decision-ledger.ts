/**
 * PO 決定台帳の path と sha256 の共有部品 (純粋)。
 * lint と github の双方が使うため、github に依存しない下位の shared に置く (lint -> github の辺を作らない)。
 */

import { createHash } from "node:crypto";

export const DECISION_LEDGER_PATH = "dev/docs/governance/candidates/v4-decision-ledger.json";

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}
