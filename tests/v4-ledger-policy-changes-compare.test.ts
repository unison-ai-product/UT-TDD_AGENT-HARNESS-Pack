import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { occurrenceKey } from "../src/restructure/occurrence-key.ts";
import { inspectResolutions } from "../src/restructure/reference-resolution.ts";
import { planReferenceRewrites, rewriteBlob } from "../src/restructure/reference-rewrite.ts";
import { type ReferenceHit, scanReferences } from "../src/restructure/reference-scan.ts";
import { removeTestTree } from "./support/temp-tree.ts";
import {
  gitIn,
  LEDGER,
  ledgerRow,
  OLD_DIR,
  type PolicyChangeRow,
  placeLedgerCheck,
  runLedgerCheck,
} from "./support/v4-ledger-check-fixture.ts";

/**
 * 移動の前後で、決定台帳の承認の記録 (`policy_changes`) が変わらない (#2868)。
 * 契約: harness-policy-guard.md §12「承認の記録を変えない」。oracle: CANDIDATE-U-HPG-055。
 */
const POLICY = "docs/governance/harness-policy.md";
const INDEX = "docs/governance/README.md";
const NOTE = "docs/governance/note.md";
const MOVES = [POLICY, INDEX, NOTE].map((from) => ({
  from,
  to: `dev/${from}`,
  kind: "file" as const,
}));
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const change = (path: string, pr: number): PolicyChangeRow => ({
  path,
  pr,
  target_digest: digest(`${path}:${pr}`),
});

/** 合流済みの PR を承認した既存の行と、移動の旧・新 path を載せた新しい行。同じ path が両方に出る。 */
const EXISTING = ledgerRow("V4D-001", [change(POLICY, 10), change(INDEX, 10)]);
const MOVING = ledgerRow(
  "V4D-002",
  MOVES.flatMap(({ from, to }) => [change(from, 20), change(to, 20)]),
  { out_of_scope_reason: `参照は ${NOTE} を見る` },
);
const BEFORE = `${JSON.stringify([EXISTING, MOVING], null, 2)}\n`;

const temps: string[] = [];
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "ut-ledger-compare-"));
  temps.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of temps.splice(0)) removeTestTree(dir);
});

function compare(before: string, after: string) {
  const root = tempDir();
  placeLedgerCheck({ root, dir: OLD_DIR });
  const files = [join(root, "before.json"), join(root, "after.json")] as const;
  writeFileSync(files[0], before, "utf8");
  writeFileSync(files[1], after, "utf8");
  return runLedgerCheck({ root, dir: OLD_DIR, args: ["--compare-policy-changes", ...files] });
}

/** 読み取りの失敗ではなく、多重集合の差として拒否されたことまで確かめる。 */
function expectDifference(before: string, after: string): string {
  const run = compare(before, after);
  expect(run.status).toBe(1);
  expect(run.output).toContain("policy_changes が前後で一致しない");
  return run.output;
}

type Occurrence = { hit: ReferenceHit; row: "existing" | "moving"; isNew: boolean };

