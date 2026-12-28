import { afterEach, describe, expect, it } from "vitest";
import { prepareReviewPolicy } from "../src/cli/review-policy.ts";
import type { RestructureMovePin } from "../src/github/design-protection-restructure-move.ts";
import { SystemGitCommandPort } from "../src/github/git-diff.ts";
import { projectBaselineMoves, readProvenMoves } from "../src/github/policy-guard-moves.ts";
import {
  DIR_TEST,
  json,
  LEDGER,
  MOVED_TEST,
  type MoveRepo,
  type MoveScenario,
  makePolicyMoveRepo,
  moved,
  OWNER_BASELINE,
  ownerBaseline,
  POLICY,
  POLICY_BASE,
  POLICY_HEAD,
  PR,
  policyRow,
  RULES,
  SIZE_BASELINE,
  STILL,
  sizeBaseline,
  stageA,
  TARGET_PATHS,
  UNCHANGED_LINE,
  UNMOVED,
} from "./support/policy-guard-move-fixture.ts";

/**
 * 再編の移動 PR で、改名だけを同じ entry として比べ、許容量の増加とポリシー文書の改変は止める (#2868)。
 * 契約: harness-policy-guard.md §5「再編の移動」、§6、§12。oracle: CANDIDATE-U-HPG-042〜052。
 */
const repos: MoveRepo[] = [];
const make = (scenario?: MoveScenario): MoveRepo => {
  const repo = makePolicyMoveRepo(scenario);
  repos.push(repo);
  return repo;
};
afterEach(() => {
  for (const repo of repos.splice(0)) repo.dispose();
});

const NEW_SIZE = moved(SIZE_BASELINE);
const HEAD_SIZES = { [moved(MOVED_TEST)]: 10, [moved(DIR_TEST)]: 20, [UNMOVED]: 30 };
const provenMoves = (repo: MoveRepo, pin: RestructureMovePin | null = repo.pin) =>
  readProvenMoves(
    new SystemGitCommandPort(repo.root),
    { mergeBase: repo.base, head: repo.head },
    pin,
  );

describe("移動表どおりの改名は引き上げに数えない (CANDIDATE-U-HPG-042)", () => {
  it("key と文字列値の path だけが新しい名前に変わる → finding なし。pin が null なら HP-002", async () => {
    const repo = make();
    expect(await stageA(repo)).toEqual({ code: 0, ids: [], findings: [] });
    const unpinned = await stageA(repo, null);
    expect(unpinned.code).toBe(1);
    expect(unpinned.ids).toEqual(["HP-002"]);
    expect(new Set(unpinned.findings.map((finding) => finding.path))).toEqual(
      new Set([NEW_SIZE, moved(OWNER_BASELINE)]),
    );
  });
});

describe("移動に見せかけた許容量の増加は止める (CANDIDATE-U-HPG-043)", () => {
  it.each([
    ["数値を 1 増やす", { ...HEAD_SIZES, [moved(MOVED_TEST)]: 11 }],
    ["新しい entry を足す", { ...HEAD_SIZES, "src/new.ts": 1 }],
    [
      "1 件消して別の 1 件を足す",
      { [moved(MOVED_TEST)]: 10, [moved(DIR_TEST)]: 20, "src/other.ts": 30 },
    ],
    ["旧 path の entry を残す", { ...HEAD_SIZES, [MOVED_TEST]: 10 }],
  ])("%s → HP-002", async (_name, sizes) => {
    const result = await stageA(make({ head: { [NEW_SIZE]: sizeBaseline(sizes) } }));
    expect(result.code).toBe(1);
    expect(result.ids).toEqual(["HP-002"]);
    expect(result.findings.map((finding) => finding.path)).toEqual([NEW_SIZE]);
  });
});

describe("移動表に無い rename は証拠にしない (CANDIDATE-U-HPG-044)", () => {
  it("移動表に行の無い file の改名は、内容が同じでも HP-002", async () => {
    const result = await stageA(
      make({
        head: {
          [UNMOVED]: null,
          "dev/src/c.ts": "c\n",
          [NEW_SIZE]: sizeBaseline({
            [moved(MOVED_TEST)]: 10,
            [moved(DIR_TEST)]: 20,
            "dev/src/c.ts": 30,
          }),
        },
      }),
    );
    expect(result.ids).toEqual(["HP-002"]);
  });

  it("移動先が移動表と違う名前でも HP-002", async () => {
    const elsewhere = "dev/tests/renamed.test.ts";
    const result = await stageA(
      make({
        head: {
          [moved(MOVED_TEST)]: null,
          [elsewhere]: "a\n",
          [NEW_SIZE]: sizeBaseline({ [elsewhere]: 10, [moved(DIR_TEST)]: 20, [UNMOVED]: 30 }),
        },
      }),
    );
    expect(result.ids).toEqual(["HP-002"]);
  });
});

