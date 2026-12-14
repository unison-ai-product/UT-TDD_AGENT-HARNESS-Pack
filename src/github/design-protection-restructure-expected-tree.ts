import type { MoveTableMove } from "../restructure/move-table-validation.ts";
import type { ReferenceCodemodReport } from "../restructure/reference-codemod.ts";
import { createSystemCodemodPort } from "./design-protection-restructure-codemod.ts";
import {
  BOOKKEEPING_PATHS,
  errorMessage,
  HandEditsInvalid,
  movesBaseCommit,
  parseCodemodReport,
  parseHandEdits,
  parseMoves,
  readBlob,
  readTree,
  sameEntry,
  sha256,
  validatePinnedSources,
  validPin,
} from "./design-protection-restructure-inputs.ts";
import type {
  RestructureCodemodPort,
  RestructureMovePin,
  RestructureResult,
  TreeEntry,
  TrustedExpectedTreeBuild,
  TrustedExpectedTreeReport,
} from "./design-protection-restructure-move.ts";
import { decodeUtf8, type GitCommandPort, resolveCommit } from "./git-diff.ts";

interface PreparedExpectedTreeInput {
  baseCommit: string;
  t0Commit: string;
  t0: Map<string, TreeEntry>;
  tb: Map<string, TreeEntry>;
  moves: MoveTableMove[];
  handEdits: string[];
  moveSha: string;
  handSha: string;
}

type AddReason = (code: string, path?: string, detail?: string) => void;

export function prepareTrustedRestructureBase(
  input: { git: GitCommandPort; trustedBase: string; pin: RestructureMovePin },
  result: RestructureResult,
  add: AddReason,
): PreparedExpectedTreeInput | null {
  let baseCommit: string;
  let tb: Map<string, TreeEntry>;
  try {
    baseCommit = resolveCommit(input.git, input.trustedBase);
    tb = readTree(input.git, baseCommit);
  } catch (error) {
    add("restructure-input-missing", undefined, errorMessage(error));
    return null;
  }
  if (!validPin(input.pin)) {
    add("restructure-input-missing", undefined, "pin paths or digests are invalid");
    return null;
  }
  const moveBlob = tb.get(input.pin.moveTablePath);
  if (!moveBlob || moveBlob.type !== "blob") {
    add("restructure-table-missing", input.pin.moveTablePath);
    return null;
  }
  const handBlob = tb.get(input.pin.handEditsPath);
  if (!handBlob || handBlob.type !== "blob") {
    add("restructure-hand-edits-missing", input.pin.handEditsPath);
    return null;
  }
  try {
    const moveBytes = readBlob(input.git, moveBlob.oid);
    const handBytes = readBlob(input.git, handBlob.oid);
    const moveSha = sha256(moveBytes);
    const handSha = sha256(handBytes);
    result.moveTableSha256 = moveSha;
    result.handEditsSha256 = handSha;
    if (moveSha !== input.pin.moveTableSha256 || handSha !== input.pin.handEditsSha256) {
      add(
        "restructure-digest-mismatch",
        undefined,
        moveSha !== input.pin.moveTableSha256 ? "move table sha256" : "hand edits sha256",
      );
      return null;
    }
    const t0Commit = movesBaseCommit(moveBytes);
    if (!t0Commit || !/^[0-9a-f]{40}$/.test(t0Commit)) {
      add("restructure-input-missing", undefined, "move table base_commit is invalid");
      return null;
    }
    input.git.run(["cat-file", "-e", `${t0Commit}^{commit}`]);
    input.git.run(["merge-base", "--is-ancestor", t0Commit, baseCommit]);
    const t0 = readTree(input.git, t0Commit);
    const bookkeepingInvalid = BOOKKEEPING_PATHS.filter((path) => {
      const base = t0.get(path);
      const current = tb.get(path);
      return (
        !base ||
        !current ||
        base.type !== "blob" ||
        current.type !== "blob" ||
        !["100644", "100755"].includes(base.mode) ||
        !["100644", "100755"].includes(current.mode) ||
        base.mode !== current.mode
      );
    });
    if (bookkeepingInvalid.length) {
      for (const path of bookkeepingInvalid) add("restructure-bookkeeping-invalid", path);
      return null;
    }
    const sources: Record<string, string> = {};
    for (const [name, path] of [
      ["pin", "src/github/design-protection.ts"],
      ["RP", BOOKKEEPING_PATHS[0]],
      ["L6", BOOKKEEPING_PATHS[1]],
    ]) {
      const entry = tb.get(path);
      if (!entry || entry.type !== "blob") {
        add("restructure-digest-mismatch", undefined, `B ${name} source blob missing`);
        return null;
      }
      sources[name] = decodeUtf8(readBlob(input.git, entry.oid));
    }
    const invalidDetail = validatePinnedSources({
      pin: input.pin,
      moveSha,
      baseCommit: t0Commit,
      pinSource: sources.pin ?? "",
      rpSource: sources.RP ?? "",
      l6Source: sources.L6 ?? "",
    });
    if (invalidDetail) {
      add("restructure-digest-mismatch", undefined, invalidDetail);
      return null;
    }
    const moves = parseMoves(moveBytes, input.pin.moveTablePath, [...t0.values()]);
    const handEdits = parseHandEdits(handBytes, moveSha);
    return { baseCommit, t0Commit, t0, tb, moves, handEdits, moveSha, handSha };
  } catch (error) {
    add(
      error instanceof HandEditsInvalid
        ? "restructure-hand-edits-invalid"
        : "restructure-input-missing",
      error instanceof HandEditsInvalid ? error.path : undefined,
      errorMessage(error),
    );
    return null;
  }
}

