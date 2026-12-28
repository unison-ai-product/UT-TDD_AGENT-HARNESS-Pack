import { gitBlobOid } from "../disposition/domain/authoring-provenance.ts";
import type { MoveTableMove } from "../restructure/move-table-validation.ts";
import type { ReferenceCodemodReport } from "../restructure/reference-codemod.ts";
import {
  buildTrustedExpectedTreeFromPrepared,
  prepareTrustedRestructureBase,
} from "./design-protection-restructure-expected-tree.ts";

export { buildTrustedRestructureExpectedTree } from "./design-protection-restructure-expected-tree.ts";

import { treePathsFromFiles } from "../git/tree-paths.ts";
import { evaluateTrustedPostMoveReadiness } from "../placement/post-move-protection-preflight.ts";
import {
  BOOKKEEPING_PATHS,
  changedPaths,
  deriveGatePaths,
  errorMessage,
  readBlob,
  readTree,
  reasonCompare,
  sameEntry,
} from "./design-protection-restructure-inputs.ts";
import { decodeUtf8, type GitCommandPort, resolveCommit } from "./git-diff.ts";
export interface RestructureMovePin {
  moveTablePath: string;
  moveTableSha256: string;
  handEditsPath: string;
  handEditsSha256: string;
  codemodEntryPath: string;
  resolutionsSha256: string | null;
}

export interface RestructureCodemodPort {
  buildExpectedTree(request: {
    codemodCommit: string;
    codemodEntryPath: string;
    moveTablePath: string;
    moveTableSha256: string;
    effectiveTree: readonly { path: string; mode: string; oid: string }[];
  }):
    | {
        ok: true;
        treeOid: string;
        report: unknown;
        treeEntries?: TreeMap;
        effectiveTreeOid?: string;
        effectiveTreeEntries?: TreeMap;
        comparisonCommitVerified?: true;
      }
    | { ok: false; exitCode: number; stopReasons: string[]; report?: unknown };
}

export interface TrustedExpectedTreeResult {
  ok: true;
  trustedBase: string;
  t0Commit: string;
  effectiveTreeOid: string;
  overlaidPaths: readonly string[];
  treeOid: string;
  report: TrustedExpectedTreeReport;
  treeEntries: TreeMap;
  effectiveTreeEntries: TreeMap;
}

export type TrustedExpectedTreeReport = ReferenceCodemodReport & {
  tree_oid: string;
  effective_tree: string;
  comparison_commit: { parent: string; tree: string; verified: true };
};

export type TrustedExpectedTreeBuild =
  | TrustedExpectedTreeResult
  | { ok: false; reasons: { code: string; path?: string; detail?: string }[] };

export interface RestructureResult {
  evaluated: boolean;
  moveTableSha256?: string;
  handEditsSha256?: string;
  codemodCommit?: string;
  expectedTree?: string;
  headTree?: string;
  reasons: { code: string; path?: string; detail?: string }[];
}

export interface TreeEntry {
  mode: string;
  type: string;
  oid: string;
  path: string;
  pathBytes: Buffer;
}
export type TreeMap = ReadonlyMap<string, TreeEntry>;
type Move = MoveTableMove;
export function restructureProtectedRegion(input: {
  protectedPrefixes: readonly string[];
  moves: readonly MoveTableMove[];
  t0: TreeMap;
  tb: TreeMap;
  th: TreeMap;
  te: TreeMap;
}): { base: ReadonlySet<string>; head: ReadonlySet<string> } {
  const prefixes = [...input.protectedPrefixes];
  for (const move of input.moves) {
    if (move.kind !== "dir") continue;
    for (const prefix of input.protectedPrefixes) {
      if (prefix === `${move.to}/` || prefix.startsWith(`${move.to}/`)) {
        prefixes.push(`${move.from}${prefix.slice(move.to.length)}`);
      }
    }
  }
  const isProtected = (path: string): boolean => prefixes.some((prefix) => path.startsWith(prefix));
  const movePath = (path: string): string => {
    for (const move of input.moves) {
      if (move.kind === "file" && path === move.from) return move.to;
      if (move.kind === "dir" && path.startsWith(`${move.from}/`))
        return `${move.to}${path.slice(move.from.length)}`;
    }
    return path;
  };
  const base = new Set<string>();
  for (const tree of [input.t0, input.tb]) {
    for (const path of tree.keys())
      if (isProtected(path) || isProtected(movePath(path))) base.add(path);
  }
  const head = new Set<string>();
  for (const tree of [input.th, input.te]) {
    for (const path of tree.keys()) if (isProtected(path)) head.add(path);
  }
  for (const path of input.t0.keys()) if (isProtected(path)) head.add(movePath(path));
  return { base, head };
}

function isRegularBlob(entry: TreeEntry | undefined): entry is TreeEntry {
  return entry?.type === "blob" && ["100644", "100755"].includes(entry.mode);
}

interface LayerRenumber {
  from: string;
  to: string;
}
const TEST_DESIGN_NAME = /^(L\d+)-[a-z0-9]+(?:-[a-z0-9]+)*-test-design\.md$/;

