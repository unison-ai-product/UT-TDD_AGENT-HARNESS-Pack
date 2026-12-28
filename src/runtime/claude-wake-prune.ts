import { existsSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";

const RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;

function activationRollbackMarkers(root: string): ReadonlySet<string> {
  const journalRoot = join(root, "activation-journal");
  if (!existsSync(journalRoot)) return new Set();
  const markers = new Set<string>();
  for (const name of readdirSync(journalRoot).filter((entry) => entry.endsWith(".json"))) {
    try {
      const journal = JSON.parse(readFileSync(join(journalRoot, name), "utf8")) as {
        state?: unknown;
        previousMarkerName?: unknown;
      };
      if (
        journal.state === "planned" &&
        typeof journal.previousMarkerName === "string" &&
        journal.previousMarkerName.endsWith(".generation")
      ) {
        markers.add(journal.previousMarkerName);
      }
    } catch {
      // Invalid journals fail closed during activation reconciliation.
    }
  }
  return markers;
}

/**
 * runtime bus の保持期限 GC。terminal marker は、対応する inbox JSON が残る間は消さない。
 * markerStem は marker file から対応 entry の file stem を返す注入口 (循環 import を避ける)。
 */
export function pruneRuntimeFiles(
  root: string,
  nowMs: number,
  markerStem: (markerPath: string) => string | null,
): void {
  if (!existsSync(root)) return;
  const rollbackMarkers = activationRollbackMarkers(root);
  for (const directory of [root, join(root, "inbox")]) {
    if (!existsSync(directory)) continue;
    for (const name of readdirSync(directory)) {
      if (name.endsWith(".terminal.json")) {
        const path = join(directory, name);
        try {
          const stat = statSync(path);
          const stem = markerStem(path);
          const evidencePath = stem ? join(root, "inbox", `${stem}.json`) : null;
          // A marker suppresses delivery while its inbox JSON is retained as
          // evidence. Only an old orphan marker is eligible for cleanup.
          if (
            stat.isFile() &&
            nowMs - stat.mtimeMs > RETENTION_MS &&
            (evidencePath === null || !existsSync(evidencePath))
          )
            unlinkSync(path);
        } catch {
          // 競合削除は次回GCへ委ねる。
        }
        continue;
      }
      if (!name.endsWith(".claim") && !name.endsWith(".generation") && !name.endsWith(".json"))
        continue;
      if (directory === root && rollbackMarkers.has(name)) continue;
      const path = join(directory, name);
      try {
        const stat = statSync(path);
        if (stat.isFile() && nowMs - stat.mtimeMs > RETENTION_MS) unlinkSync(path);
      } catch {
        // 競合削除は次回GCへ委ねる。
      }
    }
  }
}
