/**
 * Harness Policy Guard: 再編の移動での baseline の同一性 (HP-002、#2868)。
 * 契約: dev/docs/design/harness/L6-function-design/harness-policy-guard.md §5「再編の移動」・§8。
 * oracle: CANDIDATE-U-HPG-042〜047 / 051 / 052。
 *
 * 移動の証拠は merge-base に固定した移動表だけで、PR の head からは path の有無だけを読む。
 * pin と分類を削除する PR で、この file も削除する。
 */

import { mapMovedPath } from "../restructure/reference-rewrite.ts";
import { prepareTrustedRestructureBase } from "./design-protection-restructure-expected-tree.ts";
import { readTree } from "./design-protection-restructure-inputs.ts";
import type { RestructureMovePin } from "./design-protection-restructure-move.ts";
import type { GitCommandPort } from "./git-diff.ts";

const NO_MOVES: ReadonlyMap<string, string> = new Map();

/** この PR で実際に 1 対 1 で動いた file (旧 path → 新 path)。証明できないときは空 (fail-close)。 */
export function readProvenMoves(
  git: GitCommandPort,
  commits: { mergeBase: string; head: string },
  pin: RestructureMovePin | null,
): ReadonlyMap<string, string> {
  if (pin === null) return NO_MOVES;
  try {
    const trusted = prepareTrustedRestructureBase(
      { git, trustedBase: commits.mergeBase, pin },
      { evaluated: true, reasons: [] },
      () => undefined,
    );
    if (trusted === null) return NO_MOVES;
    const base = trusted.tb;
    const head = readTree(git, commits.head);
    return new Map(
      [...base.keys()].flatMap((from): [string, string][] => {
        const to = mapMovedPath(from, trusted.moves);
        if (to === undefined || head.has(from) || base.has(to) || !head.has(to)) return [];
        return [[from, to]];
      }),
    );
  } catch {
    return NO_MOVES;
  }
}

/** key と文字列値を 1 回ずつ `rename` に通した写し。数値・真偽値・entry の個数は変えない。 */
function mapNames(value: unknown, rename: (name: string) => string): unknown {
  if (typeof value === "string") return rename(value);
  if (Array.isArray(value)) return value.map((element) => mapNames(element, rename));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, element]) => [rename(key), mapNames(element, rename)]),
  );
}

/** merge-base 側の baseline の path を移動先の名前へ写す。移動先の名前が既に有れば 1 件も写さない。 */
export function projectBaselineMoves(baseText: string, moves: ReadonlyMap<string, string>): string {
  if (moves.size === 0) return baseText;
  let base: unknown;
  try {
    base = JSON.parse(baseText);
  } catch {
    return baseText;
  }
  const names = new Set<string>();
  mapNames(base, (name) => {
    names.add(name);
    return name;
  });
  const collides = [...names].some((name) => {
    const to = moves.get(name);
    return to !== undefined && names.has(to);
  });
  return collides ? baseText : JSON.stringify(mapNames(base, (name) => moves.get(name) ?? name));
}
