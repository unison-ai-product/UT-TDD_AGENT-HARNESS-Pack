/**
 * 残ったプロセスの回収 (reap) の判定 — 純関数 (issue #1459)。
 * 契約: dev/docs/design/harness/L6-function-design/process-reap.md §5、§9。
 * OS・時刻・環境変数・ファイルを読まない (I9)。
 */

export interface ProcessIdentity {
  pid: number;
  startToken: string | null;
}
export interface ReapVictim extends ProcessIdentity {
  image: string;
}
export interface ProcessRecord extends ProcessIdentity {
  ppid: number;
  startOrder: number | null;
  image: string;
  commandLine: string | null;
}
export type ProcessTable =
  | { kind: "ok"; processes: ProcessRecord[] }
  | { kind: "query_failed"; reason: string };
export type RegistryKind = "snapshot-runner";
export const REGISTRY_KINDS: readonly RegistryKind[] = ["snapshot-runner"];
export interface RegistryEntry {
  schema: 1;
  entryId: string;
  kind: RegistryKind;
  process: { pid: number; startToken: string };
  owner: { pid: number; startToken: string };
  worktree: string;
  createdAt: string;
}
export type RegistryReadResult =
  | { kind: "ok"; entry: RegistryEntry }
  | { kind: "invalid"; reason: string };
export interface RegistryRead {
  file: string;
  result: RegistryReadResult;
}
export type Liveness = "alive" | "dead" | "unknown";
export type ReapStatus = "running" | "orphan" | "ended" | "unknown" | "protected" | "invalid";
export interface RegisteredFinding {
  file: string;
  entryId: string | null;
  kind: string | null;
  status: ReapStatus;
  reason: string | null;
  victims: ReapVictim[];
}
export interface SuspectFinding {
  pid: number;
  ppid: number;
  image: string;
  startToken: string | null;
  matchedPath: string;
}
export interface ReapPlan {
  registered: RegisteredFinding[];
  suspects: SuspectFinding[];
}
export interface PlanReapInput {
  entries: RegistryRead[];
  table: ProcessTable;
  self: { pid: number };
  repoPaths: string[];
  hostImages: string[];
  suspectImages: string[];
}

export const DEFAULT_HOST_IMAGES_WIN32: readonly string[] = ["claude.exe", "codex.exe", "Code.exe"];
export const DEFAULT_HOST_IMAGES_POSIX: readonly string[] = ["claude", "codex", "code"];
export const DEFAULT_SUSPECT_IMAGES_WIN32: readonly string[] = [
  "node.exe",
  "npm.cmd",
  "bash.exe",
  "sh.exe",
];
export const DEFAULT_SUSPECT_IMAGES_POSIX: readonly string[] = ["node", "npm", "bash", "sh"];
const MAX_ANCESTOR_DEPTH = 64;

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}
function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}
function identityOf(value: unknown): { pid: number; startToken: string } | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  if (!isPositiveInt(record.pid) || !isNonEmptyString(record.startToken)) return null;
  return { pid: record.pid, startToken: record.startToken };
}

/** 記録 1 件の検証 (§3.1)。壊れていれば理由つきの invalid。 */
export function parseRegistryEntry(text: string): RegistryReadResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: "invalid", reason: "malformed_json" };
  }
  if (typeof parsed !== "object" || parsed === null)
    return { kind: "invalid", reason: "not_object" };
  const record = parsed as Record<string, unknown>;
  if (record.schema !== 1) return { kind: "invalid", reason: "schema" };
  if (!isNonEmptyString(record.entryId)) return { kind: "invalid", reason: "entryId" };
  if (!REGISTRY_KINDS.includes(record.kind as RegistryKind))
    return { kind: "invalid", reason: "kind" };
  const process = identityOf(record.process);
  if (!process) return { kind: "invalid", reason: "process" };
  const owner = identityOf(record.owner);
  if (!owner) return { kind: "invalid", reason: "owner" };
  if (!isNonEmptyString(record.worktree)) return { kind: "invalid", reason: "worktree" };
  if (!isNonEmptyString(record.createdAt)) return { kind: "invalid", reason: "createdAt" };
  return {
    kind: "ok",
    entry: {
      schema: 1,
      entryId: record.entryId,
      kind: record.kind as RegistryKind,
      process,
      owner,
      worktree: record.worktree,
      createdAt: record.createdAt,
    },
  };
}

/** 記録した identity の生死 (§5.1)。null は常に unknown に倒す。 */
export function classifyLiveness(recorded: ProcessIdentity, table: ProcessTable): Liveness {
  if (table.kind !== "ok") return "unknown";
  const row = table.processes.find((p) => p.pid === recorded.pid);
  if (!row) return "dead";
  if (recorded.startToken === null || row.startToken === null) return "unknown";
  return recorded.startToken === row.startToken ? "alive" : "dead";
}

type Walk = { kind: "ok"; ancestors: ProcessRecord[] } | { kind: "unknown" };

function walkAncestors(start: ProcessRecord, byPid: Map<number, ProcessRecord>): Walk {
  const ancestors: ProcessRecord[] = [];
  const visited = new Set<number>([start.pid]);
  let child = start;
  for (let depth = 0; depth <= MAX_ANCESTOR_DEPTH; depth++) {
    const parent = byPid.get(child.ppid);
    if (!parent || parent.pid === child.pid) return { kind: "ok", ancestors };
    if (parent.startOrder === null || child.startOrder === null) return { kind: "unknown" };
    if (parent.startOrder > child.startOrder) return { kind: "ok", ancestors };
    if (visited.has(parent.pid)) return { kind: "unknown" };
    visited.add(parent.pid);
    ancestors.push(parent);
    child = parent;
  }
  return { kind: "unknown" };
}

