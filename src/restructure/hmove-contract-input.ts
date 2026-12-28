import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { TextDecoder } from "node:util";
import YAML from "yaml";

// Keep restructure independent of the vmodel-contract top-level module to avoid the shared-root cycle.
const H_MOVE_SOURCE_SCHEMA = "ut-tdd.vmodel-contract/v1";
const H_MOVE_COMPILER_SCHEMA = "ut-tdd.vmodel-contract/v2";

export interface HMoveContractCheckInput {
  t0Commit: string;
  moveTableDigest: string;
  hMoveTreeDigest: string;
  contractPath: string;
  sourceBytes: Uint8Array;
}

export interface HMoveEvidenceContext {
  repoRoot: string;
  moveTablePath: string;
  moveTableBytes: Uint8Array;
}

export interface VerifyHMoveContractInput {
  repoRoot: string;
  t0Commit: string;
  codemodCommit: string;
  moveTablePath: string;
  moveTableDigest: string;
  hMoveCommit: string;
  hMoveTreeDigest: string;
  contractPath: string;
  sourceBytes: Uint8Array;
}

/** 検査 4 の呼出元が H_move の隔離 checkout へ渡す照合の材料。checkout の中で改めて照合する。 */
export type HMoveDoctorInputRequest = Omit<VerifyHMoveContractInput, "repoRoot" | "sourceBytes">;

export type VerifyHMoveContractInputResult =
  | { ok: true; hMoveCheck: HMoveContractCheckInput; hMoveContext: HMoveEvidenceContext }
  | { ok: false; code: string };

interface VerifiedHMoveInput {
  context: HMoveEvidenceContext;
  contextRepoRoot: string;
  contextMoveTablePath: string;
  check: Omit<HMoveContractCheckInput, "sourceBytes">;
  sourceBytes: Uint8Array;
  moveTableBytes: Uint8Array;
}

const verifiedHMoveInputs = new WeakMap<HMoveContractCheckInput, VerifiedHMoveInput>();

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return Buffer.from(left).equals(Buffer.from(right));
}

function isRepoRelativePath(repoRoot: string, path: string): boolean {
  if (!isAbsolute(repoRoot) || !path || path.includes("\\") || isAbsolute(path)) return false;
  if (path.split("/").some((segment) => !segment || segment === "." || segment === ".."))
    return false;
  const fromRoot = relative(repoRoot, resolve(repoRoot, path));
  return fromRoot !== ".." && !fromRoot.startsWith(`..${sep}`) && !isAbsolute(fromRoot);
}

function requireVerifiedHMoveInput(
  input: HMoveContractCheckInput,
  context?: HMoveEvidenceContext,
): VerifiedHMoveInput {
  const verified = verifiedHMoveInputs.get(input);
  if (
    !verified ||
    input.t0Commit !== verified.check.t0Commit ||
    input.moveTableDigest !== verified.check.moveTableDigest ||
    input.hMoveTreeDigest !== verified.check.hMoveTreeDigest ||
    input.contractPath !== verified.check.contractPath ||
    !sameBytes(input.sourceBytes, verified.sourceBytes) ||
    (context !== undefined &&
      (context !== verified.context ||
        context.repoRoot !== verified.contextRepoRoot ||
        context.moveTablePath !== verified.contextMoveTablePath ||
        !sameBytes(context.moveTableBytes, verified.moveTableBytes)))
  ) {
    throw new Error("h_move_input_unverified_or_modified");
  }
  return verified;
}

export function hMoveContractSourceText(input?: HMoveContractCheckInput): string | undefined {
  if (!input) return undefined;
  requireVerifiedHMoveInput(input);
  const parsed = YAML.parse(new TextDecoder("utf-8", { fatal: true }).decode(input.sourceBytes));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error("h_move_contract_invalid");
  if (parsed.schema_version !== H_MOVE_SOURCE_SCHEMA)
    throw new Error("h_move_contract_schema_not_v1");
  return YAML.stringify({ ...parsed, schema_version: H_MOVE_COMPILER_SCHEMA });
}

export function createHMoveEvidencePathResolver(
  input: HMoveContractCheckInput,
  context: HMoveEvidenceContext,
): (path: string) => boolean {
  requireVerifiedHMoveInput(input, context);
  if (
    `sha256:${createHash("sha256").update(context.moveTableBytes).digest("hex")}` !==
    input.moveTableDigest
  )
    throw new Error("h_move_move_table_digest_mismatch");
  const table = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(context.moveTableBytes),
  ) as { moves?: unknown };
  if (!Array.isArray(table.moves)) throw new Error("h_move_move_table_invalid");
  const moves = table.moves as Move[];
  const output = git(
    context.repoRoot,
    ["ls-tree", "-rz", "--name-only", input.hMoveTreeDigest],
    32 * 1024 * 1024,
  );
  const paths = new Set(output.toString("utf8").split("\0").filter(Boolean));
  return (path: string): boolean => {
    const normalized = path.replace(/\\/g, "/");
    if (normalized !== path || normalized.startsWith("/") || normalized.split("/").includes(".."))
      return false;
    let destination: string | null;
    try {
      destination = movePath(path, moves);
    } catch {
      return false;
    }
    if (!destination || isMoveDestination(path, moves)) return false;
    return paths.has(destination);
  };
}

