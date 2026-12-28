import { createHash } from "node:crypto";
import { expect } from "vitest";
import type { TreeEntry } from "../../src/restructure/git-tree.ts";
import type { Candidate } from "../../src/restructure/reference-candidates.ts";
import { candidatesForLine } from "../../src/restructure/reference-candidates.ts";
import { classifyContractOccurrence } from "../../src/restructure/reference-contract-classification.ts";
import type { MoveEntry } from "../../src/restructure/reference-scan.ts";
import type { RedContext } from "./red-pair.ts";

export type TreeSnapshot = {
  entries: TreeEntry[];
  blobs: ReadonlyMap<string, Buffer>;
};

export type ClassificationInput = {
  candidate: Candidate;
  context: {
    file: string;
    blob: string;
    sourceBytes: Buffer;
    lineOffset: number;
    line: string;
  };
  tree: TreeSnapshot;
  resolutionRows: readonly Record<string, unknown>[];
};

export type ClassificationResult = ReturnType<typeof classifyContractOccurrence>;

function gitBlobOid(bytes: Buffer): string {
  return createHash("sha1").update(`blob ${bytes.length}\0`, "ascii").update(bytes).digest("hex");
}

function treeSnapshot(files: ReadonlyMap<string, Buffer>): TreeSnapshot {
  const blobs = new Map<string, Buffer>();
  const entries = Array.from(files, ([path, bytes]) => {
    const oid = gitBlobOid(bytes);
    blobs.set(oid, bytes);
    return {
      mode: "100644",
      type: "blob" as const,
      oid,
      path,
      pathBytes: Buffer.from(path, "utf8"),
    };
  });
  return { entries, blobs };
}

export function makeInput({
  file,
  source,
  target,
  move,
  destination,
  moveKind,
  treeFiles = new Map<string, Buffer>(),
  targetOccurrence = 0,
}: {
  file: string;
  source: string;
  target: string;
  move: string;
  destination: string;
  moveKind: "file" | "dir";
  treeFiles?: ReadonlyMap<string, Buffer>;
  targetOccurrence?: number;
}): ClassificationInput {
  const sourceBytes = Buffer.from(source, "utf8");
  const lines = source.split("\n");
  let lineOffset = 0;
  let targetLine: string | undefined;
  let targetStart = -1;
  let occurrence = 0;
  for (const line of lines) {
    for (let index = line.indexOf(target); index >= 0; index = line.indexOf(target, index + 1)) {
      if (occurrence === targetOccurrence) {
        targetLine = line;
        targetStart = index;
        break;
      }
      occurrence += 1;
    }
    if (targetLine !== undefined) break;
    lineOffset += Buffer.byteLength(`${line}\n`, "utf8");
  }
  expect(targetLine).toBeDefined();
  expect(targetStart).toBeGreaterThanOrEqual(0);
  if (targetLine === undefined) throw new Error("classification fixture target line is missing");

  const moves: MoveEntry[] = [{ from: move, to: destination, kind: moveKind }];
  const allFiles = new Map(treeFiles);
  allFiles.set(file, sourceBytes);
  if (moveKind === "file") {
    allFiles.set(move, Buffer.from("tracked moved file\n", "utf8"));
  } else {
    allFiles.set(`${move}/fixture.test.ts`, Buffer.from("tracked moved descendant\n", "utf8"));
  }
  const files = new Set(allFiles.keys());
  const dirs = new Set<string>();
  for (const path of files) {
    const parts = path.split("/");
    for (let index = 1; index < parts.length; index += 1) dirs.add(parts.slice(0, index).join("/"));
  }
  const candidates = candidatesForLine(targetLine, file, { moves, files, dirs });
  const candidate = candidates.find((item) => item.start === targetStart && item.text === target);
  expect(candidate).toBeDefined();
  if (!candidate)
    throw new Error("reference candidate fixture did not produce the expected occurrence");

  const snapshot = treeSnapshot(allFiles);
  const sourceOid = gitBlobOid(sourceBytes);
  return {
    candidate,
    context: { file, blob: sourceOid, sourceBytes, lineOffset, line: targetLine },
    tree: snapshot,
    resolutionRows: [],
  };
}

function classify(input: ClassificationInput): ClassificationResult {
  return classifyContractOccurrence(input);
}

export function expectClassification(
  t: RedContext,
  input: ClassificationInput,
  expected: Partial<ClassificationResult>,
): void {
  t.expect(classify(input)).toMatchObject(expected);
}

export function markdownInput({
  file = "docs/notes.md",
  source,
  target,
  destination = "dev/checks",
  treeFiles,
  targetOccurrence,
}: {
  file?: string;
  source: string;
  target: string;
  destination?: string;
  treeFiles?: ReadonlyMap<string, Buffer>;
  targetOccurrence?: number;
}): ClassificationInput {
  return makeInput({
    file,
    source,
    target,
    move: "tests",
    destination,
    moveKind: "dir",
    treeFiles,
    targetOccurrence,
  });
}