describe("証明は merge-base に固定する (CANDIDATE-U-HPG-045)", () => {
  const RP = "docs/design/harness/L4-basic-design/repository-placement.md";
  const L6 = "docs/design/harness/L6-function-design/design-protection-restructure-move.md";
  const PIN = "src/github/design-protection.ts";
  const TABLE = "docs/governance/candidates/v4-roadmap/migration/issue9999-move-table-fixture.json";

  it("merge-base に全部そろえば、実際に動いた組だけを返す", () => {
    const pairs = [...provenMoves(make())].sort();
    expect(pairs).toEqual(
      [OWNER_BASELINE, SIZE_BASELINE, POLICY, RULES, MOVED_TEST, DIR_TEST]
        .map((path) => [path, moved(path)])
        .sort(),
    );
  });

  it.each([
    ["移動表", { [TABLE]: null }],
    ["pin の定数", { [PIN]: "export const RESTRUCTURE_MOVE_PIN: Pin | null = null;\n" }],
    ["許可した pin の一覧", { [L6]: "# 一覧なし\n" }],
    ["RP の行", { [RP]: "# 行なし\n" }],
  ])("%s が head にだけ有る → 空で、HP-002", async (_name, base) => {
    const repo = make({ base });
    expect(provenMoves(repo).size).toBe(0);
    expect((await stageA(repo)).ids).toContain("HP-002");
  });

  it("移動表の digest が pin と違う、または pin が null → 空", () => {
    const repo = make();
    expect(provenMoves(repo, { ...repo.pin, moveTableSha256: "0".repeat(64) }).size).toBe(0);
    expect(provenMoves(repo, null).size).toBe(0);
  });
});

describe("1 対 1 で動いた組だけを写す (CANDIDATE-U-HPG-046)", () => {
  it.each([
    ["旧 path が head に残る (copy)", { head: { [MOVED_TEST]: "a\n" } }],
    ["新 path が head に無い (削除)", { head: { [moved(MOVED_TEST)]: null } }],
    ["新 path が merge-base に既に有る", { base: { [moved(MOVED_TEST)]: "a\n" } }],
    ["この PR では動いていない", { head: { [MOVED_TEST]: "a\n", [moved(MOVED_TEST)]: null } }],
  ] as [string, MoveScenario][])("%s → その組だけが外れ、HP-002", async (_name, scenario) => {
    const repo = make(scenario);
    const moves = provenMoves(repo);
    expect(moves.has(MOVED_TEST)).toBe(false);
    expect(moves.get(DIR_TEST)).toBe(moved(DIR_TEST));
    const result = await stageA(repo);
    expect(result.ids).toEqual(["HP-002"]);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.detail).toContain(moved(MOVED_TEST));
  });
});

describe("写すのは完全一致だけ (CANDIDATE-U-HPG-047)", () => {
  const moves = new Map([
    ["tests/a.ts", "dev/tests/a.ts"],
    ["tests/b.ts", "dev/tests/b.ts"],
  ]);
  const project = (value: unknown, by: ReadonlyMap<string, string> = moves) =>
    JSON.parse(projectBaselineMoves(JSON.stringify(value), by)) as unknown;

  it("key と文字列値を写し、数値・真偽値・部分一致・dir・glob は変えない", () => {
    expect(
      project({
        "tests/a.ts": 1,
        "x/tests/a.ts": 2,
        "tests/a.ts#L1": true,
        tests: ["tests/b.ts", "tests/*.ts", "tests", null],
      }),
    ).toEqual({
      "dev/tests/a.ts": 1,
      "x/tests/a.ts": 2,
      "tests/a.ts#L1": true,
      tests: ["dev/tests/b.ts", "tests/*.ts", "tests", null],
    });
  });

  it.each([
    ["key", { "tests/a.ts": 1, "dev/tests/a.ts": 2, "tests/b.ts": 3 }],
    ["文字列値", { files: ["tests/a.ts", "tests/b.ts"], other: { x: "dev/tests/a.ts" } }],
  ])("移動先の名前が既に %s に有れば、1 件も写さない", (_name, value) => {
    expect(project(value)).toEqual(value);
  });

  it("moves の順序に依らず、JSON でない本文と空の moves はそのまま返す", () => {
    const value = { "tests/a.ts": 1, "tests/b.ts": 2 };
    expect(project(value, new Map([...moves].reverse()))).toEqual(project(value));
    expect(projectBaselineMoves("{", moves)).toBe("{");
    expect(projectBaselineMoves('{"tests/a.ts":1}', new Map())).toBe('{"tests/a.ts":1}');
  });
});