type Move = { from: string; to: string; kind: "file" | "dir" };
const OID = /^[0-9a-f]{40}$/;
const SHA256 = /^sha256:[0-9a-f]{64}$/;

function git(repoRoot: string, args: readonly string[], maxBuffer = 64 * 1024 * 1024): Buffer {
  return execFileSync("git", ["-C", repoRoot, ...args], {
    encoding: "buffer",
    maxBuffer,
    windowsHide: true,
    stdio: ["ignore", "pipe", "ignore"],
  });
}

function treeOid(repoRoot: string, commit: string): string | null {
  try {
    return git(repoRoot, ["rev-parse", "--verify", `${commit}^{tree}`])
      .toString("ascii")
      .trim();
  } catch {
    return null;
  }
}

/** checkout の HEAD が要求した H_move commit そのものか。tree が同じ別の commit は false。 */
export function isHMoveCommitCheckedOut(repoRoot: string, hMoveCommit: string): boolean {
  const head = git(repoRoot, ["rev-parse", "--verify", "HEAD^{commit}"]);
  return head.toString("ascii").trim() === hMoveCommit;
}

function blob(repoRoot: string, commit: string, path: string): Buffer | null {
  try {
    return git(repoRoot, ["show", `${commit}:${path}`]);
  } catch {
    return null;
  }
}

function movePath(path: string, moves: readonly Move[]): string | null {
  const matches = moves
    .filter(
      (move) => path === move.from || (move.kind === "dir" && path.startsWith(`${move.from}/`)),
    )
    .sort((a, b) => b.from.length - a.from.length);
  if (matches.length > 1 && matches[0]?.from.length === matches[1]?.from.length)
    throw new Error("ambiguous move row");
  const move = matches[0];
  return move ? `${move.to}${path.slice(move.from.length)}` : path;
}

function isMoveDestination(path: string, moves: readonly Move[]): boolean {
  return moves.some(
    (move) => path === move.to || (move.kind === "dir" && path.startsWith(`${move.to}/`)),
  );
}

