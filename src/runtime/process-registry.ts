/**
 * 残ったプロセスの回収 (reap) の記録 (registry) の読み書き (issue #1459)。
 * 契約: dev/docs/design/harness/L6-function-design/process-reap.md §3。
 * 記録は main worktree の `.ut-tdd/state/process-registry/` に 1 プロセス 1 ファイルで置く。
 */
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { join } from "node:path";
import {
  type ProcessIdentity,
  parseRegistryEntry,
  type RegistryEntry,
  type RegistryKind,
  type RegistryRead,
} from "./process-reap.ts";

export const PROCESS_REGISTRY_REL = join(".ut-tdd", "state", "process-registry");
export const REAP_AUDIT_REL = join(".ut-tdd", "state", "reap-audit.jsonl");
const ENTRY_FILE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/;

export interface RegistryIo {
  mkdir(path: string): void;
  writeFile(path: string, data: string): void;
  rename(from: string, to: string): void;
  unlink(path: string): void;
}

const nodeRegistryIo: RegistryIo = {
  mkdir: (path) => fs.mkdirSync(path, { recursive: true }),
  writeFile: (path, data) => fs.writeFileSync(path, data, { encoding: "utf8", flag: "wx" }),
  rename: (from, to) => fs.renameSync(from, to),
  unlink: (path) => fs.unlinkSync(path),
};

export function processRegistryDir(mainRoot: string): string {
  return join(mainRoot, PROCESS_REGISTRY_REL);
}

export type RegisterResult =
  | { kind: "registered"; entryId: string; unregister(): void }
  | { kind: "unavailable"; reason: string };

/** launcher がプロセスを記録する (§3.3)。失敗しても投げない。 */
export function registerProcess(
  input: {
    kind: RegistryKind;
    process: ProcessIdentity;
    owner: ProcessIdentity;
    worktree: string;
    registryDir: string;
  },
  io: RegistryIo = nodeRegistryIo,
): RegisterResult {
  const { process: proc, owner } = input;
  if (!proc.startToken || !owner.startToken) return { kind: "unavailable", reason: "identity" };
  const entryId = randomUUID();
  const entry: RegistryEntry = {
    schema: 1,
    entryId,
    kind: input.kind,
    process: { pid: proc.pid, startToken: proc.startToken },
    owner: { pid: owner.pid, startToken: owner.startToken },
    worktree: input.worktree,
    createdAt: new Date().toISOString(),
  };
  const final = join(input.registryDir, `${entryId}.json`);
  const tmp = `${final}.tmp-${process.pid}`;
  try {
    io.mkdir(input.registryDir);
    io.writeFile(tmp, `${JSON.stringify(entry, null, 2)}\n`);
    io.rename(tmp, final);
  } catch (error) {
    try {
      io.unlink(tmp);
    } catch {
      // 一時ファイルが無い、または消せない。記録が無いだけで誤停止は起きない。
    }
    return { kind: "unavailable", reason: error instanceof Error ? error.message : String(error) };
  }
  return {
    kind: "registered",
    entryId,
    unregister: () => {
      try {
        io.unlink(final);
      } catch {
        // ENOENT を含め、消せなくても投げない (§3.3)
      }
    },
  };
}

export interface RegistryReadIo {
  readdir(path: string): string[];
  lstat(path: string): { isFile(): boolean; isSymbolicLink(): boolean };
  readFile(path: string): string;
}

const nodeRegistryReadIo: RegistryReadIo = {
  readdir: (path) => fs.readdirSync(path),
  lstat: (path) => fs.lstatSync(path),
  readFile: (path) => fs.readFileSync(path, "utf8"),
};

/**
 * 記録の一覧を読む (§3.3)。通常のファイルで名前が `<uuid>.json`、中身の entryId が名前と一致するものだけを ok にする。
 * リンクの判定は必ず io.lstat で行い、リンクを辿らない。
 */
export function readProcessRegistry(
  registryDir: string,
  io: RegistryReadIo = nodeRegistryReadIo,
): RegistryRead[] {
  let names: string[];
  try {
    names = io.readdir(registryDir);
  } catch {
    return [];
  }
  const reads: RegistryRead[] = [];
  for (const name of [...names].sort()) {
    if (name === "reap.lock" || /\.tmp-\d+$/.test(name)) continue;
    const path = join(registryDir, name);
    if (!ENTRY_FILE.test(name)) {
      reads.push({ file: name, result: { kind: "invalid", reason: "name" } });
      continue;
    }
    try {
      const stat = io.lstat(path);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        reads.push({ file: name, result: { kind: "invalid", reason: "not_regular_file" } });
        continue;
      }
      const result = parseRegistryEntry(io.readFile(path));
      if (result.kind === "ok" && `${result.entry.entryId}.json` !== name) {
        reads.push({ file: name, result: { kind: "invalid", reason: "entryId_mismatch" } });
        continue;
      }
      reads.push({ file: name, result });
    } catch {
      reads.push({ file: name, result: { kind: "invalid", reason: "unreadable" } });
    }
  }
  return reads;
}
