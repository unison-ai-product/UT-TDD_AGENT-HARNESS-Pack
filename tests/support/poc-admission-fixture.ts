/** issue #2470 の PoC admission test が共有する fixture (fake gh / facts / runPrMerge の port)。 */
import type { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect } from "vitest";
import type { GhPrMergePorts } from "../../src/feedback/review-merge-github.ts";
import { loadIfPresent } from "./human-free-acceptance-fixtures.ts";
import { ports } from "./review-merge-gate-fixture.ts";
import { headSnapshotRoot } from "./workspace-roots.ts";

export type Issue = { number: number; state: "open" | "closed"; labels: string[]; body: string };
export type Facts = {
  headRef: string;
  baseRef: string;
  ledgerText: string;
  ledgerAbsent: boolean;
  linkedIssues: Issue[];
};
export type Decision = { target: boolean; ok: boolean; reasons: string[] };
export type Mod = {
  isPocAdopted: (ledgerText: string, pocIssue: number) => boolean;
  evaluatePocMergeAdmission: (facts: Facts) => Decision;
  readPocAdmissionFacts: (pr: number, runGh: typeof execFileSync) => Facts;
};

const MODULE_PATH = "src/github/poc-merge-admission.ts";
const LOAD_PATH = pathToFileURL(join(headSnapshotRoot(), MODULE_PATH)).href;
export const LEDGER_PATH = "docs/governance/candidates/v4-decision-ledger.json";

export async function load(): Promise<Mod> {
  const mod = await loadIfPresent<Mod>(MODULE_PATH, () => import(LOAD_PATH));
  expect(mod.isPocAdopted).toBeTypeOf("function");
  expect(mod.evaluatePocMergeAdmission).toBeTypeOf("function");
  expect(mod.readPocAdmissionFacts).toBeTypeOf("function");
  return mod as Mod;
}

// ---- fixture ----
export const row = (over: Record<string, unknown> = {}) => ({
  decision_id: "V4D-900",
  source: { kind: "po", ref: "fixture" },
  status: "active",
  verified: true,
  poc_adoptions: [{ poc_issue: 10 }],
  ...over,
});
export const ledger = (...rows: unknown[]) => JSON.stringify(rows);
export const ADOPTED = ledger(row());
export const poc = (number: number, state: "open" | "closed" = "closed", body = ""): Issue => ({
  number,
  state,
  labels: ["poc"],
  body,
});
export const prod = (number: number, body = "PoC: #10"): Issue => ({
  number,
  state: "open",
  labels: [],
  body,
});
export const facts = (over: Partial<Facts> = {}): Facts => ({
  headRef: "feat/x",
  baseRef: "main",
  ledgerText: ADOPTED,
  ledgerAbsent: false,
  linkedIssues: [poc(10), prod(11)],
  ...over,
});

export type Call = [string, ...string[]];
/** fake の一覧が返す object id。 */
export const oidOf = (key: string): string => createHash("sha1").update(key).digest("hex");
export function ghFake(o: {
  head?: string;
  body?: string;
  prError?: string;
  /** git ls-tree の応答。省略時は台帳あり (1 行)。 */
  lsTree?: { out?: string; error?: string };
  issues?: Record<number, Record<string, unknown>>;
  issueError?: Record<number, string>;
  ledgerByRef?: Record<string, string>;
  ledgerError?: string;
}) {
  const calls: Call[] = [];
  const listed = new Map<string, string>();
  const run = (file: string, args: string[]): string => {
    calls.push([file, ...args]);
    if (file === "gh" && args[0] === "pr") {
      if (o.prError) throw new Error(o.prError);
      const headRefName = o.head ?? "feat/x";
      return JSON.stringify({ headRefName, baseRefName: "main", body: o.body ?? "" });
    }
    if (file === "gh" && args[0] === "issue") {
      const n = Number(args[2]);
      if (o.issueError?.[n]) throw new Error(o.issueError[n]);
      return JSON.stringify(o.issues?.[n] ?? {});
    }
    if (file === "git" && args[0] === "ls-tree") {
      if (o.lsTree?.error) throw new Error(o.lsTree.error);
      const ref = args[3] ?? "";
      listed.set(oidOf(ref), ref);
      return o.lsTree?.out ?? `100644 blob ${oidOf(ref)}\t${LEDGER_PATH}\0`;
    }
    if (file === "git" && args[0] === "cat-file") {
      if (o.ledgerError) throw new Error(o.ledgerError);
      return o.ledgerByRef?.[listed.get(args[2] ?? "") ?? ""] ?? "";
    }
    throw new Error(`unexpected call: ${file} ${args.join(" ")}`);
  };
  return { runGh: run as unknown as typeof execFileSync, run, calls };
}
export const refUrl = (kind: "issues" | "pull", number: number) =>
  `https://github.com/example/repo/${kind}/${number}`;
export const issueJson = (number: number, state: string, labels: string[], body: string) => ({
  number,
  state,
  labels: labels.map((name) => ({ name })),
  body,
  url: refUrl("issues", number),
});
/** `gh issue view` は PR 番号にも応答し、url が /pull/<n> になる。 */
export const pullJson = (number: number, state: string, labels: string[], body: string) => ({
  ...issueJson(number, state, labels, body),
  url: refUrl("pull", number),
});

export function gate(admit: () => Facts) {
  const root = mkdtempSync(join(tmpdir(), "ut-tdd-pocadm-"));
  const merges: number[] = [];
  const admissions: number[] = [];
  const port = Object.assign(ports({ merge: () => void merges.push(1) }), {
    readPocAdmissionFacts: (pr: number) => {
      admissions.push(pr);
      return admit();
    },
  }) as GhPrMergePorts;
  return {
    root,
    merges,
    admissions,
    port,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}
