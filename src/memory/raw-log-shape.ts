/**
 * AC-028 (b): memory body に raw log の形が混入していないかを形で判定する。
 *
 * PR 番号・Issue 番号・commit hash は判定対象にしない (参照は memory に残してよい)。
 * EPISODIC_MARKERS (curation の adopt 審査用) は流用しない。
 */
const RAW_LOG_SHAPE_RULES: ReadonlyArray<readonly [string, RegExp]> = [
  // stack trace 行: 行頭の空白 + "at " + 関数名や file の位置 (path:line[:col])
  ["stack-trace", /^[ \t]+at[ \t]+(?:\S.*[ \t]\()?[^\s()]+:\d+(?::\d+)?\)?[ \t]*$/m],
  // 行頭の字下げがない frame (先頭行の単独 frame) は path:line:col の完全形のみ拒否する。
  [
    "stack-trace",
    /^at [^\s()]+ \([^\s()]+:\d+:\d+\)[ \t]*$|^at [^\s()]*[./][^\s()]*:\d+:\d+[ \t]*$/m,
  ],
  ["python-traceback", /^Traceback \(most recent call last\):/m],
  ["ansi-escape", new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;?]*[A-Za-z]`)],
  ["iso-timestamp", /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}/m],
  ["hms-timestamp", /^\d{2}:\d{2}:\d{2}(?![\d:])/m],
];

/** raw log の形に一致した規則名を返す (一致しなければ null)。 */
export function matchRawLogShape(text: string): string | null {
  for (const [rule, pattern] of RAW_LOG_SHAPE_RULES) {
    if (pattern.test(text)) return rule;
  }
  return null;
}
