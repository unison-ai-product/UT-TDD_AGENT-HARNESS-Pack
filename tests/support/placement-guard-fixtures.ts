import { importRepoModule } from "./repo-layout.ts";
/*
 * Fixtures for the AC-083 (a)(b)(d)(f) placement tests (Issue #2339).
 * The registry is a fake of the single `PlacementRegistryPort.classify` port (L6 placement-guard §1);
 * the real registry (`src/schema/file-placement.ts`) is a separate Issue and is not read here.
 */
export type PlacementStatus = "placed" | "unplaced" | "outside-governed";
export interface PlacementClassification {
  status: PlacementStatus;
  suggestedPaths: readonly string[];
}
export interface PlacementRegistryPort {
  classify(path: string): PlacementClassification;
}
export interface Move {
  from: string;
  to: string;
  kind: "file" | "dir";
}
export interface MoveTable {
  schema_version: 1;
  base_commit: string;
  moves: Move[];
}
export interface ProtectionPaths {
  implementation: readonly string[];
  protected: readonly string[];
}

/** One constant: path -> classification. Anything not listed is `placed`. */
export const UNPLACED: Readonly<Record<string, readonly string[]>> = {
  "docs/scratch-notes/x.md": ["docs/design/harness/x.md"],
  "docs/scratch-notes/y.md": [],
  "docs/two/x.md": ["a/x.md", "b/x.md"],
  "misc/loose.txt": [],
  "misc/other.txt": ["dev/other.txt"],
};
const OUTSIDE_PREFIXES = [".ut-tdd/", "scratchpad/", "node_modules/"];

export function fakeRegistry(
  options: { calls?: string[]; throwOn?: (p: string) => boolean } = {},
): PlacementRegistryPort {
  return {
    classify(path: string): PlacementClassification {
      options.calls?.push(path);
      if (options.throwOn?.(path)) throw new Error("registry broken");
      if (OUTSIDE_PREFIXES.some((prefix) => path.startsWith(prefix)))
        return { status: "outside-governed", suggestedPaths: [] };
      const suggested = UNPLACED[path];
      if (suggested) return { status: "unplaced", suggestedPaths: [...suggested] };
      return { status: "placed", suggestedPaths: [] };
    },
  };
}

export async function loadPlacement<T>(name: string): Promise<T> {
  return (await importRepoModule(`src/placement/${name}.ts`)) as T;
}

export function moveTable(moves: Move[]): MoveTable {
  return { schema_version: 1, base_commit: "a".repeat(40), moves };
}
