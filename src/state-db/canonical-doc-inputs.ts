/**
 * document export 投影の入力 (正本文書) の列挙。#2237 の移動前は旧配置と新配置
 * (`dev/docs/...`) の両方を読み、文書 ID で重複を除く (src/shared/dual-root-docs.ts)。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { CanonicalDocumentFamily } from "../export/document-export.ts";
import { listDualRootFiles, unionDualRootDocs } from "../shared/dual-root-docs.ts";

const ROOTS: ReadonlyArray<{ family: CanonicalDocumentFamily; rel: string }> = [
  { family: "concept", rel: "docs/governance" },
  { family: "requirements", rel: "docs/design/harness/L1-requirements" },
  { family: "design", rel: "docs/design/harness" },
  { family: "adr", rel: "docs/adr" },
  { family: "test-design", rel: "docs/test-design" },
];

export function canonicalDocInputs(repoRoot: string): Array<{
  family: CanonicalDocumentFamily;
  path: string;
  content: string;
}> {
  const found = ROOTS.flatMap((root) =>
    listDualRootFiles(repoRoot, root.rel, /\.md$/i).map((path) => ({ family: root.family, path })),
  );
  return unionDualRootDocs(repoRoot, found)
    .map((doc) => ({ ...doc, content: readFileSync(join(repoRoot, doc.path), "utf8") }))
    .sort((a, b) => a.path.localeCompare(b.path));
}