function testDesignLayer(path: string): string | undefined {
  return TEST_DESIGN_NAME.exec(path.slice(path.lastIndexOf("/") + 1))?.[1];
}

/** 移動で層番号が変わる保護対象の test-design と、その旧い層・新しい層。H の内容は読まない。 */
export function executedLayerRenumbers(input: {
  moves: readonly MoveTableMove[];
  head: ReadonlySet<string>;
  te: TreeMap;
}): ReadonlyMap<string, LayerRenumber> {
  const renumbers = new Map<string, LayerRenumber>();
  for (const move of input.moves) {
    if (move.kind !== "file" || !input.head.has(move.to) || !input.te.has(move.to)) continue;
    const from = testDesignLayer(move.from);
    const to = testDesignLayer(move.to);
    if (from && to && from !== to) renumbers.set(move.to, { from, to });
  }
  return renumbers;
}

/**
 * 最初の `---` の行で閉じる frontmatter から、`executed_at_layer` の値と、その終わりの位置を返す。
 * 行は LF だけで分け、行末の CR だけを許す。閉じ行と紛れる行や単独の CR があれば読まない。
 */
function executedLayerValue(text: string): { value: string; end: number } | null {
  let found: { value: string; end: number } | null = null;
  let offset = 0;
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (offset === 0) {
      if (line !== "---") return null;
      offset = raw.length + 1;
      continue;
    }
    if (line === "---") return found;
    if (line.startsWith("---") || line.includes("\r")) return null;
    if (/^\s*["']?executed_at_layer["']?\s*:/.test(line)) {
      const value = /^executed_at_layer: (L\d+)$/.exec(line)?.[1];
      if (found || !value) return null;
      found = { value, end: offset + line.length };
    }
    offset += raw.length + 1;
  }
  return null;
}

/**
 * H の blob が「TE の `executed_at_layer` の値だけを新しい層にしたもの」かを確かめる。
 * TE の blob は repository に無いことがあるので、値を旧い層へ戻した bytes の oid を TE と比べる。
 */
export function matchesRenumberedEntry(input: {
  bytes: Uint8Array;
  head: TreeEntry;
  expected: TreeEntry;
  layers: LayerRenumber;
}): boolean {
  if (input.head.mode !== input.expected.mode) return false;
  const text = Buffer.from(input.bytes).toString("latin1");
  const found = executedLayerValue(text);
  if (found?.value !== input.layers.to) return false;
  const end = found.end;
  const restored = Buffer.from(
    `${text.slice(0, end - input.layers.to.length)}${input.layers.from}${text.slice(end)}`,
    "latin1",
  );
  return gitBlobOid(restored) === input.expected.oid;
}

export function evaluateRestructureMove(input: {
  git: GitCommandPort;
  baseRef: string;
  headRef: string;
  paths: { implementation: readonly string[]; protected: readonly string[] };
  pin: RestructureMovePin;
  violations: readonly { code: string; path: string; from?: string }[];
  codemod?: RestructureCodemodPort;
}): { ok: boolean; result: RestructureResult } {
  const result: RestructureResult = { evaluated: true, reasons: [] };
  const add = (code: string, path?: string, detail?: string): void => {
    result.reasons.push({ code, ...(path ? { path } : {}), ...(detail ? { detail } : {}) });
  };
  const prepared = prepareRestructureInputs(input, result, add);
  if (!prepared) return { ok: false, result };
  const trusted = buildTrustedExpectedTreeFromPrepared({
    input: {
      git: input.git,
      trustedBase: prepared.baseCommit,
      pin: input.pin,
      ...(input.codemod ? { codemod: input.codemod } : {}),
    },
    prepared,
    result,
    add,
  });
  if (!trusted.ok) {
    if (trusted.reasons !== result.reasons) result.reasons.push(...trusted.reasons);
    return { ok: false, result };
  }
  result.codemodCommit = trusted.trustedBase;
  result.expectedTree = trusted.treeOid;
  let headTreeOid: string;
  try {
    headTreeOid = decodeUtf8(
      input.git.run(["rev-parse", "--verify", "--end-of-options", `${prepared.headCommit}^{tree}`]),
    ).trim();
    if (!/^[0-9a-f]{40}$/.test(headTreeOid)) throw new Error("invalid head tree oid");
    result.headTree = headTreeOid;
  } catch (error) {
    add("restructure-codemod-failed", undefined, `tree oid unavailable: ${errorMessage(error)}`);
    return { ok: false, result };
  }
  const generated: GeneratedTree = {
    te: new Map(trusted.treeEntries),
    treeOid: trusted.treeOid,
    headTreeOid,
  };
  const trustedBaseFiles = [...prepared.t0.keys()];
  const readiness = evaluateTrustedPostMoveReadiness({
    git: input.git,
    paths: input.paths,
    moves: prepared.moves,
    trustedBaseFiles,
    trustedBaseTrees: treePathsFromFiles(trustedBaseFiles),
    expectedTreeEntries: [...trusted.treeEntries.values()],
  });
  result.reasons = [...compareRestructureTrees(input, prepared, generated), ...readiness.findings];
  return { ok: result.reasons.length === 0, result };
}

