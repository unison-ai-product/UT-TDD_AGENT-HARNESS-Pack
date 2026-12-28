import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { prepareReviewPolicy } from "../src/cli/review-policy.ts";
import type { GitCommandPort } from "../src/github/git-diff.ts";
import { runPolicyStageACommand } from "../src/github/policy-guard-cli.ts";
import { DECISION_LEDGER_PATH, sha256Hex } from "../src/github/policy-guard-provenance.ts";
import { createGhPolicyStatusPort } from "../src/github/policy-status-port.ts";
import { dualRootDirs } from "../src/shared/dual-root-docs.ts";

/**
 * 出どころの検査の配線 (UTV4-FR-001、L6 §12)。oracle: CANDIDATE-U-HPG-038 (head の束縛)、
 * CANDIDATE-U-HPG-002 (採用した行を段 B の request へ渡す)。network・LLM・実 git を使わない。
 */
const POLICY = "docs/governance/harness-policy.md";
const BASE = "1".repeat(40);
const MB = "2".repeat(40);
const MERGE = "3".repeat(40);
const PR_HEAD = "4".repeat(40);
const PR = 2700;
const MERGE_TEXT = "# policy (merge commit: base 側の変更を含む)\n";
const PR_HEAD_TEXT = "# policy (PR head)\n### HP-001 x\n";
const SOURCE_QUOTE = "ポリシーを改訂してよい (PO の発話の引用)";

const ledger = (digest: string) =>
  JSON.stringify([
    {
      decision_id: "V4D-900",
      status: "active",
      verified: true,
      source: { kind: "issue", issue: 2556, quote: SOURCE_QUOTE },
      summary_ja: SOURCE_QUOTE,
      policy_changes: [{ path: POLICY, pr: PR, target_digest: digest }],
    },
  ]);

function fakeGit(blobs: Record<string, string>, reads: string[]): GitCommandPort {
  const enc = (value: string) => new TextEncoder().encode(value);
  const listed = new Map<string, string>();
  const oidOf = (spec: string) => createHash("sha1").update(spec).digest("hex");
  return {
    run(args) {
      const last = String(args.at(-1));
      if (args[0] === "rev-parse")
        return enc(`${last.replace(/\^\{commit\}$/u, "").replace("origin/main", BASE)}\n`);
      if (args[0] === "merge-base") return enc(`${MB}\n`);
      if (args[0] === "diff") return enc(`M\0${POLICY}\0`);
      if (args[0] === "ls-tree") {
        const commit = String(args[3]);
        const found = args.slice(args.indexOf("--") + 1).filter((p) => `${commit}:${p}` in blobs);
        for (const p of found) listed.set(oidOf(`${commit}:${p}`), `${commit}:${p}`);
        return enc(found.map((p) => `100644 blob ${oidOf(`${commit}:${p}`)}\t${p}\0`).join(""));
      }
      if (args[0] === "cat-file") {
        const spec = listed.get(last) ?? "";
        reads.push(spec);
        return enc(blobs[spec] ?? "");
      }
      throw new Error(`unexpected git ${args.join(" ")}`);
    },
  };
}

const runStageA = async (digest: string, reads: string[]) => {
  const blobs = {
    [`${MB}:${DECISION_LEDGER_PATH}`]: ledger(digest),
    [`${MB}:${POLICY}`]: "# base\n",
    [`${MERGE}:${POLICY}`]: MERGE_TEXT,
    [`${PR_HEAD}:${POLICY}`]: PR_HEAD_TEXT,
  };
  const lines: string[] = [];
  const code = await runPolicyStageACommand(
    ["--base", BASE, "--head", MERGE, "--pr", String(PR), "--pr-head-sha", PR_HEAD],
    { git: fakeGit(blobs, reads), write: (line) => lines.push(line), status: null },
  );
  return { code, lines };
};

