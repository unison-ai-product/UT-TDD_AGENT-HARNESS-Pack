import { checkOldPrefixReadiness } from "../schema/old-prefix-readiness.ts";
import { dualRootDirs } from "../shared/dual-root-docs.ts";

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
  | ({
      ok: true;
      sourcePaths: PostMoveProtectionPaths;
      protectedFileTargets: readonly string[];
      protectedDirectoryTargets: readonly string[];
    } & PostMoveProtectionPaths)
  | { ok: false; code: "prefix_split"; prefix: string };

export interface PostMoveReadinessFailure {
  code:
    | "structure_table_mismatch"
    | "prefix_empty"
    | "old_prefix_populated"
    | "old_prefix_transitional_mismatch"
    | "protected_file_membership_mismatch";
  prefix: string;
}

export interface PostMoveProtectionReadiness {
  ok: boolean;
  failures: PostMoveReadinessFailure[];
}

const under = (path: string, dir: string) => path.startsWith(`${dir}/`);

type Mapped = { ok: true; prefixes: string[]; targets?: string[] } | { ok: false; prefix: string };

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
  const testRoot = "docs/test-design/";
  const hasTestRoot = input.current.protected.includes(testRoot);
  const testRootPath = testRoot.replace(/\/$/, "");
  const candidates = dualRootDirs(testRootPath);
  const testMoves = hasTestRoot
    ? moves.filter((move) => {
        const fromInRoot = move.from === testRootPath || move.from.startsWith(testRoot);
        const toInRoot = move.to === testRootPath || move.to.startsWith(testRoot);
        return fromInRoot && !toInRoot;
      })
    : [];
  const protectedFileTargets = testMoves
    .filter((move) => move.kind === "file")
    .map((move) => move.to)
    .sort();
  const protectedDirectoryTargets = testMoves
    .filter((move) => move.kind === "dir")
    .map((move) => `${move.to.replace(/\/$/, "")}/`)
    .sort();
  const newTestRoot = `${candidates[1]}/`;
  const isInCandidate = (target: string, candidate: string): boolean =>
    target === `${candidate}/` || target.startsWith(`${candidate}/`);
  if (protectedFileTargets.some((target) => !isInCandidate(target, candidates[1])))
    return { ok: false, code: "prefix_split", prefix: testRoot };
  const testMoveSet = new Set(testMoves);
  // P の中の改名 (from・to とも root 内) が 1 件でもあれば、root 外への move と併存しても P を残す (L6 §5、051)。
  const keepTestRoot = moves.some(
    (move) => under(move.from, testRootPath) && under(move.to, testRootPath),
  );
  const protectedPaths = mapList(
    testMoves.length > 0 && !keepTestRoot
      ? input.current.protected.filter((prefix) => prefix !== testRoot)
      : input.current.protected,
    testMoves.length > 0 ? moves.filter((move) => !testMoveSet.has(move)) : moves,
  );
  if (!protectedPaths.ok) return { ok: false, code: "prefix_split", prefix: protectedPaths.prefix };
  let protectedPrefixes = protectedPaths.prefixes;
  if (protectedFileTargets.length > 0) {
    protectedPrefixes = [...new Set(protectedPrefixes.concat(newTestRoot))].sort();
  }
  protectedPrefixes = [...new Set([...protectedPrefixes, ...protectedDirectoryTargets])].sort();
  return {
    ok: true,
    sourcePaths: {
      implementation: [...input.current.implementation],
      protected: [...input.current.protected],
    },
    implementation: implementation.prefixes,
    protected: protectedPrefixes,
    protectedFileTargets,
    protectedDirectoryTargets,
  };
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
  derived: PostMoveProtectionPaths & { protectedFileTargets?: readonly string[] };
  structureDoc: string;
  trackedFiles: readonly string[];
  oldPrefixes: readonly string[];
  transitionalRows?: readonly { path: string; id?: string }[];
  dualRootPaths?: PostMoveProtectionPaths;
  protectedMovedFiles?: readonly string[];
}): PostMoveProtectionReadiness {
  const failures: PostMoveReadinessFailure[] = [];
  const tables = [
    [
      "判定 path",
      "implementation",
      (input.derived as { sourcePaths?: PostMoveProtectionPaths }).sourcePaths?.implementation ??
        input.derived.implementation,
    ],
    [
      "保護 path",
      "protected",
      (input.derived as { sourcePaths?: PostMoveProtectionPaths }).sourcePaths?.protected ??
        input.derived.protected,
    ],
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
  if (input.dualRootPaths) {
    const logicalRoots =
      (input.derived as { sourcePaths?: PostMoveProtectionPaths }).sourcePaths?.protected ?? [];
    const expected = logicalRoots.flatMap((logical) =>
      dualRootDirs(logical.replace(/\/$/, "")).map((root) => `${root}/`),
    );
    const actual = [...input.dualRootPaths.protected];
    if ([...new Set(expected)].sort().join("\0") !== [...new Set(actual)].sort().join("\0")) {
      for (const prefix of new Set([...expected, ...actual])) {
        if (expected.includes(prefix) !== actual.includes(prefix))
          failures.push({ code: "structure_table_mismatch", prefix });
      }
    }
  }
  const sourceProtected =
    (input.derived as { sourcePaths?: PostMoveProtectionPaths }).sourcePaths?.protected ?? [];
  const testDesign = sourceProtected.find(
    (prefix) => prefix.replace(/\/$/, "") === "docs/test-design",
  );
  if (testDesign) {
    const candidates = dualRootDirs(testDesign.replace(/\/$/, "")).map((root) => `${root}/`);
    const protectedPrefixes = input.derived.protected;
    const fileTargets = input.derived.protectedFileTargets ?? [];
    const directoryTargets =
      (input.derived as { protectedDirectoryTargets?: readonly string[] })
        .protectedDirectoryTargets ?? [];
    if (
      (fileTargets.length > 0 && !protectedPrefixes.includes(candidates[1] as string)) ||
      fileTargets.some((target) => !candidates.some((candidate) => target.startsWith(candidate))) ||
      directoryTargets.some(
        (target) =>
          !protectedPrefixes.includes(target) ||
          !candidates.some((candidate) => target === candidate || target.startsWith(candidate)),
      )
    )
      failures.push({ code: "structure_table_mismatch", prefix: testDesign });
  }
  const derived = [
    ...new Set([...input.derived.implementation, ...input.derived.protected]),
  ].sort();
  for (const prefix of derived) {
    if (!input.trackedFiles.some((f) => f.startsWith(prefix))) {
      failures.push({ code: "prefix_empty", prefix });
    }
  }
  failures.push(
    ...checkOldPrefixReadiness({
      trackedFiles: input.trackedFiles,
      oldPrefixes: input.oldPrefixes,
      transitionalRows: input.transitionalRows ?? [],
    }),
  );
  const targets = input.derived.protectedFileTargets;
  if (targets?.length) {
    const prefix = "dev/docs/test-design/";
    const actual = input.trackedFiles.filter((file) => file.startsWith(prefix)).sort();
    const expected = [...(input.protectedMovedFiles ?? targets)].sort();
    if (actual.join("\0") !== expected.join("\0"))
      failures.push({ code: "protected_file_membership_mismatch", prefix });
  }
  if (!targets?.length) {
    const directoryTargets =
      (input.derived as { protectedDirectoryTargets?: readonly string[] })
        .protectedDirectoryTargets ?? [];
    for (const prefix of directoryTargets) {
      const actual = input.trackedFiles.filter((file) => file.startsWith(prefix)).sort();
      const expected = [...(input.protectedMovedFiles ?? [])]
        .filter((file) => file.startsWith(prefix))
        .sort();
      if (actual.join("\0") !== expected.join("\0"))
        failures.push({ code: "protected_file_membership_mismatch", prefix });
    }
  }
  return { ok: failures.length === 0, failures };
}
