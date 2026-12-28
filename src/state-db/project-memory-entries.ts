/**
 * memory 表 の projection (#2483)。memory の入力は canonical root だけから読む
 * (P-MEMCUT-006)。linked worktree の rebuild でも DB と他の入力は worktree 側にある。
 */
import { loadMemoryEntries } from "../memory/index.ts";
import { normalizePath } from "../shared/source-text.ts";

export interface MemoryEntryProjectionRow {
  id: string;
  row: Record<string, unknown>;
}

/** memory 表 の書き込みは projection-writer が行う。ここは行の組み立てだけを担う。 */
export function memoryEntryProjectionRows(memoryRepoRoot: string): MemoryEntryProjectionRow[] {
  return loadMemoryEntries(memoryRepoRoot).map((entry) => ({
    id: entry.memory_id,
    row: {
      memory_id: entry.memory_id,
      kind: entry.kind,
      title: entry.title,
      body: entry.body,
      tags: entry.tags.join(","),
      source_path: normalizePath(entry.source_path),
      updated_at: entry.updated_at,
      content_hash: entry.content_hash,
    },
  }));
}
