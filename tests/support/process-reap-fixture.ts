// 残ったプロセスの回収 (reap、issue #1459) の oracle が共有する型・fixture・fake port。
// 契約: dev/docs/design/harness/L6-function-design/process-reap.md、oracle は
// dev/docs/test-design/harness/L7-unit/L7-process-reap-test-design.md (§2 の基準の fixture)。
import { expect } from "vitest";
import { importRepoModule } from "./repo-layout.ts";

export interface Identity {
  pid: number;
  startToken: string | null;
}
export interface Proc extends Identity {
  ppid: number;
  startOrder: number | null;
  image: string;
  commandLine: string | null;
}
export type Table = { kind: "ok"; processes: Proc[] } | { kind: "query_failed"; reason: string };
export interface Entry {
  schema: 1;
  entryId: string;
  kind: "snapshot-runner";
  process: { pid: number; startToken: string };
  owner: { pid: number; startToken: string };
  worktree: string;
  createdAt: string;
}
export type ReadResult = { kind: "ok"; entry: Entry } | { kind: "invalid"; reason: string };
export interface RegistryRead {
  file: string;
  result: ReadResult;
}
export interface Registered {
  file: string;
  entryId: string | null;
  kind: string | null;
  status: string;
  reason: string | null;
  victims: Identity[];
}
export interface Plan {
  registered: Registered[];
  suspects: { pid: number; matchedPath: string }[];
}
export interface PlanInput {
  entries: RegistryRead[];
  table: Table;
  self: { pid: number };
  repoPaths: string[];
  hostImages: string[];
  suspectImages: string[];
}
export interface ReapApi {
  parseRegistryEntry(text: string): ReadResult;
  classifyLiveness(recorded: Identity, table: Table): "alive" | "dead" | "unknown";
  planReap(input: PlanInput): Plan;
}
export type TerminateResult =
  | "terminated"
  | "absent"
  | "identity_mismatch"
  | "protected"
  | "failed";
export interface ApplyDeps {
  observeTable(): Table;
  readRegistry(): RegistryRead[];
  terminateIfIdentity(target: Identity, hostImages: string[]): TerminateResult;
  appendAudit(line: Record<string, unknown>): boolean;
  removeEntry(file: string): boolean;
  acquireLock(): "acquired" | "busy";
  releaseLock(): void;
  now(): string;
  selfPid: number;
}
export type ApplyResult =
  | { kind: "busy" }
  | {
      kind: "done";
      plan: Plan;
      applied: {
        entryId: string;
        outcome: "reaped" | "partial" | "skipped" | "archived";
        reason: string | null;
        results: { pid: number; result: TerminateResult }[];
      }[];
    };
export interface ApplyApi {
  applyReap(
    input: {
      platform: NodeJS.Platform;
      repoPaths: string[];
      hostImages: string[];
      suspectImages: string[];
    },
    deps: ApplyDeps,
  ): ApplyResult;
}
export interface RegistryIo {
  mkdir(path: string): void;
  writeFile(path: string, data: string): void;
  rename(from: string, to: string): void;
  unlink(path: string): void;
}
export interface RegistryReadIo {
  readdir(path: string): string[];
  lstat(path: string): { isFile(): boolean; isSymbolicLink(): boolean };
  readFile(path: string): string;
}
export interface RegistryApi {
  readProcessRegistry(registryDir: string, io?: RegistryReadIo): RegistryRead[];
  registerProcess(
    input: {
      kind: "snapshot-runner";
      process: Identity;
      owner: Identity;
      worktree: string;
      registryDir: string;
    },
    io?: RegistryIo,
  ):
    | { kind: "registered"; entryId: string; unregister(): void }
    | { kind: "unavailable"; reason: string };
}
export interface PortApi {
  observeProcessTable(): Table;
  terminateIfIdentity(target: Identity, hostImages: string[]): TerminateResult;
}
export interface CliDeps extends ApplyDeps {
  platform: NodeJS.Platform;
  repoPaths: string[];
  listStaleSlots(): unknown[];
  write(text: string): void;
}
export interface CliApi {
  runReapCommand(options: { apply: boolean; json: boolean }, deps: CliDeps): number;
}

export const reapPath = "src/runtime/process-reap.ts";
export const applyPath = "src/runtime/process-reap-apply.ts";
export const registryPath = "src/runtime/process-registry.ts";
export const portPath = "src/runtime/process-port.ts";
export const cliPath = "src/cli/reap.ts";
export const loadReap = async () => (await importRepoModule(reapPath)) as ReapApi;
export const loadApply = async () => (await importRepoModule(applyPath)) as ApplyApi;
export const loadRegistry = async () => (await importRepoModule(registryPath)) as RegistryApi;
export const loadPort = async () => (await importRepoModule(portPath)) as PortApi;
export const loadCli = async () => (await importRepoModule(cliPath)) as CliApi;

