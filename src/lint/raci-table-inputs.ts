import { readFileSync } from "node:fs";
import { join } from "node:path";
import { logicalDocPath } from "../shared/logical-scan.ts";
import { checkRaciTable } from "./raci-table.ts";

export const RACI_TABLE_PATH = "dev/docs/governance/raci.md";

/** 実 repo の raci.md を読んで検査する doctor 用 adapter。読めなければ fail-close。 */
export function checkRaciTableRepo(repoRoot: string): { messages: string[]; ok: boolean } {
  let text: string;
  try {
    text = readFileSync(join(repoRoot, logicalDocPath(repoRoot, RACI_TABLE_PATH)), "utf8");
  } catch {
    return { messages: ["raci-table - violation: raci table could not be read"], ok: false };
  }
  const r = checkRaciTable({ text });
  if (r.ok) return { messages: ["raci-table - ok: 各 gate 行の A は 1 つ"], ok: true };
  return {
    messages: r.findings.map((f) => `raci-table - violation: ${f.code} ${f.process}`),
    ok: false,
  };
}
