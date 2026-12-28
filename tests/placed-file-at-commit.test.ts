/**
 * issue #2470 / #2868: 共通 reader の状態と、呼び出し側の判断 (L6 poc-merge-admission.md §3)。
 * oracle: `CANDIDATE-U-POCADM-040`〜`044`。git は実物を使う。
 */
import type { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { prepareReviewPolicy } from "../src/cli/review-policy.ts";
import { runPrMerge } from "../src/feedback/review-merge-gate.ts";
import { type GitCommandPort, SystemGitCommandPort } from "../src/github/git-diff.ts";
import { runPolicyStageACommand } from "../src/github/policy-guard-cli.ts";
import { sha256Hex } from "../src/shared/decision-ledger.ts";
import { readBlobAtCommit, readPlacedFile } from "../src/shared/path-at-commit.ts";
import {
  type LedgerRepo,
  ledgerRepo,
  NEW_LEDGER,
  OLD_LEDGER,
} from "./support/placed-ledger-repo.ts";
import { gate, ghFake, issueJson, load, type Mod } from "./support/poc-admission-fixture.ts";
import { now, seedReview } from "./support/review-merge-gate-fixture.ts";

const POLICY = "docs/governance/harness-policy.md";
const PR = 2700;
const BASE_POLICY = "# Harness Policy\n### HP-001 a\n";
const HEAD_POLICY = `${BASE_POLICY}### HP-002 b\n`;
const rows = (note: string) =>
  JSON.stringify([
    {
      decision_id: "V4D-900",
      status: "active",
      verified: true,
      source: { kind: "issue", issue: 2556, quote: note },
      summary_ja: note,
      policy_changes: [{ path: POLICY, pr: PR, target_digest: sha256Hex(HEAD_POLICY) }],
      poc_adoptions: [{ poc_issue: 10 }],
    },
  ]);
const ONE = rows("one");
const TWO = rows("two");

let repo: LedgerRepo;
beforeEach(() => {
  repo = ledgerRepo();
});
afterEach(() => repo.cleanup());

type Ledgers = { old?: string; new?: string };
const files = (l: Ledgers): Record<string, string> => ({
  ...(l.old === undefined ? {} : { [OLD_LEDGER]: l.old }),
  ...(l.new === undefined ? {} : { [NEW_LEDGER]: l.new }),
});
const failing = (args: readonly string[], text: string | undefined) => {
  if (text !== undefined && args[0] === "cat-file" && args[2] === repo.oid(text))
    throw new Error("blob unreadable");
};

/** git の呼び出しを記録し、`after` で呼び出しが返った後に ref を動かせる PoC の port。 */
function pocPort(input: {
  state?: "open" | "closed";
  fail?: string;
  calls?: (readonly string[])[];
  after?: (args: readonly string[]) => void;
}) {
  const gh = ghFake({
    body: "Refs #10 / #11",
    issues: {
      10: issueJson(10, input.state ?? "closed", ["poc"], ""),
      11: issueJson(11, "open", [], "PoC: #10"),
    },
  });
  return ((file: string, args: string[]) => {
    if (file !== "git") return gh.run(file, args);
    failing(args, input.fail);
    input.calls?.push(args);
    const out = repo.read(args);
    input.after?.(args);
    return out;
  }) as unknown as typeof execFileSync;
}

function merge(m: Mod, runGh: typeof execFileSync) {
  const g = gate(() => m.readPocAdmissionFacts(465, runGh));
  try {
    seedReview(g.root, "PASS");
    const r = runPrMerge({ repoRoot: g.root, pr: 465, now: () => now, ports: g.port });
    return { reason: r.reason, merges: g.merges.length };
  } finally {
    g.cleanup();
  }
}

describe("readPlacedFile (CANDIDATE-U-POCADM-040)", () => {
  const read = (l: Ledgers, path: string, fail?: string) => {
    repo.main(files(l));
    return readPlacedFile(
      (args) => {
        failing(args, fail);
        return repo.read(args);
      },
      "origin/main",
      path,
    );
  };

  it("CANDIDATE-U-POCADM-040: 不在・確定・不一致を、旧新どちらの path を渡しても同じく返す", () => {
    for (const path of [OLD_LEDGER, NEW_LEDGER]) {
      expect(read({}, path)).toEqual({ state: "absent" });
      expect(read({ old: ONE }, path)).toEqual({ state: "found", path: OLD_LEDGER, text: ONE });
      expect(read({ new: ONE }, path)).toEqual({ state: "found", path: NEW_LEDGER, text: ONE });
      expect(read({ old: ONE, new: ONE }, path)).toEqual({ state: "found", path, text: ONE });
      const conflict = read({ old: ONE, new: TWO }, path);
      expect(conflict.state).toBe("conflict");
      expect(conflict.state === "conflict" && [...conflict.paths].sort()).toEqual(
        [OLD_LEDGER, NEW_LEDGER].sort(),
      );
      expect(Object.keys(conflict).sort()).toEqual(["paths", "state"]);
    }
  });

  it("CANDIDATE-U-POCADM-040: 空の本文・commit の不在・blob の読み取り失敗は throw", () => {
    for (const blank of ["", " \n\n"]) {
      for (const l of [
        { old: blank },
        { new: blank },
        { old: blank, new: ONE },
        { old: ONE, new: blank },
      ])
        expect(() => read(l, OLD_LEDGER), JSON.stringify(l)).toThrow();
    }
    expect(() => readPlacedFile(repo.read, "origin/nope", OLD_LEDGER)).toThrow();
    for (const fail of [ONE, TWO])
      expect(() => read({ old: ONE, new: TWO }, OLD_LEDGER, fail)).toThrow();
  });
});

type Expected = "absent" | "found" | "conflict" | "error";

async function stageA(git: GitCommandPort, head: string): Promise<string[]> {
  const lines: string[] = [];
  await runPolicyStageACommand(
    ["--base", "origin/main", "--head", head, "--pr", String(PR), "--pr-head-sha", head, "--json"],
    { git, write: (line) => lines.push(line), status: null },
  );
  const result = JSON.parse(lines.join("\n")) as { findings: { code: string }[] };
  return result.findings.map((f) => f.code);
}

async function expectRow(l: Ledgers, expected: Expected, fail?: string) {
  const label = `${expected} ${JSON.stringify(l).slice(0, 60)} ${fail?.slice(0, 20) ?? ""}`;
  const base = { ...files(l), [POLICY]: BASE_POLICY };
  const main = repo.main(base);
  const head = repo.commit({ ...base, [POLICY]: HEAD_POLICY }, main);
  const system = new SystemGitCommandPort(repo.root);
  const git: GitCommandPort = {
    run(args) {
      failing(args, fail);
      return system.run(args);
    },
  };

  expect(await stageA(git, head), label).toEqual(
    expected === "found" ? [] : ["provenance_rejected"],
  );

  const prepared = prepareReviewPolicy({ git, pr: PR, head });
  expect(prepared.kind, label).toBe(expected === "error" ? "unavailable" : "section");
  if (prepared.kind === "section") {
    const marker = expected === "found" ? '"decision_id": "V4D-900"' : "該当する行なし";
    expect(prepared.context.section, label).toContain(marker);
  }

  const m = await load();
  const runGh = pocPort({ fail });
  if (expected === "absent" || expected === "found") {
    const facts = m.readPocAdmissionFacts(465, runGh);
    expect(facts.ledgerAbsent, label).toBe(expected === "absent");
    expect(m.evaluatePocMergeAdmission(facts), label).toEqual({
      target: expected === "found",
      ok: true,
      reasons: [],
    });
    return;
  }
  const thrown = expected === "conflict" ? "ledger_placement_conflict" : undefined;
  expect(() => m.readPocAdmissionFacts(465, runGh), label).toThrow(thrown);
  const result = merge(m, runGh);
  expect(result.reason, label).toContain("poc_admission_unavailable:");
  expect(result.merges, label).toBe(0);
}

type Row = [string, Ledgers, Expected, string?];
const ROWS: Row[] = [
  ["どちらにも無い", {}, "absent"],
  ["旧だけ", { old: ONE }, "found"],
  ["新だけ", { new: ONE }, "found"],
  ["両方で同じ本文", { old: ONE, new: ONE }, "found"],
  ["両方で違う本文 (採用の行は旧側)", { old: ONE, new: "[]" }, "conflict"],
  ["両方で違う本文 (採用の行は新側)", { old: "[]", new: ONE }, "conflict"],
  ["空", { old: "" }, "error"],
  ["空白だけ", { old: " \n" }, "error"],
  ["旧側だけが空", { old: "", new: ONE }, "error"],
  ["新側だけが空", { old: ONE, new: "" }, "error"],
  ["旧側だけが空白", { old: " \n", new: ONE }, "error"],
  ["新側だけが空白", { old: ONE, new: " \n" }, "error"],
  ["blob の読み取りが失敗", { new: ONE }, "error", ONE],
  ["旧側の読み取りが失敗", { old: "[]", new: ONE }, "error", "[]"],
  ["新側の読み取りが失敗", { old: ONE, new: "[]" }, "error", "[]"],
];

describe("状態ごとの呼び出し側の判断 (CANDIDATE-U-POCADM-041)", () => {
  it.each(ROWS)("CANDIDATE-U-POCADM-041: %s", async (_name, ledgers, expected, fail) => {
    await expectRow(ledgers, expected, fail);
  });
});

describe("取得処理の持ち主 (CANDIDATE-U-POCADM-042)", () => {
  it("CANDIDATE-U-POCADM-042: 呼び出し側は ls-tree を呼ばず、独立照合は共通 reader に依存しない", () => {
    for (const path of [
      "src/github/policy-guard-cli.ts",
      "src/cli/review-policy.ts",
      "src/github/poc-merge-admission.ts",
    ]) {
      const source = readFileSync(path, "utf8");
      expect(source, path).not.toContain('"ls-tree"');
      expect(source, path).toMatch(/from "[./]+\/shared\/path-at-commit\.ts"/);
    }
    const restructure = readdirSync("src/restructure", { recursive: true, encoding: "utf8" });
    for (const name of restructure.filter((n) => n.endsWith(".ts")))
      expect(readFileSync(join("src/restructure", name), "utf8"), name).not.toMatch(
        /from "[^"]*path-at-commit\.ts"/,
      );
  });
});