/** 台帳を実際の走査・解決表・書き換えに通す。`keep` は出現の位置ごとに作る。 */
function convert(keep: (occurrence: Occurrence) => boolean): string {
  const root = tempDir();
  gitIn(root, "init", "-q");
  for (const [path, text] of [
    [LEDGER, BEFORE],
    ...MOVES.map((move) => [move.from, "# 文書\n"]),
  ] as const) {
    mkdirSync(join(root, dirname(path)), { recursive: true });
    writeFileSync(join(root, path), text, "utf8");
  }
  gitIn(root, "add", ".");
  gitIn(root, "commit", "-q", "-m", "base");
  const baseCommit = gitIn(root, "rev-parse", "HEAD");
  const hits = scanReferences({ repo: root, baseCommit, moves: MOVES }).hits.filter(
    (hit) => hit.file === LEDGER,
  );
  const source = Buffer.from(BEFORE, "utf8");
  const movingAt = source.indexOf(Buffer.from('"V4D-002"'));
  const kept = hits.filter((hit) => {
    const lineStart = source.lastIndexOf(10, hit.offset) + 1;
    const prefix = source.subarray(lineStart, hit.offset).toString("utf8");
    if (!/^\s*"path": "(?:dev\/)?$/u.test(prefix)) return false;
    return keep({
      hit,
      row: hit.offset < movingAt ? "existing" : "moving",
      isNew: prefix.endsWith("dev/") || hit.text.startsWith("dev/"),
    });
  });
  const blob = gitIn(root, "rev-parse", `HEAD:${LEDGER}`);
  const moveTableSha256 = "a".repeat(64);
  const table = JSON.stringify({
    schema_version: 1,
    move_table_sha256: moveTableSha256,
    supersedes: null,
    resolutions: kept
      .toSorted((left, right) => left.offset - right.offset)
      .map(({ file, offset, text }) => ({ file, blob, offset, text, action: "keep" })),
  });
  const inspected = inspectResolutions({
    moveTableSha256,
    tables: [
      {
        path: "docs/governance/candidates/v4-roadmap/migration/issue1-move-resolutions-fixture.json",
        bytes: Buffer.from(table, "utf8"),
      },
    ],
    hits,
    baseFileBlobs: new Map([[LEDGER, blob]]),
    baseBlobs: new Map([[blob, source]]),
  });
  if (!inspected.ok) throw new Error(inspected.reason);
  expect(inspected.unresolvedHits).toEqual([]);
  const plan = planReferenceRewrites({ hits, moves: MOVES, resolutions: inspected.entries });
  if (!plan.ok) throw new Error(JSON.stringify(plan.unresolved.map(occurrenceKey)));
  const rewritten = rewriteBlob(source, plan.edits);
  if (!rewritten.ok) throw new Error(rewritten.reason);
  return rewritten.bytes.toString("utf8");
}

const pathsOf = (text: string, index: number): string[] =>
  JSON.parse(text)[index].policy_changes.map((entry: PolicyChangeRow) => entry.path);

describe("変換の前後で policy_changes の多重集合が一致する (CANDIDATE-U-HPG-055)", () => {
  it("全行の path を出現の位置ごとに keep すれば一致し、ほかの項目の path は書き換わってよい", () => {
    const after = convert(() => true);
    expect(after).toContain(`参照は dev/${NOTE} を見る`);
    expect(compare(BEFORE, after)).toMatchObject({ status: 0 });
  });

  it("新 path だけを keep すると、変換は成功するが名指しした path が減り、比較は失敗する", () => {
    const after = convert(({ isNew }) => isNew);
    expect(new Set(pathsOf(after, 1)).size).toBeLessThan(new Set(pathsOf(BEFORE, 1)).size);
    expectDifference(BEFORE, after);
  });

  it("新しい行だけを keep すると、変換は成功するが既存の行が変わり、比較は失敗する", () => {
    const after = convert(({ row }) => row === "moving");
    expect(pathsOf(after, 1)).toEqual(pathsOf(BEFORE, 1));
    const output = expectDifference(BEFORE, after);
    expect(output).toContain("V4D-001");
    expect(output).not.toContain("V4D-002");
  });

  it("既存の行の path が 1 件だけ書き換わっても失敗する", () => {
    const after = convert(({ hit, row }) => !(row === "existing" && hit.text === INDEX));
    expect(pathsOf(after, 0)).toEqual([POLICY, `dev/${INDEX}`]);
    expectDifference(BEFORE, after);
  });
});

describe("比較は 4 項目と重複の数を見る (CANDIDATE-U-HPG-055)", () => {
  const serialize = (rows: unknown) => JSON.stringify(rows);
  const [a, b] = [change(POLICY, 10), change(INDEX, 10)];
  const [c, d] = [change(POLICY, 20), change(NOTE, 20)];
  const ledger = (first: PolicyChangeRow[], second: PolicyChangeRow[], id = "V4D-001") => [
    ledgerRow(id, first),
    ledgerRow("V4D-002", second),
  ];
  const base = ledger([a, b], [c, d]);
  const count = (rows: Record<string, unknown>[]) =>
    rows.flatMap((row) => (row.policy_changes as PolicyChangeRow[] | undefined) ?? []).length;

  it.each([
    ["行の順", [...base].reverse()],
    ["要素の順", ledger([b, a], [d, c])],
  ])("%s だけの違いは一致とする", (_name, after) => {
    expect(compare(serialize(base), serialize(after))).toMatchObject({ status: 0 });
  });

  it.each([
    ["要素の削除", ledger([a], [c, d])],
    ["要素の余剰 (重複)", ledger([a, b, b], [c, d])],
  ])("%s を検出する", (_name, after) => {
    expectDifference(serialize(base), serialize(after));
    expectDifference(serialize(after), serialize(base));
  });

  it.each([
    ["同数のままの重複への置換", ledger([a, a], [c, d])],
    ["pr の変更", ledger([{ ...a, pr: 11 }, b], [c, d])],
    ["target_digest の変更", ledger([{ ...a, target_digest: digest("x") }, b], [c, d])],
    ["過去の行の path の変更", ledger([{ ...a, path: `dev/${POLICY}` }, b], [c, d])],
    ["decision_id の変更", ledger([a, b], [c, d], "V4D-009")],
  ])("要素数が同じでも、%s を検出する", (_name, after) => {
    expect(count(after)).toBe(count(base));
    expectDifference(serialize(base), serialize(after));
  });

  it("4 項目それぞれの値の多重集合を保ったまま、決定の間で要素を入れ替えても検出する", () => {
    const after = ledger([c, b], [a, d]);
    const columns = (rows: Record<string, unknown>[]) => {
      const entries = rows.flatMap((row) =>
        (row.policy_changes as PolicyChangeRow[]).map((entry) => ({
          decision_id: row.decision_id,
          ...entry,
        })),
      );
      return (["decision_id", "pr", "path", "target_digest"] as const).map((key) =>
        entries.map((entry) => String(entry[key])).sort(),
      );
    };
    // 列ごとに比べる実装なら合格してしまう例であることを、先に固定する。
    expect(columns(after)).toEqual(columns(base));
    expectDifference(serialize(base), serialize(after));
  });

  it.each([
    ["JSON でない", "{"],
    ["配列でない", "{}"],
    ["policy_changes の形が不正", serialize([{ ...EXISTING, policy_changes: [{ path: POLICY }] }])],
  ])("%s 台帳は、両側が同じでも失敗する", (_name, text) => {
    expect(compare(text, text).status).toBe(1);
  });

  it("比較する 2 つの台帳を渡さなければ失敗する", () => {
    const root = tempDir();
    placeLedgerCheck({ root, dir: OLD_DIR });
    const run = (args: string[]) =>
      runLedgerCheck({ root, dir: OLD_DIR, args: ["--compare-policy-changes", ...args] });
    for (const args of [[], [join(root, LEDGER)]]) {
      expect(run(args).status).toBe(1);
      expect(run(args).output).toContain("台帳を 2 つ渡すこと");
    }
  });
});
