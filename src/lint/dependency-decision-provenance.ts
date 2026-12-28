/**
 * 依存の採否 record の出どころ照合 (issue #871、UTV4-AC-087 (b))。
 * 契約: dev/docs/design/harness/L6-function-design/dependency-registry.md §7
 * 新しい台帳は作らず、既存の V4 決定台帳 (active かつ verified の PO の指示の行) を使う。
 * 行の任意項目 `dependency_decisions` が、対象 (name@version) と revision (entry の digest) を名指しする。
 */
import { sha256Hex } from "../shared/decision-ledger.ts";
import type { RegistryEntry } from "./dependency-registry.ts";

interface DependencyDecision {
  name: string;
  version: string;
  target_digest: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const lf = (v: string): string => v.replace(/\r\n/g, "\n");

/**
 * entry の revision (L6 §7)。[name, version, license, purpose, decision] をこの順に並べた
 * JSON 配列の sha256。採否・license・理由・対象の版のどれが変わっても別の revision になる。
 */
export function dependencyEntryDigest(e: RegistryEntry): string {
  const license = e.license.trim().replace(/\s+/g, " ");
  return sha256Hex(
    JSON.stringify([e.name, e.version, license, e.purpose, e.decision].map((v) => lf(v))),
  );
}

function decisionsOf(row: unknown): DependencyDecision[] {
  if (!isRecord(row) || row.status !== "active" || row.verified !== true) return [];
  if (!Array.isArray(row.dependency_decisions)) return [];
  return row.dependency_decisions.filter(
    (d): d is DependencyDecision =>
      isRecord(d) &&
      typeof d.name === "string" &&
      typeof d.version === "string" &&
      typeof d.target_digest === "string",
  );
}

/** name → 出どころが検証できたか。台帳が読めない・壊れているときは全件 false (fail-close)。 */
export function verifyDependencyDecisions(
  ledgerText: string | null,
  entries: readonly RegistryEntry[],
): Record<string, boolean> {
  let rows: unknown[] = [];
  if (ledgerText !== null) {
    try {
      const parsed: unknown = JSON.parse(ledgerText);
      if (Array.isArray(parsed)) rows = parsed;
    } catch {
      rows = [];
    }
  }
  const out: Record<string, boolean> = {};
  for (const e of entries) {
    const digest = dependencyEntryDigest(e);
    // 空の識別子は、台帳側も空で一致しても拒否する (L7 DEPREG-014 (d))
    out[e.name] =
      e.decision_record.trim() !== "" &&
      rows.some(
        (r) =>
          isRecord(r) &&
          typeof r.decision_id === "string" &&
          r.decision_id.trim() !== "" &&
          r.decision_id === e.decision_record &&
          decisionsOf(r).some(
            (d) => d.name === e.name && d.version === e.version && d.target_digest === digest,
          ),
      );
  }
  return out;
}