type Descend = { kind: "ok"; leavesFirst: ProcessRecord[] } | { kind: "unknown" };

function collectDescendants(root: ProcessRecord, processes: ProcessRecord[]): Descend {
  const found: { node: ProcessRecord; depth: number }[] = [];
  const visited = new Set<number>([root.pid]);
  const visit = (node: ProcessRecord, depth: number): boolean => {
    if (depth > MAX_ANCESTOR_DEPTH) return false;
    const children = processes
      .filter((p) => p.ppid === node.pid && p.pid !== node.pid)
      .sort((a, b) => a.pid - b.pid);
    for (const child of children) {
      if (child.startOrder === null || node.startOrder === null) return false;
      if (child.startOrder < node.startOrder) continue;
      if (visited.has(child.pid)) return false;
      visited.add(child.pid);
      found.push({ node: child, depth: depth + 1 });
      if (!visit(child, depth + 1)) return false;
    }
    return true;
  };
  if (!visit(root, 0)) return { kind: "unknown" };
  // R10: 深さの降順、同じ深さは pid の昇順
  found.sort((a, b) => b.depth - a.depth || a.node.pid - b.node.pid);
  return { kind: "ok", leavesFirst: found.map((f) => f.node) };
}

function imageMatches(image: string, list: readonly string[]): boolean {
  const lower = image.toLowerCase();
  return list.some((item) => item.toLowerCase() === lower);
}
function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").toLowerCase();
}

function finding(
  read: RegistryRead,
  status: ReapStatus,
  detail: { reason?: string | null; victims?: ReapVictim[] } = {},
): RegisteredFinding {
  const reason = detail.reason ?? null;
  const victims = detail.victims ?? [];
  const entry = read.result.kind === "ok" ? read.result.entry : null;
  return {
    file: read.file,
    entryId: entry?.entryId ?? null,
    kind: entry?.kind ?? null,
    status,
    reason,
    victims,
  };
}

/** 記録の分類と、記録に無い候補の報告 (§5)。入力の順に依らない。 */
export function planReap(input: PlanReapInput): ReapPlan {
  const reads = [...input.entries].sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  const table = input.table;
  if (table.kind !== "ok") {
    return {
      registered: reads.map((read) =>
        read.result.kind === "invalid"
          ? finding(read, "invalid", { reason: read.result.reason })
          : finding(read, "unknown", { reason: "query_failed" }),
      ),
      suspects: [],
    };
  }
  const processes = [...table.processes].sort((a, b) => a.pid - b.pid);
  const byPid = new Map(processes.map((p) => [p.pid, p]));
  const selfRow = byPid.get(input.self.pid);
  const selfWalk: Walk = selfRow ? walkAncestors(selfRow, byPid) : { kind: "unknown" };
  const selfSet = new Set<number>([input.self.pid]);
  if (selfWalk.kind === "ok") for (const a of selfWalk.ancestors) selfSet.add(a.pid);

  const claimed = new Set<number>();
  const registered = reads.map((read): RegisteredFinding => {
    if (read.result.kind === "invalid")
      return finding(read, "invalid", { reason: read.result.reason });
    const entry = read.result.entry;
    const processLiveness = classifyLiveness(entry.process, table);
    if (processLiveness === "dead") return finding(read, "ended");
    if (processLiveness === "unknown")
      return finding(read, "unknown", { reason: "process_unknown" });
    const row = byPid.get(entry.process.pid) as ProcessRecord;
    claimed.add(row.pid);
    const ownerLiveness = classifyLiveness(entry.owner, table);
    if (ownerLiveness === "alive") return finding(read, "running");
    if (ownerLiveness === "unknown") return finding(read, "unknown", { reason: "owner_unknown" });
    const walk = walkAncestors(row, byPid);
    if (walk.kind === "ok" && walk.ancestors.some((a) => imageMatches(a.image, input.hostImages)))
      return finding(read, "running", { reason: "host_ancestor" });
    const descend = collectDescendants(row, processes);
    if (walk.kind === "unknown" || descend.kind === "unknown")
      return finding(read, "unknown", { reason: "tree_unknown" });
    const tree = [...descend.leavesFirst, row];
    if (
      selfWalk.kind === "unknown" ||
      tree.some((p) => imageMatches(p.image, input.hostImages) || selfSet.has(p.pid))
    )
      return finding(read, "protected");
    for (const p of tree) claimed.add(p.pid);
    return finding(read, "orphan", {
      victims: tree.map((p) => ({ pid: p.pid, startToken: p.startToken, image: p.image })),
    });
  });

  const repoPaths = input.repoPaths.map(normalizePath).filter((p) => p.length > 0);
  const suspects: SuspectFinding[] = [];
  for (const p of processes) {
    if (!imageMatches(p.image, input.suspectImages) || p.commandLine === null) continue;
    if (claimed.has(p.pid) || selfSet.has(p.pid)) continue;
    const command = normalizePath(p.commandLine);
    const matched = input.repoPaths.find((_, i) => command.includes(repoPaths[i] as string));
    if (matched === undefined) continue;
    const walk = walkAncestors(p, byPid);
    if (walk.kind === "unknown") continue;
    if (walk.ancestors.some((a) => imageMatches(a.image, input.hostImages))) continue;
    suspects.push({
      pid: p.pid,
      ppid: p.ppid,
      image: p.image,
      startToken: p.startToken,
      matchedPath: matched,
    });
  }
  return { registered, suspects };
}
