import { execFile } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { Command } from "commander";
import { GH_COMMAND_TIMEOUT_MS, ghCommandEnv } from "../github/gh-command.ts";
import {
  type Catalog,
  collectDeclaredCheckIds,
  type IssueRef,
  type IssueResolver,
  ROADMAP_RELATIVE_PATH,
  runRoadmapCheck,
  runRoadmapStatus,
  type SubIssueSource,
} from "../roadmap/canonical.ts";
import { listDualRootDocPaths, resolveLogicalRootDoc } from "../shared/dual-root-docs.ts";
import { registerRoadmapNextCommand } from "./roadmap-next.ts";

const ACCEPTANCE_LEDGER = "docs/governance/candidates/ut-tdd-concept-v4-acceptance.md";
const STATUS_CACHE = ".ut-tdd/cache/roadmap-status.json";

type GhResult = { ok: boolean; notFound: boolean; stdout: string };

function gh(args: string[]): Promise<GhResult> {
  return new Promise((resolve) => {
    execFile(
      "gh",
      args,
      {
        encoding: "utf8",
        windowsHide: true,
        timeout: GH_COMMAND_TIMEOUT_MS,
        env: ghCommandEnv(process.env),
        maxBuffer: 16 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        const failed = error !== null;
        const code = (error as { code?: unknown } | null)?.code;
        const spawnFailed = failed && typeof code !== "number";
        resolve({
          ok: !failed,
          notFound: failed && !spawnFailed && /HTTP 404|Not Found/i.test(`${stderr}${stdout}`),
          stdout: spawnFailed ? "" : stdout,
        });
      },
    );
  });
}

/** 本番の IssueResolver。PR は `pull_request` key の有無で Issue と区別する。取得不能は unavailable。 */
export function createGhIssueResolver(): IssueResolver {
  return {
    lookup: async (n): Promise<IssueRef> => {
      const r = await gh(["api", `repos/{owner}/{repo}/issues/${n}`]);
      if (r.notFound) return { kind: "not_found" };
      if (!r.ok) return { kind: "unavailable" };
      try {
        const body = JSON.parse(r.stdout) as { pull_request?: unknown; state?: string };
        return {
          kind: body.pull_request ? "pull_request" : "issue",
          state: body.state === "closed" ? "closed" : "open",
        };
      } catch {
        return { kind: "unavailable" };
      }
    },
  };
}

/** 本番の SubIssueSource。GitHub の sub-issue API から子と状態を読む。 */
export function createGhSubIssueSource(): SubIssueSource {
  const known = new Map<number, "open" | "closed">();
  return {
    children: async (n) => {
      const r = await gh([
        "api",
        "--paginate",
        `repos/{owner}/{repo}/issues/${n}/sub_issues?per_page=100`,
        "--jq",
        '.[] | "\\(.number) \\(.state)"',
      ]);
      if (!r.ok) return { kind: "unavailable" };
      const children: number[] = [];
      for (const line of r.stdout.split("\n")) {
        const [num, state] = line.trim().split(" ");
        if (!num) continue;
        children.push(Number(num));
        // 一覧が返す状態を覚え、state() で Issue ごとに gh を呼ばずに済ませる。
        if (state === "open" || state === "closed") known.set(Number(num), state);
      }
      return children;
    },
    state: async (n) => {
      const cached = known.get(n);
      if (cached) return cached;
      const r = await gh(["api", `repos/{owner}/{repo}/issues/${n}`, "--jq", ".state"]);
      const state = r.stdout.trim();
      return r.ok && (state === "open" || state === "closed") ? state : { kind: "unavailable" };
    },
  };
}

/** repo の中にある通常の file か (repo の外を指す path とディレクトリは false)。 */
function isRepoFile(root: string, path: string): boolean {
  const rel = relative(resolve(root), resolve(root, path));
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return false;
  try {
    return statSync(resolve(root, path)).isFile();
  } catch {
    return false;
  }
}