/** 指定した git の呼び出しが初めて返った直後に、`origin/main` を `next` へ動かす。 */
const moveAfter = (command: string, next: string) => {
  let moved = false;
  return (args: readonly string[]) => {
    if (moved || args[0] !== command) return;
    moved = true;
    repo.setMain(next);
  };
};

describe("一覧と読み取りの間の ref の移動 (CANDIDATE-U-POCADM-043 / 044)", () => {
  it("CANDIDATE-U-POCADM-043: 一覧は 1 回で、旧・新を同時に渡す", async () => {
    const m = await load();
    for (const [first, next] of [
      [{ new: "[]" }, undefined],
      [{ old: "[]", new: "[]" }, undefined],
      [{ new: "[]" }, { old: "[]" }],
      [{ old: "[]" }, { new: "[]" }],
    ] as const) {
      const moved = next === undefined ? undefined : repo.commit(files(next));
      const run = () => {
        repo.main(files(first));
        const calls: (readonly string[])[] = [];
        const after = moved === undefined ? undefined : moveAfter("ls-tree", moved);
        return { calls, runGh: pocPort({ state: "open", calls, after }) };
      };
      const direct = run();
      const facts = m.readPocAdmissionFacts(465, direct.runGh);
      expect(facts.ledgerAbsent).toBe(false);
      expect(m.evaluatePocMergeAdmission(facts).reasons).toContain("poc_adoption_missing");
      const lists = direct.calls.filter((c) => c[0] === "ls-tree");
      expect(lists).toHaveLength(1);
      expect(lists[0]?.slice(lists[0].indexOf("--") + 1).sort()).toEqual(
        [OLD_LEDGER, NEW_LEDGER].sort(),
      );
      expect(merge(m, run().runGh).merges).toBe(0);
    }
  });

  it("CANDIDATE-U-POCADM-044: 本文は一覧が返した object id で読む", async () => {
    const m = await load();
    const run = (first: Ledgers, next: Ledgers) => {
      const moved = repo.commit(files(next));
      repo.main(files(first));
      const calls: (readonly string[])[] = [];
      return { calls, runGh: pocPort({ calls, after: moveAfter("cat-file", moved) }) };
    };
    const oidOnly = (calls: (readonly string[])[]) => {
      for (const call of calls.filter((c) => c[0] === "cat-file"))
        expect([repo.oid(ONE), repo.oid(TWO)]).toContain(call[2]);
    };

    const same = run({ old: ONE, new: ONE }, { old: TWO, new: TWO });
    const facts = m.readPocAdmissionFacts(465, same.runGh);
    expect(facts.ledgerText).toBe(ONE);
    expect(m.evaluatePocMergeAdmission(facts)).toEqual({ target: true, ok: true, reasons: [] });
    oidOnly(same.calls);

    const differ = run({ old: TWO, new: ONE }, { old: TWO, new: TWO });
    expect(() => m.readPocAdmissionFacts(465, differ.runGh)).toThrow("ledger_placement_conflict");
    oidOnly(differ.calls);
    expect(merge(m, run({ old: TWO, new: ONE }, { old: TWO, new: TWO }).runGh).merges).toBe(0);

    const moved = repo.commit(files({ old: TWO }));
    repo.main(files({ old: ONE }));
    const after = moveAfter("ls-tree", moved);
    const text = readBlobAtCommit(
      (args) => {
        const out = repo.read(args);
        after(args);
        return out;
      },
      "origin/main",
      OLD_LEDGER,
    );
    expect(text).toBe(ONE);
  });
});
