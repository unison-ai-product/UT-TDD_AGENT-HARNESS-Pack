// layer-gate-transition L6 §4: 切替後 tree から既存 move table の逆引きで切替前 path を復元できるかを判定する純関数。
// 新しい manifest・保存 bridge は作らない。入力は T0 と切替後 tree の blob oid、凍結 move table の (from,to,kind) 行だけ。
// dir 行は T0 側の from/ 配下の blob を相対 path で to/ へ写し、blob ごとに判定する。

export interface RollbackMove {
  readonly from: string;
  readonly to: string;
  readonly kind: "file" | "dir";
}

export type RollbackReasonCode =
  | "t0_source_missing"
  | "destination_missing"
  | "bytes_changed"
  | "reverse_ambiguous_source"
  | "reverse_ambiguous_destination";

export interface RollbackReason {
  readonly code: RollbackReasonCode;
  readonly path: string;
}

export interface RollbackReadiness {
  readonly ready: boolean;
  readonly restored: readonly { readonly from: string; readonly to: string }[];
  readonly reasons: readonly RollbackReason[];
}

interface FilePair {
  readonly from: string;
  readonly to: string;
}

/** move 行を blob 単位の (from,to) 対へ展開する。dir は T0 の from/ 配下の blob を相対 path で写す。 */
function expandMoves(moves: readonly RollbackMove[], t0: ReadonlyMap<string, string>): FilePair[] {
  const pairs: FilePair[] = [];
  for (const move of moves) {
    if (move.kind === "file") {
      pairs.push({ from: move.from, to: move.to });
      continue;
    }
    const prefix = `${move.from}/`;
    const children = [...t0.keys()].filter((path) => path.startsWith(prefix));
    if (children.length === 0) {
      pairs.push({ from: move.from, to: move.to });
      continue;
    }
    for (const path of children) {
      pairs.push({ from: path, to: `${move.to}/${path.slice(prefix.length)}` });
    }
  }
  return pairs;
}

/** t0 と post は path -> blob oid。移動対象の T0 bytes と移動先 bytes が一致するときだけ復元可能とする。 */
export function evaluateRollbackReadiness(input: {
  readonly moves: readonly RollbackMove[];
  readonly t0: ReadonlyMap<string, string>;
  readonly post: ReadonlyMap<string, string>;
}): RollbackReadiness {
  const reasons: RollbackReason[] = [];
  const restored: { from: string; to: string }[] = [];
  const pairs = expandMoves(input.moves, input.t0);
  const bySource = new Map<string, number>();
  const byTarget = new Map<string, number>();
  for (const pair of pairs) {
    bySource.set(pair.from, (bySource.get(pair.from) ?? 0) + 1);
    byTarget.set(pair.to, (byTarget.get(pair.to) ?? 0) + 1);
  }
  for (const pair of pairs) {
    const sourceOid = input.t0.get(pair.from);
    const targetOid = input.post.get(pair.to);
    if (sourceOid === undefined) {
      reasons.push({ code: "t0_source_missing", path: pair.from });
    } else if (targetOid === undefined) {
      reasons.push({ code: "destination_missing", path: pair.to });
    } else if (targetOid !== sourceOid) {
      reasons.push({ code: "bytes_changed", path: pair.to });
    } else if ((bySource.get(pair.from) ?? 0) !== 1) {
      reasons.push({ code: "reverse_ambiguous_source", path: pair.from });
    } else if ((byTarget.get(pair.to) ?? 0) !== 1) {
      reasons.push({ code: "reverse_ambiguous_destination", path: pair.to });
    } else {
      restored.push({ from: pair.from, to: pair.to });
    }
  }
  const ready = reasons.length === 0;
  return { ready, restored: ready ? restored : [], reasons };
}