/** repo から catalog を組み立てる (宣言された検査 ID・CLI の command 名・file の有無・npm scripts)。 */
export function buildRepoCatalog(root: string, cliCommands: string[]): Catalog {
  // test-design は旧配置と #2237 の新配置 (dev/docs/...) の両 root を読む。文書 ID で重複を除く。
  const testDesignDocs = listDualRootDocPaths(root, ["docs/test-design"], /\.md$/).map((rel) =>
    join(root, rel),
  );
  const ledger = resolveLogicalRootDoc(root, ACCEPTANCE_LEDGER);
  const docs = [join(root, ledger), ...testDesignDocs]
    .filter((file) => existsSync(file))
    .map((file) => ({ path: file, text: readFileSync(file, "utf8") }));
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    scripts?: Record<string, string>;
  };
  return {
    oracleIds: collectDeclaredCheckIds(docs),
    cliCommands: new Set(cliCommands),
    fileExists: (path) => isRepoFile(root, path),
    npmScripts: new Set(Object.keys(pkg.scripts ?? {})),
  };
}

/** `ut-tdd roadmap check|status` (UTV4-FR-081)。Registered from src/cli.ts. */
export function registerRoadmapCommands(program: Command): void {
  const roadmap = program.command("roadmap").description("ロードマップの正本の検査と現在地");
  const root = () => process.cwd();
  const io = () => ({
    readText: (path: string) =>
      readFileSync(join(root(), resolveLogicalRootDoc(root(), path)), "utf8"),
  });
  const catalog = () =>
    buildRepoCatalog(
      root(),
      program.commands.map((c) => c.name()),
    );

  roadmap
    .command("check")
    .description("正本の静的検査と親 Issue の存在確認 (0/1/3/4)")
    .option("--offline", "親 Issue の照会を省略する (終了符号 4)")
    .option("--json", "JSON output")
    .action(async (opts: { offline?: boolean; json?: boolean }) => {
      const result = await runRoadmapCheck({
        path: ROADMAP_RELATIVE_PATH,
        io: io(),
        catalog: catalog(),
        resolver: createGhIssueResolver(),
        offline: opts.offline === true,
      });
      if (opts.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      else {
        for (const v of result.violations)
          process.stdout.write(`${v.code} ${v.stage ?? "-"} ${v.path}: ${v.detail}\n`);
        const label = {
          0: "ok",
          1: "violations",
          3: "unverifiable",
          4: "offline (parents unverified)",
        };
        process.stdout.write(`roadmap check: ${label[result.exitCode]}\n`);
      }
      process.exitCode = result.exitCode;
    });

  registerRoadmapNextCommand(roadmap, { io, catalog, root });

  roadmap
    .command("status")
    .description("現在地 (commit しない。取得に失敗したら保存結果を stale で出す)")
    .option("--json", "JSON output")
    .action(async (opts: { json?: boolean }) => {
      const result = await runRoadmapStatus({
        path: ROADMAP_RELATIVE_PATH,
        io: io(),
        catalog: catalog(),
        source: createGhSubIssueSource(),
        cachePath: join(root(), STATUS_CACHE),
        now: () => new Date(),
      });
      if (opts.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      else {
        const o = result.output;
        process.stdout.write(
          `roadmap status: snapshot=${o.snapshot ?? "-"} stale=${String(o.stale)} fetchedAt=${o.fetchedAt ?? "-"}\n`,
        );
        const cond = (list: unknown[]) =>
          (list as { kind: string; id?: string; argv?: string[] }[])
            .map((c) => (c.kind === "oracle" ? c.id : (c.argv ?? []).join(" ")))
            .join(", ") || "-";
        for (const s of o.stages)
          process.stdout.write(
            `${s.id} parent=#${s.parent_issue} lane=${s.lane} open=${s.open ?? "?"} closed=${s.closed ?? "?"}\n` +
              `  depends_on=${(s.depends_on ?? []).join(", ") || "-"}${s.start_after === undefined ? "" : ` start_after=${s.start_after.join(", ") || "-"}`} entry=${cond(s.entry ?? [])} exit=${cond(s.exit ?? [])}\n`,
          );
        for (const v of result.violations ?? [])
          process.stdout.write(`${v.code} ${v.stage ?? "-"} ${v.path}: ${v.detail}\n`);
      }
      process.exitCode = result.exitCode;
    });
}