describe("段 A の配線: digest は PR head の blob から取る (CANDIDATE-U-HPG-038)", () => {
  it("--head (merge commit) と --pr-head-sha が異なるとき、PR head の本文の digest と一致する行だけが通る", async () => {
    const reads: string[] = [];
    expect((await runStageA(sha256Hex(PR_HEAD_TEXT), reads)).code).toBe(0);
    expect(reads).toContain(`${PR_HEAD}:${POLICY}`);
    expect((await runStageA(sha256Hex(MERGE_TEXT), [])).code).toBe(1);
  });
});

describe("段 A の配線: baseline を新配置へ移す変更も merge-base の移動元と比べる (#2868)", () => {
  const [OLD, NEW] = dualRootDirs("dev/docs/governance/code-size-baseline.json");
  const run = async (diff: string, blobs: Record<string, string>) => {
    const lines: string[] = [];
    const git = fakeGit(blobs, []);
    const code = await runPolicyStageACommand(
      ["--base", BASE, "--head", MERGE, "--pr", String(PR), "--pr-head-sha", PR_HEAD, "--json"],
      {
        git: {
          run: (args) => (args[0] === "diff" ? new TextEncoder().encode(diff) : git.run(args)),
        },
        write: (line) => lines.push(line),
        status: null,
      },
    );
    const result = JSON.parse(lines.join("\n")) as { findings: { code: string; path?: string }[] };
    return { code, findings: result.findings.map((f) => `${f.code}:${f.path}`) };
  };
  const renamed = `R090\0${OLD}\0${NEW}\0`;
  // 内容が大きく変わり git が rename と見なさない場合。
  const split = `D\0${OLD}\0A\0${NEW}\0`;
  const base = { [`${MB}:${OLD}`]: '{"a":1,"b":2}' };

  it("CANDIDATE-U-HPG-005: 移動と同時の引き上げは failure (rename でも削除と追加でも)", async () => {
    for (const diff of [renamed, split]) {
      const result = await run(diff, { ...base, [`${MERGE}:${NEW}`]: '{"a":9,"b":2}' });
      expect(result).toEqual({ code: 1, findings: [`baseline_raised:${NEW}`] });
    }
  });

  it("CANDIDATE-U-HPG-007: 内容を変えない移動と、減らす移動は引き上げにならない", async () => {
    for (const diff of [renamed, split])
      for (const head of ['{"a":1,"b":2}', '{"a":1}'])
        expect(await run(diff, { ...base, [`${MERGE}:${NEW}`]: head })).toEqual({
          code: 0,
          findings: [],
        });
  });

  it("CANDIDATE-U-HPG-006: 移動元が無い新配置の baseline は許容の新設として failure", async () => {
    const other = "dev/docs/governance/other-baseline.json";
    const result = await run(`R100\0${OLD}\0${other}\0`, {
      ...base,
      [`${MERGE}:${other}`]: '{"a":1,"b":2}',
    });
    expect(result).toEqual({ code: 1, findings: [`baseline_raised:${other}`] });
  });
});

