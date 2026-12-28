import type { PrSnapshot, RemovalReport, Unit } from "./migration-metrics-types.ts";
import { UNITS } from "./migration-metrics-types.ts";

const DOCTOR_NAME = /\b(?:full|fullAndToolchain)\(\s*"([a-z0-9][a-z0-9-]*)"/g;
const CLI_NAME = /\.command\(\s*"([^"\s]+)/g;
const DOCTOR_HINT = /\b(?:full|fullAndToolchain)\(/;
const CLI_HINT = /\.command\(/;

type CodeUnit = "doctor_check" | "cli_command";

/** 抽出の対象になる code unit。対象外の path は null。`src/cli.ts` は `src/cli/**` と並べて見る。 */
export function codeUnitOf(path: string): CodeUnit | null {
  if (path.startsWith("src/doctor/") && path.endsWith(".ts")) return "doctor_check";
  if ((path.startsWith("src/cli/") || path === "src/cli.ts") && path.endsWith(".ts")) {
    return "cli_command";
  }
  return null;
}

/** design topic (L6 topic 文書、L7 文書) か。 */
export function isDesignTopic(path: string): boolean {
  if (!path.endsWith(".md")) return false;
  if (/^(?:dev\/)?docs\/design\/.*\/L6-function-design\/[^/]+\.md$/.test(path)) return true;
  return /^(?:dev\/)?docs\/test-design\/.*\/L7-[^/]+\.md$/.test(path);
}

/** 文字列規則 (正規表現) による登録名の抽出。AST は使わない。 */
export function extractNames(unit: CodeUnit, text: string): string[] {
  const names: string[] = [];
  for (const m of text.matchAll(unit === "doctor_check" ? DOCTOR_NAME : CLI_NAME)) {
    if (m[1]) names.push(m[1]);
  }
  return names;
}

function hasHint(unit: CodeUnit, text: string): boolean {
  return (unit === "doctor_check" ? DOCTOR_HINT : CLI_HINT).test(text);
}

function counts(names: readonly string[]): Map<string, number> {
  const map = new Map<string, number>();
  for (const name of names) map.set(name, (map.get(name) ?? 0) + 1);
  return map;
}

interface Change {
  unit: Unit;
  name: string;
  path: string;
}

function diffNames(
  unit: CodeUnit,
  path: string,
  texts: { before: string; after: string },
): [Change[], Change[]] {
  const { before, after } = texts;
  const b = counts(extractNames(unit, before));
  const a = counts(extractNames(unit, after));
  const added: Change[] = [];
  const removed: Change[] = [];
  for (const name of new Set([...b.keys(), ...a.keys()])) {
    const delta = (a.get(name) ?? 0) - (b.get(name) ?? 0);
    for (let i = 0; i < Math.abs(delta); i++) {
      (delta > 0 ? added : removed).push({ unit, name, path });
    }
  }
  return [added, removed];
}

interface PrChanges {
  added: Change[];
  removed: Change[];
  empty: string[];
}

function collectPr(pr: PrSnapshot): PrChanges {
  const out: PrChanges = { added: [], removed: [], empty: [] };
  for (const entry of pr.removal.entries) {
    if (isDesignTopic(entry.path) || (entry.oldPath && isDesignTopic(entry.oldPath))) {
      // R (移設) は追加にも撤去にも数えない。
      if (entry.status === "A")
        out.added.push({ unit: "design_topic", name: entry.path, path: entry.path });
      if (entry.status === "D")
        out.removed.push({ unit: "design_topic", name: entry.path, path: entry.path });
      continue;
    }
    const unit = codeUnitOf(entry.path);
    if (!unit) continue;
    const beforePath = entry.status === "R" ? (entry.oldPath ?? entry.path) : entry.path;
    const before = pr.removal.before[beforePath] ?? "";
    const after = pr.removal.after[entry.path] ?? "";
    const [added, removed] = diffNames(unit, entry.path, { before, after });
    out.added.push(...added);
    out.removed.push(...removed);
    const noNames =
      extractNames(unit, before).length === 0 && extractNames(unit, after).length === 0;
    if (noNames && (hasHint(unit, before) || hasHint(unit, after))) out.empty.push(entry.path);
  }
  return out;
}

function zero(): Record<Unit, number> {
  return { design_topic: 0, doctor_check: 0, cli_command: 0 };
}

/** 撤去数 (L6 §2.1)。同じ窓で別 path に同名が現れた check / command は moved として純減から外す。 */
export function computeRemoval(prs: readonly PrSnapshot[]): RemovalReport {
  const added: Change[] = [];
  const removed: Change[] = [];
  const empty = new Set<string>();
  for (const pr of prs) {
    const c = collectPr(pr);
    added.push(...c.added);
    removed.push(...c.removed);
    for (const p of c.empty) empty.add(p);
  }
  let moved = 0;
  for (const r of [...removed]) {
    if (r.unit === "design_topic") continue;
    const i = added.findIndex((a) => a.unit === r.unit && a.name === r.name && a.path !== r.path);
    if (i < 0) continue;
    added.splice(i, 1);
    removed.splice(removed.indexOf(r), 1);
    moved++;
  }
  const addedCount = zero();
  const removedCount = zero();
  for (const c of added) addedCount[c.unit]++;
  for (const c of removed) removedCount[c.unit]++;
  const sum = (rec: Record<Unit, number>): number => UNITS.reduce((acc, u) => acc + rec[u], 0);
  return {
    added: addedCount,
    removed: removedCount,
    moved,
    meets_freeze_condition: sum(removedCount) >= sum(addedCount),
    extract_empty: [...empty].sort(),
  };
}
