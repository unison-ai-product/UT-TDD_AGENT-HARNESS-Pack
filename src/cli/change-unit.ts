import { readFileSync } from "node:fs";
import type { Command } from "commander";
import {
  attachImpactBlock,
  evaluateChangeClosure,
  expectedImpactIds,
  parseImpactBlock,
  renderImpactBlock,
} from "../change/change-unit.ts";
import { findResidualChangeDocs } from "../change/residual-docs.ts";
import { runGh } from "../github/gh-command.ts";
import { SystemGitCommandPort } from "../github/git-diff.ts";
import { defaultHarnessDbPath, openHarnessDb } from "../state-db/index.ts";
import { migrate } from "../state-db/migration.ts";
import { analyzeTraceImpact } from "../trace/impact.ts";

async function readBody(opts: { issue?: string; bodyFile?: string }): Promise<string> {
  if (opts.bodyFile) return readFileSync(opts.bodyFile, "utf8");
  if (!opts.issue) throw new Error("--issue or --body-file is required");
  const out = await runGh(["issue", "view", opts.issue, "--json", "body", "-q", ".body"]);
  return out.replace(/\r?\n$/, "");
}

/** 要件変更の単位 (`ut-tdd change ...`、#2483)。src/cli.ts から登録する。 */
export function registerChangeUnitCommands(program: Command): void {
  const change = program.command("change").description("requirement change unit (Issue) impact");
  change
    .command("attach")
    .description("attach the trace impact list of a spec id to an Issue body")
    .requiredOption("--id <id>", "changed spec id")
    .option("--issue <n>", "GitHub Issue number")
    .option("--body-file <path>", "read body from a file and print the result instead of writing")
    .action(async (opts: { id: string; issue?: string; bodyFile?: string }) => {
      const db = openHarnessDb(defaultHarnessDbPath(process.cwd()), { repoRoot: process.cwd() });
      try {
        migrate(db);
        const result = analyzeTraceImpact(db, opts.id);
        if (!result.ok) {
          for (const f of result.findings) process.stderr.write(`[${f.severity}] ${f.code}\n`);
          process.exitCode = 1;
          return;
        }
        const body = await readBody(opts);
        const prior = parseImpactBlock(body);
        if (prior === "malformed") {
          process.stderr.write("malformed-block\n");
          process.exitCode = 1;
          return;
        }
        const next = attachImpactBlock(body, renderImpactBlock(result, prior));
        if (opts.bodyFile || !opts.issue) process.stdout.write(next);
        else await runGh(["issue", "edit", opts.issue, "--body-file", "-"], next);
      } finally {
        db.close();
      }
    });
  change
    .command("check")
    .description("fail unless the impact list matches trace and every item is handled")
    .requiredOption("--issue <n>", "GitHub Issue number")
    .option("--body-file <path>", "read body from a file")
    .option("--base <ref>", "base ref of the change unit's diff", "origin/main")
    .action(async (opts: { issue: string; bodyFile?: string; base: string }) => {
      let body: string;
      try {
        body = await readBody(opts);
      } catch (error) {
        // gh の取得失敗は判定ではない。判定失敗 (exit 1) と区別するため exit 2 と理由コードを返す (#2608)。
        if (opts.bodyFile) throw error;
        process.stderr.write("gh-unavailable\n");
        process.exitCode = 2;
        return;
      }
      const parsed = parseImpactBlock(body);
      const root = typeof parsed === "object" ? parsed.root : "";
      const db = openHarnessDb(defaultHarnessDbPath(process.cwd()), { repoRoot: process.cwd() });
      let expectedIds: string[] | undefined;
      try {
        migrate(db);
        expectedIds = root ? expectedImpactIds(analyzeTraceImpact(db, root)) : undefined;
      } finally {
        db.close();
      }
      const residualDocs = findResidualChangeDocs(changedFiles(opts.base));
      const verdict = evaluateChangeClosure(body, { expectedIds, residualDocs });
      for (const f of verdict.findings) {
        process.stderr.write(`${f.code}${f.specId ? `: ${f.specId}` : ""}\n`);
      }
      process.exitCode = verdict.ok ? 0 : 1;
    });
}

/** 変更の単位の diff (merge-base..HEAD の追加・変更 file)。解決できなければ undefined。 */
function changedFiles(base: string): string[] | undefined {
  try {
    const git = new SystemGitCommandPort(process.cwd());
    const text = (a: readonly string[]) => Buffer.from(git.run(a)).toString("utf8");
    const mergeBase = text(["merge-base", base, "HEAD"]).trim();
    const out = text(["diff", "--name-only", "-z", "--diff-filter=AMR", `${mergeBase}..HEAD`]);
    return out.split("\0").filter((p) => p !== "");
  } catch {
    return undefined;
  }
}
