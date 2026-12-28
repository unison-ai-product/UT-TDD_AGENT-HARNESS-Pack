/**
 * issue #2470 / #2868: 決定台帳の配置 (L6 poc-merge-admission.md §3)。
 * oracle: `CANDIDATE-U-POCADM-034`〜`039`。git は実物、gh だけを fake にする。
 */
import type { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runPrMerge } from "../src/feedback/review-merge-gate.ts";
import {
  type LedgerRepo,
  ledgerRepo,
  NEW_LEDGER,
  OLD_LEDGER,
} from "./support/placed-ledger-repo.ts";
import {
  ADOPTED,
  gate,
  ghFake,
  issueJson,
  ledger,
  load,
  type Mod,
  row,
} from "./support/poc-admission-fixture.ts";
import { now, seedReview } from "./support/review-merge-gate-fixture.ts";

let repo: LedgerRepo;
beforeEach(() => {
  repo = ledgerRepo();
});
afterEach(() => repo.cleanup());

const OTHER = ledger(row({ poc_adoptions: [{ poc_issue: 99 }] }));

/** git は一時 repo の実物、gh は fake。`intercept` は git の呼び出し 1 件を差し替える。 */
function adapter(input: {
  state?: "open" | "closed";
  body?: string;
  intercept?: (args: readonly string[]) => string | undefined;
}) {
  const gh = ghFake({
    body: input.body ?? "Refs #10",
    issues: {
      10: issueJson(10, input.state ?? "open", ["poc"], ""),
      11: issueJson(11, "open", [], "PoC: #10"),
    },
  });
  return ((file: string, args: string[]) => {
    if (file !== "git") return gh.run(file, args);
    return input.intercept?.(args) ?? repo.read(args);
  }) as unknown as typeof execFileSync;
}
const adopted = () => adapter({ state: "closed", body: "Refs #10 / #11" });

function merge(m: Mod, runGh: typeof execFileSync) {
  const g = gate(() => m.readPocAdmissionFacts(465, runGh));
  try {
    seedReview(g.root, "PASS");
    const r = runPrMerge({ repoRoot: g.root, pr: 465, now: () => now, ports: g.port });
    return { ok: r.ok, reason: r.reason, merges: g.merges.length };
  } finally {
    g.cleanup();
  }
}

function expectDenied(m: Mod, runGh: typeof execFileSync, label: string) {
  expect(() => m.readPocAdmissionFacts(465, runGh), label).toThrow();
  const result = merge(m, runGh);
  expect(result.reason, label).toContain("poc_admission_unavailable:");
  expect(result.merges, label).toBe(0);
}

describe("決定台帳の旧・新の配置 (UTV4-AC-027 (a)(b))", () => {
  it("CANDIDATE-U-POCADM-034: 台帳が旧だけ・新だけのどちらでも読み、同じく DENY", async () => {
    const m = await load();
    for (const path of [OLD_LEDGER, NEW_LEDGER]) {
      repo.main({ [path]: OTHER });
      const facts = m.readPocAdmissionFacts(465, adapter({}));
      expect(facts, path).toMatchObject({ ledgerAbsent: false, ledgerText: OTHER });
      expect(m.evaluatePocMergeAdmission(facts), path).toEqual({
        target: true,
        ok: false,
        reasons: ["poc_adoption_missing", "poc_production_issue_missing"],
      });
      expect(merge(m, adapter({})), path).toMatchObject({ ok: false, merges: 0 });
    }
  });

  it("CANDIDATE-U-POCADM-035: 新 path だけの台帳が採用していれば MERGED", async () => {
    const m = await load();
    repo.main({ [NEW_LEDGER]: ADOPTED });
    const facts = m.readPocAdmissionFacts(465, adopted());
    expect(m.evaluatePocMergeAdmission(facts)).toEqual({ target: true, ok: true, reasons: [] });
    expect(merge(m, adopted())).toMatchObject({ ok: true, merges: 1 });
  });

  it("CANDIDATE-U-POCADM-036: どちらにも無ければ対象外。同名の別の path は数えない", async () => {
    const m = await load();
    repo.main({ "docs/v4-decision-ledger.json": ADOPTED });
    const facts = m.readPocAdmissionFacts(465, adapter({}));
    expect(facts.ledgerAbsent).toBe(true);
    expect(m.evaluatePocMergeAdmission(facts)).toEqual({ target: false, ok: true, reasons: [] });
    expect(merge(m, adapter({}))).toMatchObject({ ok: true, merges: 1 });
  });

  it("CANDIDATE-U-POCADM-037: 両方にあって内容が違えば DENY、同じなら通す", async () => {
    const m = await load();
    for (const [oldText, newText] of [
      [ADOPTED, OTHER],
      [OTHER, ADOPTED],
    ] as const) {
      repo.main({ [OLD_LEDGER]: oldText, [NEW_LEDGER]: newText });
      expect(() => m.readPocAdmissionFacts(465, adopted())).toThrow("ledger_placement_conflict");
      expectDenied(m, adopted(), oldText);
    }
    repo.main({ [OLD_LEDGER]: ADOPTED, [NEW_LEDGER]: ADOPTED });
    expect(merge(m, adopted())).toMatchObject({ ok: true, merges: 1 });
  });

  it("CANDIDATE-U-POCADM-038: ref が無い・blob の読み取りが失敗するときは不在にせず DENY", async () => {
    const m = await load();
    expectDenied(m, adapter({}), "no ref");
    repo.main({ [NEW_LEDGER]: ADOPTED });
    const failing = adapter({
      intercept: (args) => {
        if (args[0] === "cat-file" && args[2] === repo.oid(ADOPTED)) throw new Error("bad object");
        return undefined;
      },
    });
    expectDenied(m, failing, "cat-file");
  });

  it("CANDIDATE-U-POCADM-039: 読めない一覧は不在にせず DENY", async () => {
    const m = await load();
    repo.main({ [OLD_LEDGER]: ADOPTED });
    const oid = repo.oid(ADOPTED);
    const good = `100644 blob ${oid}\t${OLD_LEDGER}\0`;
    const listings = [
      "garbage\0",
      `100644 blob ${oid}\tdocs/other.json\0`,
      `040000 tree ${oid}\t${OLD_LEDGER}\0`,
      `${good}garbage\0`,
      `100644 blob x\t${OLD_LEDGER}\0`,
    ];
    for (const listing of listings) {
      const runGh = adapter({ intercept: (args) => (args[0] === "ls-tree" ? listing : undefined) });
      expectDenied(m, runGh, JSON.stringify(listing));
    }
  });
});
