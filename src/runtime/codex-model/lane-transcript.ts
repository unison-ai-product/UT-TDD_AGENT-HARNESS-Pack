/**
 * Codex の transcript から、GUI の root thread かどうかと直近の effort を読む (Issue #2939)。
 * 契約: dev/docs/design/harness/L6-function-design/codex-gui-lane-model-currency.md §4
 *
 * hook の入口が対象外の thread を先に外すために使うので、node の標準の module だけに依存する。
 */
import { closeSync, fstatSync, openSync, readSync } from "node:fs";

/** session_meta は base instructions を含むので 1 行が長い。 */
const TRANSCRIPT_HEAD_BYTES = 1024 * 1024;
const TRANSCRIPT_TAIL_BYTES = 4 * 1024 * 1024;

function readSlice(path: string, bytes: number, from: "head" | "tail"): string {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const length = Math.min(size, bytes);
    const buffer = Buffer.alloc(length);
    const read = readSync(fd, buffer, 0, length, from === "head" ? 0 : size - length);
    return buffer.subarray(0, read).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

function parseLine(
  line: string,
): { type?: unknown; payload?: Record<string, unknown> } | undefined {
  try {
    return JSON.parse(line) as { type?: unknown; payload?: Record<string, unknown> };
  } catch {
    return undefined;
  }
}

/** transcript の `session_meta` が GUI の root thread か。subagent と CLI の実行は対象外。 */
export function isCodexGuiRootTranscript(path: string | undefined): boolean {
  if (!path) return false;
  try {
    const first = parseLine(readSlice(path, TRANSCRIPT_HEAD_BYTES, "head").split("\n", 1)[0] ?? "");
    const meta = first?.type === "session_meta" ? first.payload : undefined;
    if (meta?.originator !== "codex_vscode" || meta.thread_source === "subagent") return false;
    return !(typeof meta.source === "object" && meta.source !== null && "subagent" in meta.source);
  } catch {
    return false;
  }
}

/** 末尾 4 MB の最後の `turn_context` の effort。無ければ undefined。 */
export function lastTranscriptEffort(path: string): string | undefined {
  const lines = readSlice(path, TRANSCRIPT_TAIL_BYTES, "tail").split("\n");
  for (const line of lines.reverse()) {
    if (!line.includes('"turn_context"')) continue;
    const entry = parseLine(line);
    if (entry?.type !== "turn_context") continue;
    return typeof entry.payload?.effort === "string" ? entry.payload.effort : undefined;
  }
  return undefined;
}
