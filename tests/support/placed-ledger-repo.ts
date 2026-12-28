/**
 * 決定台帳の配置 (L6 poc-merge-admission.md §3) の test が使う一時の git repo。
 * 作業木を使わず `git fast-import` 1 回で commit を作り、`origin/main` を差し替える。
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DECISION_LEDGER_PATH } from "../../src/shared/decision-ledger.ts";
import { dualRootPlacements } from "../../src/shared/dual-root-docs.ts";
import type { GitRead } from "../../src/shared/path-at-commit.ts";

export const [OLD_LEDGER = "", NEW_LEDGER = ""] = [
  ...dualRootPlacements(DECISION_LEDGER_PATH),
].sort((a, b) => Number(a.startsWith("dev/")) - Number(b.startsWith("dev/")));

const IDENTITY = "committer fixture <fixture@example.invalid> 0 +0000";

/** `ref` に files だけを持つ commit を 1 つ作り、object id を出力させる fast-import の入力。 */
function commitStream(ref: string, files: Record<string, string>, parent?: string): string {
  const entries = Object.entries(files).map(
    ([path, text]) => `M 100644 inline ${path}\ndata ${Buffer.byteLength(text)}\n${text}\n`,
  );
  const from = parent === undefined ? "" : `from ${parent}\n`;
  return `commit ${ref}\nmark :1\n${IDENTITY}\ndata 0\n${from}deleteall\n${entries.join("")}\nget-mark :1\n`;
}

export function ledgerRepo() {
  const root = mkdtempSync(join(tmpdir(), "ut-tdd-placed-"));
  const git = (args: readonly string[], input?: string): string =>
    execFileSync("git", ["-C", root, ...args], {
      encoding: "utf8",
      windowsHide: true,
      ...(input === undefined ? {} : { input }),
    });
  git(["init", "-q"]);
  const build = (ref: string, files: Record<string, string>, parent?: string): string =>
    git(["fast-import", "--quiet", "--force"], commitStream(ref, files, parent)).trim();
  return {
    root,
    commit: (files: Record<string, string>, parent?: string): string =>
      build("refs/fixture/commit", files, parent),
    setMain: (sha: string): void => {
      git(["update-ref", "refs/remotes/origin/main", sha]);
    },
    /** `origin/main` を files だけを持つ commit にする。 */
    main: (files: Record<string, string>): string => build("refs/remotes/origin/main", files),
    read: ((args) => git(args)) as GitRead,
    /** git の blob の object id (sha1)。git を起動せずに求める。 */
    oid: (text: string): string =>
      createHash("sha1")
        .update(`blob ${Buffer.byteLength(text)}\0${text}`)
        .digest("hex"),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

export type LedgerRepo = ReturnType<typeof ledgerRepo>;
