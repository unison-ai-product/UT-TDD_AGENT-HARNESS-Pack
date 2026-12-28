/**
 * 監査記録の表にある `...` の引用を、証跡の path・path でない語・解釈できない引用に分ける。
 * path 形の引用は黙って捨てない (捨てると実在の確認を受けない)。
 */
import { existsSync } from "node:fs";
import { join, posix } from "node:path";
import { citedPathExists, placedRootDir } from "./design-root.ts";
import { logicalName } from "./logical-scan.ts";

const PATH_PREFIXES = [
  ".ut-tdd/",
  ".claude/",
  ".codex/",
  ".github/",
  "docs/",
  "src/",
  "tests/",
  "skills/",
];
/** `tag:path` 形の archive の引用。repo の作業木の file ではない。 */
const ARCHIVE_REF_RE = /^[A-Za-z0-9_-]+-\d{8}:/;

export interface EvidenceCitations {
  readonly paths: string[];
  readonly unresolvable: string[];
}

/** `bareFiles` は `/` を含まなくても証跡として数える file 名。 */
export function citedEvidence(text: string, bareFiles: readonly string[]): EvidenceCitations {
  const paths: string[] = [];
  const unresolvable: string[] = [];
  for (const match of text.matchAll(/`([^`]+)`/g)) {
    const value = (match[1] ?? "").trim();
    if (!value || ARCHIVE_REF_RE.test(value)) continue;
    const path = posix.normalize(value.replaceAll("\\", "/"));
    const name = logicalName(path);
    if (bareFiles.includes(path) || PATH_PREFIXES.some((prefix) => name.startsWith(prefix))) {
      paths.push(path);
    } else if (/[/\\]/.test(value) && !/\s/.test(value)) {
      unresolvable.push(value);
    }
  }
  return { paths, unresolvable };
}

/** 引用した file が移動の前後どちらかにあるか。skills は dir 単位の行で移るので別に引く。 */
export function citationExists(repoRoot: string, path: string): boolean {
  if (citedPathExists(repoRoot, path)) return true;
  const name = logicalName(path);
  const moved = placedRootDir("skills");
  return (
    moved !== null &&
    name.startsWith("skills/") &&
    existsSync(join(repoRoot, moved, name.slice("skills/".length)))
  );
}