describe("移動だけを理由にポリシー文書の改変を通さない (CANDIDATE-U-HPG-048)", () => {
  it.each([
    ["本文が行の digest と一致する", {}, []],
    [
      "参照の書き換えに加えて 1 字変える",
      { head: { [moved(POLICY)]: `${POLICY_HEAD}x` } },
      ["HP-008"],
    ],
    ["行が無い", { ledger: [] }, ["HP-008"]],
  ] as [string, MoveScenario, string[]][])("%s", async (_name, scenario, ids) => {
    expect((await stageA(make(scenario))).ids).toEqual(ids);
  });
});

describe("一括移動の行は、変わる対象 path をすべて名指しする (CANDIDATE-U-HPG-049)", () => {
  it.each([
    ["移動する文書の旧 path", RULES],
    ["移動する文書の新 path", moved(RULES)],
    ["移動しない CLAUDE.md", "CLAUDE.md"],
  ])("%s が欠ける → HP-008", async (_name, missing) => {
    const ledger = [policyRow(TARGET_PATHS.filter((path) => path !== missing))];
    expect((await stageA(make({ ledger }))).ids).toEqual(["HP-008"]);
  });

  it("全 path を 2 つの行に分ける → HP-008", async () => {
    const half = Math.ceil(TARGET_PATHS.length / 2);
    const ledger = [
      policyRow([...new Set([POLICY, ...TARGET_PATHS.slice(0, half)])]),
      policyRow([...new Set([POLICY, ...TARGET_PATHS.slice(half)])], { decision_id: "V4D-901" }),
    ];
    expect((await stageA(make({ ledger }))).ids).toEqual(["HP-008"]);
  });

  it("余分な path が有るだけなら通る", async () => {
    const ledger = [policyRow([...TARGET_PATHS, "docs/governance/extra.md"])];
    expect((await stageA(make({ ledger }))).ids).toEqual([]);
  });
});

describe("使えない行 (CANDIDATE-U-HPG-050)", () => {
  it.each([
    ["別の PR 番号", { ledger: [policyRow(TARGET_PATHS, {}, PR + 1)] }],
    ["superseded", { ledger: [policyRow(TARGET_PATHS, { status: "superseded" })] }],
    ["verified: false", { ledger: [policyRow(TARGET_PATHS, { verified: false })] }],
    [
      "head の台帳にだけ有る",
      { ledger: [], head: { [LEDGER]: json([policyRow([...TARGET_PATHS, LEDGER])]) } },
    ],
  ] as [string, MoveScenario][])("%s → HP-008", async (_name, scenario) => {
    expect((await stageA(make(scenario))).ids).toEqual(["HP-008"]);
  });
});

describe("段 B の request", () => {
  const section = (repo: MoveRepo, pin: RestructureMovePin | null = repo.pin): string => {
    const prepared = prepareReviewPolicy({
      git: new SystemGitCommandPort(repo.root),
      pr: PR,
      head: repo.head,
      pin,
    });
    if (prepared.kind !== "section") throw new Error(JSON.stringify(prepared));
    return prepared.context.section;
  };
  const pair = (path: string) => `### 移動した対象 path: ${path} → ${moved(path)}`;
  const full = (path: string) => `### 変更された対象 path: ${path}`;

  it("移動した対象は、組と変わった行だけが入る (CANDIDATE-U-HPG-051)", () => {
    const text = section(make());
    for (const path of [RULES, SIZE_BASELINE, OWNER_BASELINE]) expect(text).toContain(pair(path));
    for (const line of ["-参照: docs/y", "+参照: dev/docs/y", "-参照: docs/z", "+参照: dev/docs/z"])
      expect(text).toContain(`\n${line}\n`);
    expect(text).not.toContain(UNCHANGED_LINE);
  });

  it("差分が空の移動も組が載る (CANDIDATE-U-HPG-051)", () => {
    const same = ownerBaseline([UNMOVED]);
    const text = section(
      make({ base: { [OWNER_BASELINE]: same }, head: { [moved(OWNER_BASELINE)]: same } }),
    );
    expect(text).toContain(`${pair(OWNER_BASELINE)}\n本文の変更なし`);
  });

  it("ポリシー文書と、移動の証明が無い対象は全文が入る (CANDIDATE-U-HPG-052)", () => {
    const renamed = "dev/docs/governance/still.md";
    const text = section(make({ head: { [STILL]: null, [renamed]: "# still\n" } }));
    expect(text).toContain(`${full(moved(POLICY))}\n\`\`\`text\n${POLICY_HEAD}`);
    expect(text).toContain(`${full("CLAUDE.md")}\n\`\`\`text\ndev/docs/governance\n`);
    expect(text).toContain(`${full(renamed)}\n\`\`\`text\n# still\n`);
    expect(text).toContain(POLICY_BASE);
  });

  it("pin が null なら全件が全文 (CANDIDATE-U-HPG-052)", () => {
    const text = section(make(), null);
    expect(text).not.toContain("### 移動した対象 path");
    expect(text).toContain(full(moved(RULES)));
    expect(text).toContain(UNCHANGED_LINE);
  });
});
