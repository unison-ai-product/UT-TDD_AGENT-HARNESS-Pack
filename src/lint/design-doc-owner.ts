import { parse as parseYaml } from "yaml";
import { placedDocId } from "../shared/dual-root-docs.ts";

/** U-DOWN: 設計文書の frontmatter `owner:` を数える lint (純関数)。 */
export type DesignDocOwnerCode =
  | "down.owner_missing"
  | "down.owner_multiple"
  | "down.frontmatter_unreadable"
  | "down.baseline_stale"
  | "down.baseline_grew";

export interface DesignDocOwnerFinding {
  path: string;
  code: DesignDocOwnerCode;
}

export interface DesignDocOwnerDoc {
  path: string;
  text: string;
}

export interface DesignDocOwnerConfig {
  /** owner が無いことを許す導入時点の既存文書 (縮小のみ)。 */
  grandfathered: readonly string[];
  /** 一覧の比較元 (merge-base 時点)。null は導入 PR (比較元の file が無い)。 */
  previousGrandfathered: readonly string[] | null;
  /** merge-base の tree にある設計文書の path。比較元が null (導入 PR) のとき、一覧の path はこの集合に含まれる必要がある。null は読めない扱いで fail-close。 */
  baseTreeDocs: readonly string[] | null;
}

export interface DesignDocOwnerResult {
  ok: boolean;
  findings: DesignDocOwnerFinding[];
}

export interface OwnerCount {
  count: number;
  unreadable: boolean;
}

export function frontmatterOf(text: string): string | null {
  const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  return m ? (m[1] ?? "") : null;
}

export function namesIn(value: unknown): number {
  if (Array.isArray(value)) return value.filter((v) => String(v).trim() !== "").length;
  if (value === null || value === undefined) return 0;
  const withoutParens = String(value).replace(/\([^)]*\)|（[^）]*）/g, "");
  return withoutParens.split(/\s*(?:\/|,|、|\+|&|\band\b)\s*/).filter((s) => s.trim() !== "")
    .length;
}

export function countOwners(text: string): OwnerCount {
  const fm = frontmatterOf(text);
  if (fm === null) return { count: 0, unreadable: false };
  try {
    const data = parseYaml(fm) as Record<string, unknown> | null;
    if (data === null || typeof data !== "object") return { count: 0, unreadable: false };
    return { count: namesIn(data.owner), unreadable: false };
  } catch {
    return { count: 0, unreadable: true };
  }
}

export function checkDesignDocOwners(input: {
  docs: readonly DesignDocOwnerDoc[];
  config: DesignDocOwnerConfig;
}): DesignDocOwnerResult {
  const findings: DesignDocOwnerFinding[] = [];
  // 一覧と文書は文書 ID (placedDocId) で照合する。#2237 の移動の前後で同じ文書は同じ ID になる。
  const grandfathered = new Set(input.config.grandfathered.map(placedDocId));
  for (const doc of input.docs) {
    const { count, unreadable } = countOwners(doc.text);
    const id = placedDocId(doc.path);
    if (unreadable) findings.push({ path: doc.path, code: "down.frontmatter_unreadable" });
    else if (count >= 2) findings.push({ path: doc.path, code: "down.owner_multiple" });
    else if (count === 0 && !grandfathered.has(id))
      findings.push({ path: doc.path, code: "down.owner_missing" });
    else if (count === 1 && grandfathered.has(id))
      findings.push({ path: doc.path, code: "down.baseline_stale" });
  }
  const previous = input.config.previousGrandfathered;
  // 比較元が無い (導入 PR) ときは、merge-base の tree に既に有る文書だけを猶予の対象にする。
  const before = new Set((previous ?? input.config.baseTreeDocs ?? []).map(placedDocId));
  for (const path of new Set(input.config.grandfathered)) {
    if (!before.has(placedDocId(path))) findings.push({ path, code: "down.baseline_grew" });
  }
  findings.sort((a, b) => a.path.localeCompare(b.path) || a.code.localeCompare(b.code));
  return { ok: findings.length === 0, findings };
}
