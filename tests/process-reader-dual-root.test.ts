import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadRelationGraphSourceSet } from "../src/graph/loader.ts";
import { removeTestTree } from "./support/temp-tree.ts";

const body = "# Process reader fixture\n";

function writeProcess(root: string, rel: string, content = body): void {
  const path = join(root, rel, "modes", "refactor.md");
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content, "utf8");
}

describe("process document dual-root readers", () => {
  it("keeps one graph document for identical old and moved copies", () => {
    const root = mkdtempSync(join(tmpdir(), "process-reader-dual-root-"));
    try {
      writeProcess(root, "docs/process");
      writeProcess(root, "dev/docs/process");
      const docs = loadRelationGraphSourceSet(root).designDocs ?? [];
      expect(docs.filter((doc) => doc.path.includes("process/modes/refactor.md"))).toHaveLength(1);
    } finally {
      removeTestTree(root);
    }
  });

  it("rejects conflicting copies and zero process docs only for the harness", () => {
    const conflict = mkdtempSync(join(tmpdir(), "process-reader-conflict-"));
    const harness = mkdtempSync(join(tmpdir(), "process-reader-empty-harness-"));
    const consumer = mkdtempSync(join(tmpdir(), "process-reader-empty-consumer-"));
    try {
      writeProcess(conflict, "docs/process");
      writeProcess(conflict, "dev/docs/process", "different\n");
      expect(() => loadRelationGraphSourceSet(conflict)).toThrow(/dual_root_doc_conflict/);
      writeFileSync(
        join(harness, "package.json"),
        JSON.stringify({ utTdd: { artifactProfile: "source" } }),
        "utf8",
      );
      expect(() => loadRelationGraphSourceSet(harness)).toThrow(/no process documents/);
      const consumerDocs = loadRelationGraphSourceSet(consumer).designDocs ?? [];
      expect(consumerDocs.filter((doc) => doc.path.includes("docs/process/"))).toEqual([]);
    } finally {
      removeTestTree(conflict);
      removeTestTree(harness);
      removeTestTree(consumer);
    }
  });
});