function transformContract(bytes: Buffer, moves: readonly Move[]): Buffer | null {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  const lines = text.split(/(?<=\n)/);
  let changed = false;
  let ambiguous = false;
  const result = lines.map((line) => {
    const match = /^(\s*governance_artifact:\s*)([^\s#]+)(\s*(?:#.*)?(?:\r?\n)?)$/.exec(line);
    if (!match) return line;
    let path: string | null;
    try {
      path = movePath(match[2] as string, moves);
    } catch {
      ambiguous = true;
      return null;
    }
    if (path === null) return null;
    if (path !== match[2]) changed = true;
    return `${match[1]}${path}${match[3]}`;
  });
  if (ambiguous) return null;
  if (!changed) return null;
  return Buffer.from(result.join(""), "utf8");
}

/** 検査 4 の doctor へ渡す照合済みの対と、それを受け取った check の id。 */
export interface HMoveDoctorInput {
  hMoveCheck: HMoveContractCheckInput;
  hMoveContext: HMoveEvidenceContext;
  delivered: Set<string>;
}

/** doctor の最上位の境界。照合済みの対で、doctor の root が H_move tree の checkout そのものであることを求める。 */
export function assertHMoveDoctorInput(repoRoot: string, input: HMoveDoctorInput): void {
  const { hMoveCheck, hMoveContext, delivered } = input;
  if (!hMoveCheck || !hMoveContext) throw new Error("h_move_input_pair_incomplete");
  if (delivered.size > 0) throw new Error("h_move_input_reused");
  requireVerifiedHMoveInput(hMoveCheck, hMoveContext);
  if (
    hMoveContext.repoRoot !== repoRoot ||
    treeOid(repoRoot, "HEAD") !== hMoveCheck.hMoveTreeDigest
  )
    throw new Error("h_move_input_not_for_this_checkout");
}

export function verifyHMoveContractInput(
  input: VerifyHMoveContractInput,
): VerifyHMoveContractInputResult {
  const fail = (code: string): VerifyHMoveContractInputResult => ({ ok: false, code });
  if (!OID.test(input.t0Commit) || !OID.test(input.codemodCommit) || !OID.test(input.hMoveCommit))
    return fail("commit_oid_invalid");
  if (
    !isRepoRelativePath(input.repoRoot, input.moveTablePath) ||
    !isRepoRelativePath(input.repoRoot, input.contractPath)
  )
    return fail("context_invalid");
  if (!SHA256.test(input.moveTableDigest)) return fail("move_table_digest_invalid");
  if (!OID.test(input.hMoveTreeDigest)) return fail("h_move_tree_digest_invalid");
  const t0Tree = treeOid(input.repoRoot, input.t0Commit);
  const hTree = treeOid(input.repoRoot, input.hMoveCommit);
  if (!t0Tree || !hTree) return fail("commit_unavailable");
  if (hTree !== input.hMoveTreeDigest) return fail("h_move_tree_mismatch");
  try {
    const parents = git(input.repoRoot, ["rev-list", "--parents", "-n", "1", input.hMoveCommit])
      .toString("ascii")
      .trim()
      .split(/\s+/)
      .slice(1);
    if (parents.length !== 1 || parents[0] !== input.t0Commit)
      return fail("h_move_parent_mismatch");
  } catch {
    return fail("h_move_parent_mismatch");
  }
  const tableBytes = blob(input.repoRoot, input.codemodCommit, input.moveTablePath);
  if (!tableBytes) return fail("move_table_unavailable");
  const actualTableDigest = `sha256:${createHash("sha256").update(tableBytes).digest("hex")}`;
  if (actualTableDigest !== input.moveTableDigest) return fail("move_table_digest_mismatch");
  let table: { schema_version?: unknown; base_commit?: unknown; moves?: unknown };
  try {
    table = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(tableBytes),
    ) as typeof table;
  } catch {
    return fail("move_table_invalid");
  }
  if (
    table.schema_version !== 1 ||
    table.base_commit !== input.t0Commit ||
    !Array.isArray(table.moves)
  )
    return fail("move_table_t0_mismatch");
  const moves: Move[] = [];
  for (const raw of table.moves) {
    if (!raw || typeof raw !== "object") return fail("move_table_invalid");
    const row = raw as Record<string, unknown>;
    if (
      typeof row.from !== "string" ||
      typeof row.to !== "string" ||
      (row.kind !== "file" && row.kind !== "dir")
    )
      return fail("move_table_invalid");
    moves.push({ from: row.from, to: row.to, kind: row.kind });
  }
  const oldContractPath = "docs/process/vmodel-contract.yaml";
  let derivedPath: string | null;
  try {
    derivedPath = movePath(oldContractPath, moves);
  } catch {
    return fail("contract_path_mismatch");
  }
  if (!derivedPath || input.contractPath !== derivedPath) return fail("contract_path_mismatch");
  const sourceAtT0 = blob(input.repoRoot, input.t0Commit, oldContractPath);
  const sourceAtHead = blob(input.repoRoot, input.hMoveCommit, input.contractPath);
  if (!sourceAtT0 || !sourceAtHead) return fail("contract_path_or_transform_invalid");
  if (!sourceAtHead.equals(Buffer.from(input.sourceBytes))) return fail("contract_bytes_mismatch");
  const transformedOriginal = transformContract(sourceAtT0, moves);
  if (!transformedOriginal?.equals(Buffer.from(input.sourceBytes)))
    return fail("contract_transform_mismatch");
  const hMoveCheck = {
    t0Commit: input.t0Commit,
    moveTableDigest: actualTableDigest,
    hMoveTreeDigest: hTree,
    contractPath: input.contractPath,
    sourceBytes: Uint8Array.from(input.sourceBytes),
  };
  const hMoveContext = {
    repoRoot: input.repoRoot,
    moveTablePath: input.moveTablePath,
    moveTableBytes: Uint8Array.from(tableBytes),
  };
  return {
    ok: true,
    hMoveCheck: registerVerifiedInput(hMoveCheck, hMoveContext),
    hMoveContext,
  };
}

function registerVerifiedInput(
  hMoveCheck: HMoveContractCheckInput,
  hMoveContext: HMoveEvidenceContext,
): HMoveContractCheckInput {
  verifiedHMoveInputs.set(hMoveCheck, {
    context: hMoveContext,
    contextRepoRoot: hMoveContext.repoRoot,
    contextMoveTablePath: hMoveContext.moveTablePath,
    check: {
      t0Commit: hMoveCheck.t0Commit,
      moveTableDigest: hMoveCheck.moveTableDigest,
      hMoveTreeDigest: hMoveCheck.hMoveTreeDigest,
      contractPath: hMoveCheck.contractPath,
    },
    sourceBytes: Uint8Array.from(hMoveCheck.sourceBytes),
    moveTableBytes: Uint8Array.from(hMoveContext.moveTableBytes),
  });
  return hMoveCheck;
}