describe("出どころの検査は、旧・新の配置を通じて実際に変わった本文と台帳に束縛する (#2868)", () => {
  const [OLD_POLICY, PLACED_POLICY] = dualRootDirs(POLICY);
  // 定数は再編で新配置の名前に変わる。旧・新の組は定数の今の形によらず決める。
  const [OLD_LEDGER, PLACED_LEDGER] = dualRootDirs(DECISION_LEDGER_PATH);
  const OLD_TEXT = "# policy (旧配置に残る本文)\n";
  const NEW_TEXT = "# policy (新配置の変更後の本文)\n### HP-001 x\n";
  const config = (policyPath: string) => ({ policyPath, idPrefix: "HP" });
  /** 両方の path と、指定した digest を名指しする台帳。 */
  const bothPathsLedger = (digest: string) => {
    const [row] = JSON.parse(ledger(digest)) as { policy_changes: Record<string, unknown>[] }[];
    const change = row?.policy_changes[0];
    return JSON.stringify([
      {
        ...row,
        policy_changes: [
          { ...change, path: OLD_POLICY },
          { ...change, path: PLACED_POLICY },
        ],
      },
    ]);
  };
  const withDiff = (diff: string, blobs: Record<string, string>): GitCommandPort => {
    const git = fakeGit(blobs, []);
    return {
      run: (args) => (args[0] === "diff" ? new TextEncoder().encode(diff) : git.run(args)),
    };
  };
  const stageA = async (policyPath: string, diff: string, blobs: Record<string, string>) => {
    const lines: string[] = [];
    await runPolicyStageACommand(
      [
        ...["--base", BASE, "--head", MERGE, "--pr", String(PR), "--pr-head-sha", PR_HEAD],
        ...["--policy-path", policyPath, "--json"],
      ],
      { git: withDiff(diff, blobs), write: (line) => lines.push(line), status: null },
    );
    const result = JSON.parse(lines.join("\n")) as { findings: { code: string }[] };
    return result.findings.map((f) => f.code);
  };

  it("CANDIDATE-U-HPG-038: 両配置の本文が異なれば、どちらの digest を書いた台帳でも拒否する", async () => {
    for (const policyPath of [OLD_POLICY, PLACED_POLICY])
      for (const digest of [sha256Hex(OLD_TEXT), sha256Hex(NEW_TEXT)])
        expect(
          await stageA(policyPath, `M\0${PLACED_POLICY}\0`, {
            [`${MB}:${OLD_LEDGER}`]: bothPathsLedger(digest),
            [`${PR_HEAD}:${OLD_POLICY}`]: OLD_TEXT,
            [`${PR_HEAD}:${PLACED_POLICY}`]: NEW_TEXT,
          }),
        ).toEqual(["provenance_rejected"]);
  });

  it("CANDIDATE-U-HPG-038: 移動では、移動後の本文の digest と一致する行だけが通る", async () => {
    const move = `R090\0${OLD_POLICY}\0${PLACED_POLICY}\0`;
    for (const [digest, expected] of [
      [sha256Hex(NEW_TEXT), []],
      [sha256Hex(OLD_TEXT), ["provenance_rejected"]],
    ] as const)
      expect(
        await stageA(OLD_POLICY, move, {
          [`${MB}:${OLD_LEDGER}`]: bothPathsLedger(digest),
          [`${PR_HEAD}:${PLACED_POLICY}`]: NEW_TEXT,
        }),
      ).toEqual(expected);
  });

  it("CANDIDATE-U-HPG-002: merge-base の台帳は新配置からも読み、無い・両配置で異なるときは拒否する", async () => {
    const valid = bothPathsLedger(sha256Hex(NEW_TEXT));
    const run = (ledgers: Record<string, string>) =>
      stageA(PLACED_POLICY, `M\0${PLACED_POLICY}\0`, {
        ...ledgers,
        [`${PR_HEAD}:${PLACED_POLICY}`]: NEW_TEXT,
      });
    expect(await run({ [`${MB}:${PLACED_LEDGER}`]: valid })).toEqual([]);
    expect(await run({ [`${MB}:${OLD_LEDGER}`]: valid })).toEqual([]);
    expect(await run({})).toEqual(["provenance_rejected"]);
    // PR 自身が足した台帳 (head 側) は数えない。
    expect(await run({ [`${PR_HEAD}:${PLACED_LEDGER}`]: valid })).toEqual(["provenance_rejected"]);
    expect(
      await run({
        [`${MB}:${PLACED_LEDGER}`]: valid,
        [`${MB}:${OLD_LEDGER}`]: "[]",
      }),
    ).toEqual(["provenance_rejected"]);
  });

  it("CANDIDATE-U-HPG-002: 段 B の request にも、新配置の台帳から採用した同じ行を入れる", () => {
    const prepare = (head: Record<string, string>) => {
      const prepared = prepareReviewPolicy({
        git: withDiff(`M\0${PLACED_POLICY}\0`, {
          [`${MB}:${PLACED_LEDGER}`]: bothPathsLedger(sha256Hex(NEW_TEXT)),
          [`${MB}:${PLACED_POLICY}`]: "# base\n### HP-001 x\n",
          ...head,
        }),
        pr: PR,
        head: PR_HEAD,
        config: config(PLACED_POLICY),
      });
      if (prepared.kind !== "section") throw new Error(`unexpected ${prepared.kind}`);
      return prepared.context.section;
    };
    expect(prepare({ [`${PR_HEAD}:${PLACED_POLICY}`]: NEW_TEXT })).toContain("V4D-900");
    const conflicting = prepare({
      [`${PR_HEAD}:${PLACED_POLICY}`]: NEW_TEXT,
      [`${PR_HEAD}:${OLD_POLICY}`]: OLD_TEXT,
    });
    expect(conflicting).not.toContain("V4D-900");
    expect(conflicting).toContain("該当する行なし");
  });
});

