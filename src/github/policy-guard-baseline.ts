/**
 * Harness Policy Guard 段 A: baseline の引き上げ検出 (HP-002、issue #2556)。
 * 契約: dev/docs/design/harness/L6-function-design/harness-policy-guard.md §5 の 2。
 * oracle: CANDIDATE-U-HPG-005 / 006 / 007。
 * 純粋関数。数値の上限、許容 entry (配列要素・新しい key) が増える変更を fail-close にし、減らす変更は通す。
 * 比較は merge-base の内容と head の内容の集合差で行い、行数や件数の増減だけでは判定しない
 * (1 件消して別の 1 件を足す変更も引き上げとして検出する)。
 */

export type BaselineRaiseResult =
  | { ok: true; raises: string[] }
  | { ok: false; reason: "baseline_base_unparsable" | "baseline_head_unparsable" };

/** 検査の対象外にするキー。版数と注釈は許容量ではない。 */
function isMetaKey(key: string): boolean {
  return key.startsWith("_") || key === "schemaVersion";
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const body = Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`);
    return `{${body.join(",")}}`;
  }
  return JSON.stringify(value);
}

/** 許容量を持たない値 (0・null・空) だけで出来ているか。新規 key がこれなら引き上げではない。 */
function isEmptyAllowance(value: unknown): boolean {
  if (value === null || value === 0 || value === false || value === "") return true;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "object")
    return Object.values(value as Record<string, unknown>).every(isEmptyAllowance);
  return false;
}

function kindOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function collectRaises(base: unknown, head: unknown, where: { at: string; out: string[] }): void {
  const { at, out } = where;
  if (typeof head === "number") {
    if (typeof base === "number") {
      if (head > base) out.push(`${at}: ${base} -> ${head}`);
    } else if (base === null || base === undefined) {
      out.push(`${at}: 上限なし/未設定 -> ${head}`);
    } else out.push(`${at}: 型が変わった (${kindOf(base)} -> number)`);
    return;
  }
  if (typeof head === "boolean" || typeof head === "string") {
    // 真偽・文字列の許容は、値が変わって空/false でなくなった時点で許容の有効化とみなす。
    if (head !== base && !isEmptyAllowance(head))
      out.push(`${at}: ${canonical(base)} -> ${canonical(head)}`);
    return;
  }
  if (Array.isArray(head)) {
    if (!Array.isArray(base)) {
      if (!isEmptyAllowance(head)) out.push(`${at}: 型が変わった (${kindOf(base)} -> array)`);
      return;
    }
    const known = new Set(base.map(canonical));
    for (const element of head) {
      if (!known.has(canonical(element)))
        out.push(`${at}: 許容 entry が増えた ${canonical(element)}`);
    }
    return;
  }
  if (head !== null && typeof head === "object") {
    const baseRecord =
      base !== null && typeof base === "object" && !Array.isArray(base)
        ? (base as Record<string, unknown>)
        : null;
    if (!baseRecord && !isEmptyAllowance(head)) {
      out.push(`${at}: 型が変わった (${kindOf(base)} -> object)`);
      return;
    }
    for (const [key, value] of Object.entries(head as Record<string, unknown>)) {
      if (isMetaKey(key)) continue;
      const next = `${at}/${key}`;
      if (baseRecord && Object.hasOwn(baseRecord, key))
        collectRaises(baseRecord[key], value, { at: next, out });
      else if (!isEmptyAllowance(value)) out.push(`${next}: 許容 entry が増えた`);
    }
  }
}

function parse(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

/**
 * `baseText` は merge-base の内容 (無ければ null)、`headText` は head の内容 (削除なら null)。
 * 読めない・JSON でない内容は通さない (fail-close)。
 */
export function detectBaselineRaise(
  baseText: string | null,
  headText: string | null,
): BaselineRaiseResult {
  if (headText === null) return { ok: true, raises: [] };
  const head = parse(headText);
  if (!head.ok) return { ok: false, reason: "baseline_head_unparsable" };
  let base: unknown = null;
  if (baseText !== null) {
    const parsedBase = parse(baseText);
    if (!parsedBase.ok) return { ok: false, reason: "baseline_base_unparsable" };
    base = parsedBase.value;
  }
  const raises: string[] = [];
  if (base === null) {
    // 新しい baseline file は、空でなければ許容を新設する変更である。
    if (!isEmptyAllowance(head.value)) raises.push("(new file): 許容を新設した");
  } else collectRaises(base, head.value, { at: "", out: raises });
  return { ok: true, raises };
}
