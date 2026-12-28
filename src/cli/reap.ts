/**
 * `ut-tdd reap` — 残ったプロセスの回収 (issue #1459)。
 * 契約: dev/docs/design/harness/L6-function-design/process-reap.md §7。
 * 既定は報告だけ。停止と記録の整理は `--apply` を明示したときだけ行う。
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Command } from "commander";
import { listStaleSlots, nodeAgentSlotsDeps } from "../runtime/agent-slots.ts";
import { observeProcessTable, terminateIfIdentity } from "../runtime/process-port.ts";
import {
  classifyLiveness,
  DEFAULT_HOST_IMAGES_POSIX,
  DEFAULT_HOST_IMAGES_WIN32,
  DEFAULT_SUSPECT_IMAGES_POSIX,
  DEFAULT_SUSPECT_IMAGES_WIN32,
  type ReapPlan,
  type ReapStatus,
} from "../runtime/process-reap.ts";
import {
  type ApplyReapDeps,
  applyReap,
  planFromDeps,
  type ReapApplyResult,
} from "../runtime/process-reap-apply.ts";
import {
  PROCESS_REGISTRY_REL,
  REAP_AUDIT_REL,
  readProcessRegistry,
} from "../runtime/process-registry.ts";
import { registerWorktreeCommands } from "./worktree-prune.ts";

export interface ReapCommandDeps extends ApplyReapDeps {
  platform: NodeJS.Platform;
  repoPaths: string[];
  hostImages?: string[];
  suspectImages?: string[];
  listStaleSlots(): unknown[];
  write(text: string): void;
}

const STATUSES: ReapStatus[] = ["orphan", "running", "ended", "unknown", "protected", "invalid"];

function counts(plan: ReapPlan): Record<ReapStatus, number> {
  const out = Object.fromEntries(STATUSES.map((s) => [s, 0])) as Record<ReapStatus, number>;
  for (const r of plan.registered) out[r.status]++;
  return out;
}

/** 報告と `--apply` の本体。戻り値は §7 の終了コード。 */
export function runReapCommand(
  options: { apply: boolean; json: boolean },
  deps: ReapCommandDeps,
): number {
  const win = deps.platform === "win32";
  const input = {
    platform: deps.platform,
    repoPaths: deps.repoPaths,
    hostImages: deps.hostImages ?? [
      ...(win ? DEFAULT_HOST_IMAGES_WIN32 : DEFAULT_HOST_IMAGES_POSIX),
    ],
    suspectImages: deps.suspectImages ?? [
      ...(win ? DEFAULT_SUSPECT_IMAGES_WIN32 : DEFAULT_SUSPECT_IMAGES_POSIX),
    ],
  };
  let staleSlots: unknown[] = [];
  try {
    staleSlots = deps.listStaleSlots();
  } catch {
    staleSlots = [];
  }
  let plan: ReapPlan;
  let applied: ReapApplyResult | null = null;
  let code = 0;
  if (options.apply) {
    applied = applyReap(input, deps);
    if (applied.kind === "busy") {
      plan = planFromDeps(input, deps);
      code = 2;
    } else {
      plan = applied.plan;
      code = applied.applied.some((a) => a.outcome === "partial") ? 1 : 0;
    }
  } else {
    plan = planFromDeps(input, deps);
  }
  const summary = counts(plan);
  if (options.json) {
    deps.write(
      `${JSON.stringify(
        {
          registered: { counts: summary, entries: plan.registered },
          suspects: plan.suspects,
          staleSlots,
          ...(applied ? { applied } : {}),
        },
        null,
        2,
      )}\n`,
    );
    return code;
  }
  const lines = [
    `reap: ${options.apply ? "apply" : "report (dry-run)"}`,
    `registered: ${STATUSES.map((s) => `${s}=${summary[s]}`).join(" ")}`,
  ];
  for (const r of plan.registered) {
    const victims = r.victims.map((v) => v.pid).join(",");
    lines.push(
      `  - ${r.status} ${r.entryId ?? r.file}${r.reason ? ` (${r.reason})` : ""}${victims ? ` victims=${victims}` : ""}`,
    );
  }
  lines.push(`suspects (report only, never stopped): ${plan.suspects.length}`);
  for (const s of plan.suspects)
    lines.push(`  - pid=${s.pid} ppid=${s.ppid} ${s.image} path=${s.matchedPath}`);
  lines.push(`stale agent slots: ${staleSlots.length}`);
  if (applied?.kind === "busy") lines.push("apply: reap_busy (another reap holds the lock)");
  if (applied?.kind === "done") {
    for (const a of applied.applied)
      lines.push(`  applied ${a.entryId}: ${a.outcome}${a.reason ? ` (${a.reason})` : ""}`);
  }
  deps.write(`${lines.join("\n")}\n`);
  return code;
}