describe("段 B の request に採用した台帳の行を入れる (L6 §12)", () => {
  const prepare = (digest: string) => {
    const blobs = {
      [`${MB}:${DECISION_LEDGER_PATH}`]: ledger(digest),
      [`${MB}:${POLICY}`]: "# base\n### HP-001 x\n",
      [`${PR_HEAD}:${POLICY}`]: PR_HEAD_TEXT,
    };
    return prepareReviewPolicy({ git: fakeGit(blobs, []), pr: PR, head: PR_HEAD });
  };

  it("ポリシー文書だけを変える PR でも、変更の本文と、行の source と summary が同じ節に入る", () => {
    const prepared = prepare(sha256Hex(PR_HEAD_TEXT));
    expect(prepared.kind).toBe("section");
    if (prepared.kind !== "section") return;
    expect(prepared.context.section).toContain(PR_HEAD_TEXT.trim().split("\n")[0]);
    expect(prepared.context.section).toContain(SOURCE_QUOTE);
    expect(prepared.context.section).toContain("V4D-900");
  });

  it("採用できる行が無ければ、行は付かず、その旨が書かれる (行を捏造しない)", () => {
    const prepared = prepare(sha256Hex("別の本文"));
    expect(prepared.kind).toBe("section");
    if (prepared.kind !== "section") return;
    expect(prepared.context.section).toContain("該当する行なし");
    expect(prepared.context.section).not.toContain(SOURCE_QUOTE);
  });
});

/**
 * #2840: 同じ head の最新 status が success なら段 A は pending に戻さない。後発の FLAG / violation (failure / error)、
 * 別 head、status 無しは従来どおり pending。投稿と読み取りの競合は投稿後の調停で review の success を勝たせる。
 */
type Row = { id: number; state: string; context: string; description: string; sha: string };

function statusStore(initial: Row[]) {
  const store = [...initial];
  let nextId = Math.max(0, ...initial.map((r) => r.id)) + 1;
  const entry = (r: Row) => ({
    id: r.id,
    state: r.state,
    description: r.description,
    targetUrl: null,
    createdAt: "",
  });
  const port = {
    async post(input: { sha: string; state: string; description: string; context: string }) {
      store.push({ id: nextId++, ...input });
    },
    async list(sha: string, context: string) {
      return store
        .filter((r) => r.sha === sha && r.context === context)
        .sort((x, y) => y.id - x.id)
        .map(entry);
    },
  };
  return { store, port, push: (r: Omit<Row, "id">) => store.push({ id: nextId++, ...r }) };
}

const stageA = async (status: ReturnType<typeof statusStore>["port"]) => {
  const blobs = {
    [`${MB}:${DECISION_LEDGER_PATH}`]: ledger(sha256Hex(PR_HEAD_TEXT)),
    [`${MB}:${POLICY}`]: "# base\n",
    [`${MERGE}:${POLICY}`]: MERGE_TEXT,
    [`${PR_HEAD}:${POLICY}`]: PR_HEAD_TEXT,
  };
  return runPolicyStageACommand(
    ["--base", BASE, "--head", MERGE, "--pr", String(PR), "--pr-head-sha", PR_HEAD],
    { git: fakeGit(blobs, []), write: () => undefined, status },
  );
};
const row = (state: string, sha = PR_HEAD, description = state): Omit<Row, "id"> => ({
  state,
  context: "harness-policy",
  description,
  sha,
});
const finalStates = (store: Row[], sha = PR_HEAD) =>
  store.filter((r) => r.sha === sha).map((r) => r.state);

