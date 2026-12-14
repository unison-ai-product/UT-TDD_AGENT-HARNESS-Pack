/*
 * (f) 新 path の設計保護 (Issue #2339、L6 placement-guard §5)。
 * 設計保護 gate の判定本体と定数は変えず、移動表から移動後の paths を導く部分だけを持つ。
 */

export interface PostMoveMove {
  from: string;
  to: string;
  kind: "file" | "dir";
}

export interface PostMoveProtectionPaths {
  implementation: readonly string[];
  protected: readonly string[];
}

export type DerivedPostMovePaths =
  | ({ ok: true } & PostMoveProtectionPaths)
  | { ok: false; code: "prefix_split"; prefix: string };

export interface PostMoveReadinessFailure {
  code: "structure_table_mismatch" | "prefix_empty" | "old_prefix_populated";
  prefix: string;
}

export interface PostMoveProtectionReadiness {
  ok: boolean;
  failures: PostMoveReadinessFailure[];
}

const under = (path: string, dir: string) => path.startsWith(`${dir}/`);

type Mapped = { ok: true; prefixes: string[] } | { ok: false; prefix: string };

function mapPrefix(prefix: string, moves: readonly PostMoveMove[]): Mapped {
  const dir = prefix.replace(/\/$/, "");
  // P 自体、または P の祖先が動く: 最も長い from を使って写す。
  const carrier = moves
    .filter((m) => m.from === dir || under(dir, m.from))
    .sort((a, b) => b.from.length - a.from.length || a.from.localeCompare(b.from))[0];
  if (carrier) {
    const tail = dir === carrier.from ? "" : dir.slice(carrier.from.length);
    return { ok: true, prefixes: [`${carrier.to}${tail}/`] };
  }
  const inside = moves.filter((m) => under(m.from, dir));
  if (inside.length === 0) return { ok: true, prefixes: [prefix] };
  let keepSelf = false;
  const targets: string[] = [];
  for (const m of inside) {
    if (under(m.to, dir)) keepSelf = true;
    else if (m.kind === "dir") targets.push(`${m.to}/`);
    else return { ok: false, prefix };
  }
  return { ok: true, prefixes: keepSelf ? [prefix, ...targets] : targets };
}

function mapList(
  list: readonly string[],
  moves: readonly PostMoveMove[],
): { ok: true; prefixes: string[] } | { ok: false; prefix: string } {
  const out = new Set<string>();
  for (const prefix of list) {
    const r = mapPrefix(prefix, moves);
    if (!r.ok) return r;
    for (const p of r.prefixes) out.add(p);
  }
  return { ok: true, prefixes: [...out].sort() };
}

export function derivePostMovePaths(input: {
  current: PostMoveProtectionPaths;
  moveTable: { moves: readonly PostMoveMove[] };
}): DerivedPostMovePaths {
  const moves = [...input.moveTable.moves].sort((a, b) => a.from.localeCompare(b.from));
  const implementation = mapList(input.current.implementation, moves);
  if (!implementation.ok) return { ok: false, code: "prefix_split", prefix: implementation.prefix };
  const protectedPaths = mapList(input.current.protected, moves);
  if (!protectedPaths.ok) return { ok: false, code: "prefix_split", prefix: protectedPaths.prefix };
  return { ok: true, implementation: implementation.prefixes, protected: protectedPaths.prefixes };
}

function readTable(doc: string, marker: string): string[] | null {
  const lines = doc.split("\n");
  const start = lines.findIndex((l) => l.trimStart().startsWith("|") && l.includes(marker));
  if (start < 0) return null;
  const rows: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (!line.trimStart().startsWith("|")) break;
    const cell = line.split("|")[1] ?? "";
    if (/^\s*:?-+:?\s*$/.test(cell)) continue;
    const m = /`([^`]+)`/.exec(cell);
    if (m?.[1]) rows.push(m[1]);
  }
  return rows.length > 0 ? rows : null;
}

export function checkPostMoveProtectionReady(input: {
  derived: PostMoveProtectionPaths;
  structureDoc: string;
  trackedFiles: readonly string[];
  oldPrefixes: readonly string[];
}): PostMoveProtectionReadiness {
  const failures: PostMoveReadinessFailure[] = [];
  const tables = [
    ["判定 path", "implementation", input.derived.implementation],
    ["保護 path", "protected", input.derived.protected],
  ] as const;
  for (const [marker, label, expected] of tables) {
    const rows = readTable(input.structureDoc, marker);
    if (rows === null) {
      failures.push({ code: "structure_table_mismatch", prefix: label });
      continue;
    }
    const have = new Set(rows);
    const want = new Set(expected);
    for (const p of [...want].sort()) {
      if (!have.has(p)) failures.push({ code: "structure_table_mismatch", prefix: p });
    }
    for (const p of [...have].sort()) {
      if (!want.has(p)) failures.push({ code: "structure_table_mismatch", prefix: p });
    }
  }
  const derived = [
    ...new Set([...input.derived.implementation, ...input.derived.protected]),
  ].sort();
  for (const prefix of derived) {
    if (!input.trackedFiles.some((f) => f.startsWith(prefix))) {
      failures.push({ code: "prefix_empty", prefix });
    }
  }
  for (const old of input.oldPrefixes) {
    const prefix = old.endsWith("/") ? old : `${old}/`;
    if (input.trackedFiles.some((f) => f.startsWith(prefix))) {
      failures.push({ code: "old_prefix_populated", prefix });
    }
  }
  return { ok: failures.length === 0, failures };
}