function git(cwd: string, args: string[]): string | null {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

/** main worktree の root と、全 worktree の path。 */
export function resolveReapRepo(cwd: string): { mainRoot: string; repoPaths: string[] } {
  const common = git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const top = git(cwd, ["rev-parse", "--show-toplevel"]) ?? resolve(cwd);
  const mainRoot = common && /[\\/]\.git$/.test(common) ? dirname(common) : top;
  const listed = git(cwd, ["worktree", "list", "--porcelain"]) ?? "";
  const worktrees = listed
    .split(/\r?\n/)
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length).trim());
  return {
    mainRoot,
    repoPaths: [...new Set([mainRoot, top, ...worktrees].map((p) => resolve(p)))],
  };
}

/** 実 OS の deps。記録・lock・監査は main worktree の `.ut-tdd/state/` だけに置く (I11)。 */
export function nodeReapDeps(mainRoot: string, repoPaths: string[]): ReapCommandDeps {
  const registryDir = join(mainRoot, PROCESS_REGISTRY_REL);
  const lockDir = join(registryDir, "reap.lock");
  const auditPath = join(mainRoot, REAP_AUDIT_REL);
  const selfPid = process.pid;
  const tryCreateLock = (): boolean => {
    try {
      fs.mkdirSync(registryDir, { recursive: true });
      fs.mkdirSync(lockDir);
    } catch {
      return false;
    }
    const table = observeProcessTable();
    const self =
      table.kind === "ok" ? (table.processes.find((p) => p.pid === selfPid) ?? null) : null;
    try {
      fs.writeFileSync(
        join(lockDir, "owner.json"),
        JSON.stringify({ pid: selfPid, startToken: self?.startToken ?? null }),
      );
    } catch {
      // owner が書けない lock は持ち主不明として残り、次の reap は busy になる (安全側)
    }
    return true;
  };
  return {
    platform: process.platform,
    repoPaths,
    selfPid,
    observeTable: () => observeProcessTable(),
    readRegistry: () => readProcessRegistry(registryDir),
    terminateIfIdentity: (target, hosts) => terminateIfIdentity(target, hosts),
    appendAudit: (line) => {
      try {
        fs.mkdirSync(dirname(auditPath), { recursive: true });
        fs.appendFileSync(auditPath, `${JSON.stringify(line)}\n`, "utf8");
        return true;
      } catch {
        return false;
      }
    },
    removeEntry: (file) => {
      const path = join(registryDir, file);
      try {
        if (dirname(path) !== registryDir || !fs.lstatSync(path).isFile()) return false;
        fs.unlinkSync(path);
        return true;
      } catch {
        return false;
      }
    },
    acquireLock: () => {
      if (tryCreateLock()) return "acquired";
      try {
        const owner = JSON.parse(fs.readFileSync(join(lockDir, "owner.json"), "utf8")) as {
          pid?: unknown;
          startToken?: unknown;
        };
        if (typeof owner.pid !== "number" || typeof owner.startToken !== "string") return "busy";
        const liveness = classifyLiveness(
          { pid: owner.pid, startToken: owner.startToken },
          observeProcessTable(),
        );
        if (liveness !== "dead") return "busy";
        fs.unlinkSync(join(lockDir, "owner.json"));
        fs.rmdirSync(lockDir);
      } catch {
        return "busy";
      }
      return tryCreateLock() ? "acquired" : "busy";
    },
    releaseLock: () => {
      try {
        fs.rmSync(join(lockDir, "owner.json"), { force: true });
        fs.rmdirSync(lockDir);
      } catch {
        // 消せない lock は次の reap が持ち主の死を確かめてから回収する
      }
    },
    now: () => new Date().toISOString(),
    listStaleSlots: () => listStaleSlots(nodeAgentSlotsDeps(process.cwd())),
    write: (text) => process.stdout.write(text),
  };
}

/** `ut-tdd reap` の登録。src/cli.ts から呼ぶ。 */
export function registerReapCommands(program: Command): void {
  // 回収系の入口 (`worktree prune`) は cli.ts を太らせずにここから登録する。
  registerWorktreeCommands(program);
  program
    .command("reap")
    .description(
      "report leftover processes recorded by ut-tdd; stop proven orphans only with --apply",
    )
    .option("--apply", "stop proven orphans and archive ended records (Windows only for stopping)")
    .option("--json", "JSON output")
    .action((opts: { apply?: boolean; json?: boolean }) => {
      const { mainRoot, repoPaths } = resolveReapRepo(process.cwd());
      process.exitCode = runReapCommand(
        { apply: Boolean(opts.apply), json: Boolean(opts.json) },
        nodeReapDeps(mainRoot, repoPaths),
      );
    });
}
