import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { boundedGit } from "./bounded-git.ts";
import { checkDesignDocOwners, type DesignDocOwnerDoc } from "./design-doc-owner.ts";
import { mergeBaseCommit, showAtCommit } from "./doc-split-inputs.ts";

export const DESIGN_DOC_OWNER_BASELINE_PATH = "docs/governance/design-doc-owner-baseline.json";
const ROOTS = ["docs/design", "docs/test-design"] as const;

function collect(repoRoot: string, rel: string, out: string[]): void {
  for (const e of readdirSync(join(repoRoot, rel), { withFileTypes: true })) {
    const child = `${rel}/${e.name}`;
    if (e.isDirectory()) collect(repoRoot, child, out);
    else if (e.name.endsWith(".md")) out.push(child);
  }
}

export function loadDesignDocOwnerDocs(repoRoot: string): DesignDocOwnerDoc[] {
  const paths: string[] = [];
  for (const root of ROOTS) if (existsSync(join(repoRoot, root))) collect(repoRoot, root, paths);
  return paths.sort().map((path) => ({ path, text: readFileSync(join(repoRoot, path), "utf8") }));
}

export function loadDesignDocOwnerBaseline(repoRoot: string): string[] {
  return parseBaseline(readFileSync(join(repoRoot, DESIGN_DOC_OWNER_BASELINE_PATH), "utf8"));
}

function parseBaseline(text: string): string[] {
  const raw = JSON.parse(text);
  if (!Array.isArray(raw?.grandfathered)) throw new Error("grandfathered must be an array");
  return raw.grandfathered.map(String);
}

export interface DesignDocOwnerBase {
  previous: string[] | null;
  baseTreeDocs: string[];
}

/** 比較元の一覧 (導入 PR は null) と merge-base の tree の設計文書。読めなければ throw (fail-close)。 */
export function loadDesignDocOwnerBase(repoRoot: string): DesignDocOwnerBase {
  const commit = mergeBaseCommit(repoRoot);
  if (commit === null) throw new Error("merge-base unresolved");
  const text = showAtCommit(repoRoot, commit, DESIGN_DOC_OWNER_BASELINE_PATH);
  if (text === null) throw new Error("previous baseline unreadable");
  const tree = boundedGit(
    repoRoot,
    ["ls-tree", "-r", "--name-only", commit, "--", ...ROOTS],
    "ls_tree_owner",
  );
  if (tree === null) throw new Error("merge-base tree unreadable");
  const baseTreeDocs = tree.split("\n").filter((p) => p.endsWith(".md"));
  return { previous: text === "absent" ? null : parseBaseline(text), baseTreeDocs };
}

export function checkDesignDocOwnerRepo(
  repoRoot: string,
  loadBase: (root: string) => DesignDocOwnerBase = loadDesignDocOwnerBase,
): { messages: string[]; ok: boolean } {
  let grandfathered: string[];
  try {
    grandfathered = loadDesignDocOwnerBaseline(repoRoot);
  } catch {
    return { messages: ["design-doc-owner - violation: baseline could not be read"], ok: false };
  }
  let base: DesignDocOwnerBase;
  try {
    base = loadBase(repoRoot);
  } catch {
    return {
      messages: ["design-doc-owner - violation: previous baseline could not be read"],
      ok: false,
    };
  }
  try {
    const r = checkDesignDocOwners({
      docs: loadDesignDocOwnerDocs(repoRoot),
      config: {
        grandfathered,
        previousGrandfathered: base.previous,
        baseTreeDocs: base.baseTreeDocs,
      },
    });
    if (r.ok) return { messages: ["design-doc-owner - ok: owner は 1 名 (猶予を除く)"], ok: true };
    return {
      messages: r.findings.map((f) => `design-doc-owner - violation: ${f.code} ${f.path}`),
      ok: false,
    };
  } catch {
    return { messages: ["design-doc-owner - violation: design docs could not be read"], ok: false };
  }
}
