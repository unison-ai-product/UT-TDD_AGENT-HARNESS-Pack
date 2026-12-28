/**
 * 機械記録の置き場 lint の I/O adapter (issue #2476)。
 * 契約: dev/docs/design/harness/L6-function-design/machine-record-placement.md §4。
 * 読めない対象は空の成功にせず、読めなかった path として返す。
 */
import { type Dirent, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { dualRootDirs } from "../shared/dual-root-docs.ts";
import {
  checkRecordPlacement,
  comparePlacementFinding,
  type PlacementFile,
  type PlacementFinding,
} from "./record-placement.ts";

export type ReadText = (absolutePath: string) => string;
const readUtf8: ReadText = (absolutePath) => readFileSync(absolutePath, "utf8");

// docs 側は旧配置と #2237 の新配置 (dev/docs/...) の両 root を読む (無い root は ENOENT で空)。
const SCAN_ROOTS = [
  ".ut-tdd/review/requests",
  ".ut-tdd/review/receipts",
  ...dualRootDirs("docs/design"),
  ...dualRootDirs("docs/test-design"),
];

function listFiles(repoRoot: string, relative: string, unreadable: string[]): string[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(join(repoRoot, relative), { withFileTypes: true });
  } catch (error) {
    // 置き場がまだ無いことは正常。それ以外 (権限など) は読めなかったものとして返す。
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") unreadable.push(relative);
    return [];
  }
  return entries.flatMap((entry) => {
    const child = `${relative}/${entry.name}`;
    return entry.isDirectory() ? listFiles(repoRoot, child, unreadable) : [child];
  });
}

export function loadPlacementFiles(
  repoRoot: string,
  readText: ReadText = readUtf8,
): {
  files: PlacementFile[];
  unreadable: string[];
} {
  const unreadable: string[] = [];
  const files: PlacementFile[] = [];
  for (const root of SCAN_ROOTS) {
    for (const path of listFiles(repoRoot, root, unreadable)) {
      try {
        files.push({ path, text: readText(join(repoRoot, path)) });
      } catch {
        unreadable.push(path);
      }
    }
  }
  return { files, unreadable: unreadable.sort() };
}

/** 読み込み + 検査。読めなかった対象は placement-unreadable の finding にする (fail-closed)。 */
export function checkPlacementAt(
  repoRoot: string,
  readText: ReadText = readUtf8,
): PlacementFinding[] {
  const { files, unreadable } = loadPlacementFiles(repoRoot, readText);
  const failed = unreadable.map(
    (path): PlacementFinding => ({ path, rule: "placement-unreadable", line: 1 }),
  );
  return [...checkRecordPlacement(files), ...failed].sort(comparePlacementFinding);
}