describe("段 A は同じ head の review 済み success を pending で上書きしない (CANDIDATE-U-HPG-039)", () => {
  it("最新が success なら再実行しても何も投稿しない (PASS を失わない)", async () => {
    const s = statusStore([{ id: 1, ...row("success", PR_HEAD, "policy 判定 PASS") }]);
    expect(await stageA(s.port)).toBe(0);
    expect(finalStates(s.store)).toEqual(["success"]);
  });

  it.each([
    [
      "failure",
      [
        { id: 1, ...row("success") },
        { id: 2, ...row("failure") },
      ],
    ],
    [
      "error",
      [
        { id: 1, ...row("success") },
        { id: 2, ...row("error") },
      ],
    ],
    ["pending", [{ id: 1, ...row("pending") }]],
    ["none", []],
    ["他 head の success", [{ id: 1, ...row("success", "9".repeat(40)) }]],
  ] as const)("%s なら従来どおり pending を投稿する", async (_name, initial) => {
    const s = statusStore([...initial]);
    expect(await stageA(s.port)).toBe(0);
    expect(finalStates(s.store).at(-1)).toBe("pending");
  });

  it("status を読めないときは pending を投稿する (fail-close)", async () => {
    const s = statusStore([]);
    const port = {
      ...s.port,
      async list(): Promise<never> {
        throw new Error("gh failed");
      },
    };
    expect(await stageA(port)).toBe(0);
    expect(finalStates(s.store)).toEqual(["pending"]);
  });
});

describe("段 A の読み取りと投稿の競合は調停で review の success を勝たせる (CANDIDATE-U-HPG-040)", () => {
  it("GET=pending → review が success → 段 A が pending → 調停で success が最終になる", async () => {
    const s = statusStore([{ id: 1, ...row("pending") }]);
    // 1 回目の読み取りが終わった直後 (投稿前) に review を割り込ませる。
    const original = s.port.list;
    let calls = 0;
    s.port.list = async (sha, context) => {
      const result = await original(sha, context);
      calls += 1;
      if (calls === 1) s.push(row("success", PR_HEAD, "policy 判定 PASS"));
      return result;
    };
    expect(await stageA(s.port)).toBe(0);
    expect(finalStates(s.store)).toEqual(["pending", "success", "pending", "success"]);
    expect(s.store.at(-1)?.description).toBe("policy 判定 PASS");
  });

  it("窓の最新が failure なら success を再投稿しない (violation を保持)", async () => {
    const s = statusStore([{ id: 1, ...row("pending") }]);
    const original = s.port.list;
    let calls = 0;
    s.port.list = async (sha, context) => {
      const result = await original(sha, context);
      calls += 1;
      if (calls === 1) {
        s.push(row("success"));
        s.push(row("failure"));
      }
      return result;
    };
    await stageA(s.port);
    expect(finalStates(s.store).at(-1)).toBe("pending");
  });
});

describe("gh adapter は全ページから harness-policy を読む (CANDIDATE-U-HPG-041)", () => {
  it("success が 2 ページ目にあっても最新として見つける", async () => {
    const other = (id: number) => ({ id, state: "success", context: "ci/other" });
    const page1 = Array.from({ length: 100 }, (_, i) => other(1000 - i));
    const page2 = [
      { id: 7, state: "success", context: "harness-policy", description: "policy 判定 PASS" },
    ];
    const calls: string[] = [];
    const port = createGhPolicyStatusPort("o/r", async (args) => {
      calls.push(String(args.at(-1)));
      return JSON.stringify(String(args.at(-1)).endsWith("page=1") ? page1 : page2);
    });
    const found = await port.list?.(PR_HEAD, "harness-policy");
    expect(found?.[0]).toMatchObject({ id: 7, state: "success" });
    expect(calls).toHaveLength(2);
  });
});