interface PreparedInput {
  baseCommit: string;
  headCommit: string;
  t0Commit: string;
  t0: Map<string, TreeEntry>;
  tb: Map<string, TreeEntry>;
  th: Map<string, TreeEntry>;
  moves: Move[];
  handEdits: string[];
  gatePaths: Set<string>;
  moveSha: string;
  handSha: string;
}

type AddReason = (code: string, path?: string, detail?: string) => void;

function prepareRestructureInputs(
  input: Parameters<typeof evaluateRestructureMove>[0],
  result: RestructureResult,
  add: AddReason,
): PreparedInput | null {
  let baseCommit: string;
  let headCommit: string;
  let th: Map<string, TreeEntry>;
  try {
    baseCommit = resolveCommit(input.git, input.baseRef);
    headCommit = resolveCommit(input.git, input.headRef);
    th = readTree(input.git, headCommit);
  } catch (error) {
    add("restructure-input-missing", undefined, errorMessage(error));
    return null;
  }
  const trusted = prepareTrustedRestructureBase(
    { git: input.git, trustedBase: baseCommit, pin: input.pin },
    result,
    add,
  );
  if (!trusted) return null;
  const before = restructureProtectedRegion({
    protectedPrefixes: input.paths.protected,
    moves: trusted.moves,
    t0: trusted.t0,
    tb: trusted.tb,
    th,
    te: new Map(),
  });
  const gatePaths = deriveGatePaths(input.pin.codemodEntryPath, trusted.moves, trusted.t0);
  const invalidHandPath = trusted.handEdits.find(
    (path) => gatePaths.has(path) || before.head.has(path),
  );
  if (invalidHandPath) {
    add(
      "restructure-hand-edits-invalid",
      invalidHandPath,
      gatePaths.has(invalidHandPath) ? "path is a gate module" : "path is inside R_head",
    );
    return null;
  }
  return { ...trusted, headCommit, th, gatePaths };
}

type GeneratedTree = {
  te: Map<string, TreeEntry>;
  treeOid: string;
  headTreeOid: string;
};

function compareRestructureTrees(
  input: Parameters<typeof evaluateRestructureMove>[0],
  prepared: PreparedInput,
  generated: GeneratedTree,
): RestructureResult["reasons"] {
  const region = restructureProtectedRegion({
    protectedPrefixes: input.paths.protected,
    moves: prepared.moves,
    t0: prepared.t0,
    tb: prepared.tb,
    th: prepared.th,
    te: generated.te,
  });
  const reasons: RestructureResult["reasons"] = [];
  const add = (code: string, path?: string): void => {
    reasons.push({ code, ...(path ? { path } : {}) });
  };
  const baseAdvanced = new Set<string>();
  for (const path of region.base)
    if (
      !BOOKKEEPING_PATHS.includes(path as (typeof BOOKKEEPING_PATHS)[number]) &&
      !sameEntry(prepared.t0.get(path), prepared.tb.get(path))
    )
      baseAdvanced.add(path);
  const codemodTouched = changedPaths(prepared.t0, generated.te);
  for (const path of codemodTouched.filter((candidate) => prepared.t0.has(candidate)))
    if (
      !BOOKKEEPING_PATHS.includes(path as (typeof BOOKKEEPING_PATHS)[number]) &&
      !sameEntry(prepared.t0.get(path), prepared.tb.get(path))
    )
      baseAdvanced.add(path);
  for (const path of baseAdvanced) add("restructure-base-advanced", path);
  const renumbers = executedLayerRenumbers({
    moves: prepared.moves,
    head: region.head,
    te: generated.te,
  });
  for (const path of region.head) {
    const head = prepared.th.get(path);
    const expected = generated.te.get(path);
    const layers = renumbers.get(path);
    const matches =
      layers && expected
        ? isRegularBlob(head) &&
          matchesRenumberedEntry({ bytes: readBlob(input.git, head.oid), head, expected, layers })
        : sameEntry(head, expected);
    if (!matches) add("restructure-protected-mismatch", path);
  }
  for (const path of prepared.gatePaths)
    if (!sameEntry(prepared.th.get(path), generated.te.get(path)))
      add("restructure-gate-modified", path);
  const handSet = new Set(prepared.handEdits);
  for (const path of prepared.handEdits) {
    if (region.head.has(path)) add("restructure-hand-edits-invalid", path);
    else if (sameEntry(prepared.th.get(path), generated.te.get(path)))
      add("restructure-hand-edit-unused", path);
  }
  for (const path of new Set([...changedPaths(prepared.tb, prepared.th), ...codemodTouched])) {
    if (region.head.has(path) || prepared.gatePaths.has(path)) continue;
    if (!sameEntry(prepared.th.get(path), generated.te.get(path)) && !handSet.has(path))
      add("restructure-outside-mismatch", path);
  }
  return reasons.sort(reasonCompare);
}
