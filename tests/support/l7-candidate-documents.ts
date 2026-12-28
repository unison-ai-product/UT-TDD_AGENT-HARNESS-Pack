import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { layerFileDirs } from "../../src/shared/dual-root-docs.ts";

/** L7 の文書を移動前と移動後の両方の置き場から集める。index は両方を合わせてちょうど 1 つを要求する。 */
export function readCandidateDocuments(root: string): [string, ...string[]] {
  const indexName = "L7-unit-test-design.md";
  const documents = layerFileDirs("docs/test-design/harness", 7)
    .map((dir) => resolve(root, dir))
    .filter((dir) => existsSync(dir))
    .flatMap((dir) =>
      readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isFile() && /^L7-.*\.md$/.test(entry.name))
        .map((entry) => ({ name: entry.name, path: resolve(dir, entry.name) })),
    );
  const duplicated = documents.filter(
    ({ name }, position) => documents.findIndex((other) => other.name === name) !== position,
  );
  if (duplicated.length > 0) {
    throw new Error(
      `Documents in both placements: ${duplicated.map(({ name }) => name).join(", ")}`,
    );
  }
  const index = documents.find(({ name }) => name === indexName);
  if (!index) throw new Error(`Missing regular index document: ${indexName}`);
  const others = documents
    .filter((document) => document !== index)
    .sort((left, right) => (left.name < right.name ? -1 : 1));
  return [
    readFileSync(index.path, "utf8"),
    ...others.map((document) => readFileSync(document.path, "utf8")),
  ];
}