export function buildTrustedRestructureExpectedTree(input: {
  git: GitCommandPort;
  trustedBase: string;
  pin: RestructureMovePin;
  codemod?: RestructureCodemodPort;
}): TrustedExpectedTreeBuild {
  if (!/^[0-9a-f]{40}$/.test(input.trustedBase))
    return {
      ok: false,
      reasons: [{ code: "restructure-input-missing", detail: "trustedBase is not a raw SHA" }],
    };
  const result: RestructureResult = { evaluated: true, reasons: [] };
  const add: AddReason = (code, path, detail) => {
    result.reasons.push({ code, ...(path ? { path } : {}), ...(detail ? { detail } : {}) });
  };
  try {
    if (decodeUtf8(input.git.run(["cat-file", "-t", input.trustedBase])).trim() !== "commit") {
      add("restructure-input-missing", undefined, "trustedBase is not a commit");
      return { ok: false, reasons: result.reasons };
    }
  } catch (error) {
    add("restructure-input-missing", undefined, errorMessage(error));
    return { ok: false, reasons: result.reasons };
  }
  const prepared = prepareTrustedRestructureBase(input, result, add);
  if (!prepared) return { ok: false, reasons: result.reasons };
  return buildTrustedExpectedTreeFromPrepared({ input, prepared, result, add });
}

