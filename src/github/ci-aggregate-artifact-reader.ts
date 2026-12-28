import { readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

export interface CiAggregateArtifact {
  name: string;
  bytes: Uint8Array;
}

const EVIDENCE_FILES = new Set([
  "node-generation-evidence.json",
  "lane-evidence.json",
  "shard-evidence.json",
]);

function artifactJsonFiles(directory: string): string[] {
  const found: string[] = [];
  for (const child of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, child.name);
    if (child.isDirectory()) found.push(...artifactJsonFiles(path));
    else if (
      child.isFile() &&
      (EVIDENCE_FILES.has(basename(path)) || /-success\.json$/.test(basename(path)))
    ) {
      found.push(path);
    }
  }
  return found;
}

export function readCiAggregateArtifacts(input: { root: string }): CiAggregateArtifact[] {
  const root = resolve(input.root);
  const artifacts: CiAggregateArtifact[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) throw new Error("malformed_evidence");
    const marker = entry.name.endsWith("-success");
    const prefix = entry.name
      .replace(/-([1-3])-of-3-run-/, "-$1/3-run-")
      .replace(/-(evidence|success)$/, "");
    const files = artifactJsonFiles(join(root, entry.name));
    if (files.length !== 1) throw new Error("malformed_evidence");
    const [file] = files;
    if (file === undefined) throw new Error("malformed_evidence");
    artifacts.push({
      name: `${prefix}.${marker ? "success" : "evidence"}.json`,
      bytes: readFileSync(file),
    });
  }
  return artifacts;
}