export const REPO = "C:/dev/repo";
// Keep the fake process command's exact path while assembling its runtime-only segment.
const canonicalScriptPath = "scripts/x.ts";
export const HOSTS = ["claude.exe", "codex.exe", "Code.exe"];
export const SUSPECTS = ["node.exe", "npm.cmd", "bash.exe", "sh.exe"];
export const ENTRY_ID = "0b5c3a52-7d1e-4a51-9a3e-2f6f1c1d9e01";
export const FILE = `${ENTRY_ID}.json`;

export function proc(
  pid: number,
  ppid: number,
  startOrder: number | null,
  image = "node.exe",
): Proc {
  return {
    pid,
    ppid,
    startOrder,
    image,
    startToken: `t${pid}-${startOrder}`,
    commandLine: `node ${REPO}/${canonicalScriptPath}`,
  };
}

/** 基準の fixture (test design §2)。 */
export function baseProcs(): Proc[] {
  return [
    proc(10, 1, 100, "codex.exe"),
    proc(20, 10, 200),
    proc(30, 20, 300),
    proc(40, 30, 400),
    proc(50, 40, 500),
    proc(90, 10, 900),
  ];
}
export function entry(overrides: Partial<Entry> = {}): Entry {
  return {
    schema: 1,
    entryId: ENTRY_ID,
    kind: "snapshot-runner",
    process: { pid: 30, startToken: "t30-300" },
    owner: { pid: 20, startToken: "t20-200" },
    worktree: REPO,
    createdAt: "2026-12-02T00:00:00.000Z",
    ...overrides,
  };
}
export function okRead(e: Entry = entry(), file = FILE): RegistryRead {
  return { file, result: { kind: "ok", entry: e } };
}
export function input(processes: Proc[], entries: RegistryRead[] = [okRead()]): PlanInput {
  return {
    entries,
    table: { kind: "ok", processes },
    self: { pid: 90 },
    repoPaths: [REPO],
    hostImages: HOSTS,
    suspectImages: SUSPECTS,
  };
}
export function withoutOwner(): Proc[] {
  return baseProcs().filter((p) => p.pid !== 20);
}
export function replace(procs: Proc[], next: Proc): Proc[] {
  return [...procs.filter((p) => p.pid !== next.pid), next];
}
export function only(plan: Plan): Registered {
  expect(plan.registered).toHaveLength(1);
  return plan.registered[0] as Registered;
}
export const pids = (ids: Identity[]) => ids.map((i) => i.pid);

export interface FakeLog {
  calls: string[];
  audit: Record<string, unknown>[];
  removed: string[];
}
export function fakeDeps(
  tables: Table[],
  reads: RegistryRead[],
  overrides: Partial<ApplyDeps> = {},
): { deps: ApplyDeps; log: FakeLog } {
  const log: FakeLog = { calls: [], audit: [], removed: [] };
  let index = 0;
  const deps: ApplyDeps = {
    observeTable: () => {
      log.calls.push("observeTable");
      const table = tables[Math.min(index, tables.length - 1)] as Table;
      index++;
      return table;
    },
    readRegistry: () => {
      log.calls.push("readRegistry");
      return reads;
    },
    terminateIfIdentity: (target) => {
      log.calls.push(`terminate:${target.pid}`);
      return "terminated";
    },
    appendAudit: (line) => {
      log.calls.push(`audit:${String(line.phase)}`);
      log.audit.push(line);
      return true;
    },
    removeEntry: (file) => {
      log.calls.push(`remove:${file}`);
      log.removed.push(file);
      return true;
    },
    acquireLock: () => {
      log.calls.push("lock");
      return "acquired";
    },
    releaseLock: () => {
      log.calls.push("unlock");
    },
    now: () => "2026-12-02T00:00:00.000Z",
    selfPid: 90,
    ...overrides,
  };
  return { deps, log };
}
export const orphanTable: Table = { kind: "ok", processes: withoutOwner() };
export const afterKill: Table = {
  kind: "ok",
  processes: withoutOwner().filter((p) => ![30, 40, 50].includes(p.pid)),
};
export const applyInput = (platform: NodeJS.Platform = "win32") => ({
  platform,
  repoPaths: [REPO],
  hostImages: HOSTS,
  suspectImages: SUSPECTS,
});