/** Build TE from the trusted base and the closed bookkeeping overlay contract. */
export function buildTrustedExpectedTreeFromPrepared({
  input,
  prepared,
  result = { evaluated: true, reasons: [] },
  add = (code, path, detail) => {
    result.reasons.push({ code, ...(path ? { path } : {}), ...(detail ? { detail } : {}) });
  },
}: {
  input: {
    git: GitCommandPort;
    trustedBase: string;
    pin: RestructureMovePin;
    codemod?: RestructureCodemodPort;
  };
  prepared: PreparedExpectedTreeInput;
  result?: RestructureResult;
  add?: AddReason;
}): TrustedExpectedTreeBuild {
  const port = input.codemod ?? createSystemCodemodPort(input.git);
  let generated: ReturnType<RestructureCodemodPort["buildExpectedTree"]>;
  try {
    const effectiveTree = BOOKKEEPING_PATHS.map((path) => {
      const entry = prepared.tb.get(path);
      if (!entry || entry.type !== "blob") throw new Error(`bookkeeping blob missing: ${path}`);
      return { path, mode: entry.mode, oid: entry.oid };
    });
    generated = port.buildExpectedTree({
      codemodCommit: prepared.baseCommit,
      codemodEntryPath: input.pin.codemodEntryPath,
      moveTablePath: input.pin.moveTablePath,
      moveTableSha256: prepared.moveSha,
      effectiveTree,
    });
  } catch (error) {
    add("restructure-codemod-failed", undefined, errorMessage(error));
    return { ok: false, reasons: result.reasons };
  }
  for (const path of bookkeepingCyclePaths(generated.report, input.git, prepared.tb))
    add("restructure-bookkeeping-invalid", path);
  if (result.reasons.length) return { ok: false, reasons: result.reasons };
  if (!generated.ok) {
    add(
      "restructure-codemod-failed",
      undefined,
      `exit ${generated.exitCode}; ${generated.stopReasons.join(", ")}`,
    );
    return { ok: false, reasons: result.reasons };
  }
  if (!/^[0-9a-f]{40}$/.test(generated.treeOid)) {
    add("restructure-codemod-failed", undefined, "codemod report has no valid tree oid");
    return { ok: false, reasons: result.reasons };
  }
  const report = parseCodemodReport(generated.report);
  if (
    !report ||
    report.codemodCommit !== prepared.baseCommit ||
    report.baseCommit !== prepared.t0Commit ||
    report.moveTablePath !== input.pin.moveTablePath ||
    report.moveTableSha256 !== prepared.moveSha ||
    report.treeOid !== generated.treeOid ||
    report.effectiveTree !== generated.effectiveTreeOid ||
    !generated.effectiveTreeOid ||
    !generated.effectiveTreeEntries ||
    generated.comparisonCommitVerified !== true ||
    !["empty", "selected"].includes(report.resolutionStatus)
  ) {
    add("restructure-codemod-failed", undefined, "codemod report does not match pinned inputs");
    return { ok: false, reasons: result.reasons };
  }
  const expectedEffective = new Map(prepared.t0);
  for (const path of BOOKKEEPING_PATHS) {
    const entry = prepared.tb.get(path);
    if (entry) expectedEffective.set(path, entry);
  }
  if (
    expectedEffective.size !== generated.effectiveTreeEntries.size ||
    [...expectedEffective].some(
      ([path, entry]) => !sameEntry(entry, generated.effectiveTreeEntries?.get(path)),
    )
  ) {
    add("restructure-codemod-failed", undefined, "effective tree entries do not match T0 overlay");
    return { ok: false, reasons: result.reasons };
  }
  const resolutionSha = report.resolutionStatus === "empty" ? null : report.resolutionSha256;
  if (resolutionSha !== input.pin.resolutionsSha256) {
    add("restructure-digest-mismatch", undefined, "resolution table sha256");
    return { ok: false, reasons: result.reasons };
  }
  result.codemodCommit = prepared.baseCommit;
  result.expectedTree = generated.treeOid;
  try {
    const treeEntries = generated.treeEntries
      ? new Map(generated.treeEntries)
      : readTree(input.git, generated.treeOid);
    const trustedReport = {
      ...(generated.report as ReferenceCodemodReport),
      comparison_commit: {
        parent: prepared.t0Commit,
        tree: generated.treeOid,
        verified: true as const,
      },
    } as TrustedExpectedTreeReport;
    return {
      ok: true,
      trustedBase: input.trustedBase,
      t0Commit: prepared.t0Commit,
      effectiveTreeOid: generated.effectiveTreeOid,
      overlaidPaths: BOOKKEEPING_PATHS.filter(
        (path) => !sameEntry(prepared.t0.get(path), prepared.tb.get(path)),
      ),
      treeOid: generated.treeOid,
      report: trustedReport,
      treeEntries,
      effectiveTreeEntries: generated.effectiveTreeEntries,
    };
  } catch (error) {
    add("restructure-codemod-failed", undefined, `tree oid unavailable: ${errorMessage(error)}`);
    return { ok: false, reasons: result.reasons };
  }
}

function bookkeepingCyclePaths(
  report: unknown,
  git: GitCommandPort,
  tb: Map<string, TreeEntry>,
): string[] {
  if (!report || typeof report !== "object") return [];
  const record = report as Record<string, unknown>;
  const paths = new Set<string>();
  const collect = (value: unknown, unresolvedOnly = false): void => {
    if (!Array.isArray(value)) return;
    for (const item of value) {
      if (!item || typeof item !== "object") continue;
      const entry = item as Record<string, unknown>;
      const unresolved = ["ambiguous", "segment_split", "tail_distinctive"].includes(
        String(entry.kind),
      );
      if (
        typeof entry.file === "string" &&
        BOOKKEEPING_PATHS.includes(entry.file as (typeof BOOKKEEPING_PATHS)[number]) &&
        (!unresolvedOnly || unresolved)
      )
        paths.add(entry.file);
      collect(entry.hits, unresolvedOnly);
      collect(entry.occurrences, true);
    }
  };
  collect(record.stop_reasons, true);
  collect(record.stopped, true);
  const resolution = record.resolution_table;
  if (resolution && typeof resolution === "object") {
    const path = (resolution as Record<string, unknown>).path;
    if (
      typeof path === "string" &&
      /^docs\/governance\/candidates\/v4-roadmap\/migration\/issue[0-9]+-move-resolutions-[^/]+\.json$/.test(
        path,
      )
    ) {
      const blob = tb.get(path);
      if (blob?.type === "blob") {
        try {
          const table = JSON.parse(decodeUtf8(readBlob(git, blob.oid))) as {
            resolutions?: unknown;
          };
          if (Array.isArray(table.resolutions)) collect(table.resolutions);
        } catch {
          /* The codemod report parser classifies malformed tables as codemod failure. */
        }
      }
    }
  }
  return [...paths].sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
}
