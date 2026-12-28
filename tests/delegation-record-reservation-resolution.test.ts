import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { reapDelegationRecords } from "../src/team/delegation-reap.ts";
import {
  DELEGATION_ABANDONED_SCHEMA,
  DELEGATION_REAPED_SCHEMA,
  DELEGATION_RECORD_SCHEMA,
  DELEGATION_RESERVATION_SCHEMA,
  delegationRecordDir,
  deriveAuthorModel,
} from "../src/team/delegation-record.ts";
import { MODEL_IDS } from "../src/team/model-policy.ts";
import { removeTestTree } from "./support/temp-tree.ts";

// 契約: dev/docs/design/harness/L6-function-design/author-model-delegation-record.md §3.1 / §4.4 (Issue #2522)
// oracle: dev/docs/test-design/harness/L7-unit/L7-author-model-delegation-record-test-design.md (CANDIDATE-U-AMREC-011〜013)

const H1 = "1".repeat(40);
const roots: string[] = [];

function newRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "ut-amrec-"));
  roots.push(root);
  return root;
}

function recordJson(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: DELEGATION_RECORD_SCHEMA,
    recordId: "codex-x",
    provider: "codex",
    role: "se",
    model: "gpt-6.1-sol",
    reviewLane: false,
    headAtStart: H1,
    headAtEnd: H1,
    startedAt: "2026-12-14T00:00:00.000Z",
    completedAt: "2026-12-14T00:00:05.000Z",
    exitCode: 0,
    ...overrides,
  };
}

function putReservation(
  root: string,
  recordId: string,
  overrides: Record<string, unknown> = {},
): void {
  const directory = delegationRecordDir(root);
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, `${recordId}.reserved`),
    JSON.stringify({
      schemaVersion: DELEGATION_RESERVATION_SCHEMA,
      recordId,
      provider: "codex",
      reviewLane: false,
      model: MODEL_IDS.codex.frontier,
      headAtStart: H1,
      startedAt: "2026-12-14T00:00:00.000Z",
      deadlineAt: "2099-01-01T00:00:00.000Z",
      ownerPid: process.pid,
      ownerHost: hostname(),
      ...overrides,
    }),
    "utf8",
  );
}

function putMarkerJson(root: string, name: string, body: unknown): void {
  const directory = delegationRecordDir(root);
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, name),
    typeof body === "string" ? body : JSON.stringify(body),
    "utf8",
  );
}

/** 実 commit を 3 つ持つ git repo (祖先判定用)。 */
function gitRepo(): { readonly root: string; readonly commits: readonly string[] } {
  const root = newRoot();
  const run = (args: string[]): string =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  run(["init", "-q"]);
  run(["config", "user.email", "amrec@example.invalid"]);
  run(["config", "user.name", "amrec"]);
  run(["config", "commit.gpgsign", "false"]);
  const commits: string[] = [];
  for (let i = 0; i < 3; i += 1) {
    writeFileSync(join(root, `f${i}.txt`), String(i), "utf8");
    run(["add", "."]);
    run(["commit", "-q", "-m", `c${i}`]);
    commits.push(run(["rev-parse", "HEAD"]));
  }
  return { root, commits };
}

function putRecord(root: string, name: string, body: unknown): void {
  const directory = delegationRecordDir(root);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, `${name}.json`), JSON.stringify(body), "utf8");
}

afterEach(() => {
  for (const root of roots.splice(0)) removeTestTree(root);
  vi.restoreAllMocks();
});

describe("unresolved reservations, markers and reap (#2522)", () => {
  const frontier = MODEL_IDS.codex.frontier;
  const worker = MODEL_IDS.codex.worker;
  const derive = (root: string, head: string, family: "codex" | "claude" = "codex") =>
    deriveAuthorModel({ repoRoot: root, authorFamily: family, exactHead: head });
  const AMBIGUOUS = { ok: false, reason: "review_author_model_record_ambiguous" };
  const MISSING = { ok: false, reason: "review_author_model_record_missing" };
  const UNCONFIRMED = { ok: false, reason: "review_author_model_record_unconfirmed" };
  const INVALID = { ok: false, reason: "review_author_model_record_invalid" };

  it("CANDIDATE-U-AMREC-014: 予約が既存 record と別 model なら ambiguous。同じ model なら導出する", () => {
    const { root, commits } = gitRepo();
    const [c1] = commits as [string, string, string];
    putRecord(
      root,
      "codex-m1",
      recordJson({ recordId: "codex-m1", model: frontier, headAtStart: c1, headAtEnd: c1 }),
    );
    putReservation(root, "codex-r2", { model: worker, headAtStart: c1 });
    expect(derive(root, c1)).toEqual(AMBIGUOUS);
    const same = gitRepo();
    putRecord(
      same.root,
      "codex-m1",
      recordJson({
        recordId: "codex-m1",
        model: frontier,
        headAtStart: same.commits[0],
        headAtEnd: same.commits[0],
      }),
    );
    putReservation(same.root, "codex-r2", { model: frontier, headAtStart: same.commits[0] });
    expect(derive(same.root, same.commits[0] as string)).toEqual({ ok: true, model: frontier });
  });

  it("CANDIDATE-U-AMREC-015: 別 run の確定は未解決の予約を消さない。予約が確定すると ambiguous のまま", () => {
    const { root, commits } = gitRepo();
    const [c1] = commits as [string, string, string];
    putRecord(
      root,
      "codex-m1",
      recordJson({ recordId: "codex-m1", model: frontier, headAtStart: c1, headAtEnd: c1 }),
    );
    putReservation(root, "codex-r2", { model: worker, headAtStart: c1 });
    putRecord(
      root,
      "codex-m3",
      recordJson({ recordId: "codex-m3", model: frontier, headAtStart: c1, headAtEnd: c1 }),
    );
    expect(derive(root, c1)).toEqual(AMBIGUOUS);
    putRecord(
      root,
      "codex-r2",
      recordJson({ recordId: "codex-r2", model: worker, headAtStart: c1, headAtEnd: c1 }),
    );
    expect(derive(root, c1)).toEqual(AMBIGUOUS);
  });

  it("CANDIDATE-U-AMREC-016: .json があれば予約は解決済み。.abandoned だけなら予約は候補に入らず missing", () => {
    const { root, commits } = gitRepo();
    const [c1] = commits as [string, string, string];
    putReservation(root, "codex-r3", { model: frontier, headAtStart: c1 });
    putRecord(
      root,
      "codex-r3",
      recordJson({ recordId: "codex-r3", model: frontier, headAtStart: c1, headAtEnd: c1 }),
    );
    expect(derive(root, c1)).toEqual({ ok: true, model: frontier });
    const other = gitRepo();
    putReservation(other.root, "codex-r4", { model: worker, headAtStart: other.commits[0] });
    putMarkerJson(other.root, "codex-r4.abandoned", {
      schemaVersion: DELEGATION_ABANDONED_SCHEMA,
      recordId: "codex-r4",
      abandonedAt: "2026-12-14T00:00:01.000Z",
    });
    expect(derive(other.root, other.commits[0] as string)).toEqual(MISSING);
  });

  it("CANDIDATE-U-AMREC-017: 照合範囲は provider・reviewLane・祖先関係。開始 HEAD だけで捨てない", () => {
    const cases: Array<[string, Record<string, unknown>, unknown]> = [
      [
        "claude-provider",
        { provider: "claude", model: MODEL_IDS.claude.opus },
        { ok: true, model: frontier },
      ],
      ["reviewer", { reviewLane: true, model: worker }, { ok: true, model: frontier }],
      ["ancestor-start", { model: worker, headAtStart: "" }, AMBIGUOUS],
      ["null-start", { model: worker, headAtStart: null }, AMBIGUOUS],
      ["descendant-start", { model: worker, headAtStart: "" }, { ok: true, model: frontier }],
    ];
    for (const [id, overrides, expected] of cases) {
      const { root, commits } = gitRepo();
      const [c1, c2, c3] = commits as [string, string, string];
      putRecord(
        root,
        "codex-m1",
        recordJson({ recordId: "codex-m1", model: frontier, headAtStart: c2, headAtEnd: c2 }),
      );
      const resolved = { ...overrides };
      if (resolved.headAtStart === "") resolved.headAtStart = id === "ancestor-start" ? c1 : c3;
      putReservation(root, id, resolved);
      expect(derive(root, c2), id).toEqual(expected);
    }
    const broken = gitRepo();
    putMarkerJson(broken.root, "codex-x.reserved", "{not json");
    expect(derive(broken.root, broken.commits[0] as string)).toEqual(INVALID);
  });

  it("CANDIDATE-U-AMREC-018: 委譲中に HEAD が動き確定が失敗した予約 (旧 head 起点) は、新 head の別 model record と ambiguous", () => {
    const { root, commits } = gitRepo();
    const [c1, c2] = commits as [string, string, string];
    putReservation(root, "codex-r5", { model: worker, headAtStart: c1 });
    putRecord(
      root,
      "codex-m1",
      recordJson({ recordId: "codex-m1", model: frontier, headAtStart: c2, headAtEnd: c2 }),
    );
    expect(derive(root, c2)).toEqual(AMBIGUOUS);
  });

  it("CANDIDATE-U-AMREC-019: 親の crash で残った予約は候補のまま。.tmp は読まない", () => {
    const { root, commits } = gitRepo();
    const [c1, c2] = commits as [string, string, string];
    putReservation(root, "codex-r6", {
      model: worker,
      headAtStart: c2,
      ownerHost: "other-host",
      ownerPid: 1,
    });
    putRecord(
      root,
      "codex-m1",
      recordJson({ recordId: "codex-m1", model: frontier, headAtStart: c2, headAtEnd: c2 }),
    );
    expect(derive(root, c2)).toEqual(AMBIGUOUS);
    const tmpOnly = gitRepo();
    putReservation(tmpOnly.root, "codex-r7", { model: frontier, headAtStart: tmpOnly.commits[0] });
    putMarkerJson(tmpOnly.root, "codex-r7.json.tmp", "{garbage");
    expect(derive(tmpOnly.root, tmpOnly.commits[0] as string)).toEqual({
      ok: true,
      model: frontier,
    });
    expect(c1).toBeTruthy();
  });

  it("CANDIDATE-U-AMREC-020/023: 期限後かつ owner が無い予約だけ終了未確認として回収され、回収後の子孫 head でも範囲は閉じず unconfirmed で止まる。導出は書かない", () => {
    const { root, commits } = gitRepo();
    const [c1, c2, c3] = commits as [string, string, string];
    const past = "2020-01-01T00:00:00.000Z";
    putReservation(root, "codex-r8", {
      model: worker,
      headAtStart: c1,
      deadlineAt: past,
      ownerHost: "other-host",
      ownerPid: 1,
    });
    putRecord(
      root,
      "codex-m1",
      recordJson({ recordId: "codex-m1", model: frontier, headAtStart: c3, headAtEnd: c3 }),
    );
    expect(derive(root, c3)).toEqual(AMBIGUOUS);
    expect(readdirSync(delegationRecordDir(root))).not.toContain("codex-r8.reaped");
    reapDelegationRecords({
      repoRoot: root,
      headNow: c2,
      now: new Date("2026-12-14T01:00:00.000Z"),
    });
    expect(
      JSON.parse(readFileSync(join(delegationRecordDir(root), "codex-r8.reaped"), "utf8")),
    ).toMatchObject({
      schemaVersion: DELEGATION_REAPED_SCHEMA,
      recordId: "codex-r8",
      headAtReap: c2,
      reapReason: "owner_dead_deadline_passed",
    });
    // 回収は子の終了の証拠ではない: 回収後の子孫 head も範囲外にならず、unconfirmed で止まる (M1 を返さない)
    expect(derive(root, c3)).toEqual(UNCONFIRMED);
    expect(derive(root, c2)).toEqual(UNCONFIRMED);
    // 期限前・生きた owner の予約は回収しない
    const live = gitRepo();
    putReservation(live.root, "codex-r9", {
      model: worker,
      headAtStart: live.commits[0],
      deadlineAt: past,
    });
    reapDelegationRecords({
      repoRoot: live.root,
      headNow: live.commits[1] ?? null,
      now: new Date("2026-12-14T01:00:00.000Z"),
    });
    expect(readdirSync(delegationRecordDir(live.root))).not.toContain("codex-r9.reaped");
    const future = gitRepo();
    putReservation(future.root, "codex-r10", {
      model: worker,
      headAtStart: future.commits[0],
      ownerHost: "other-host",
      ownerPid: 1,
    });
    reapDelegationRecords({
      repoRoot: future.root,
      headNow: future.commits[1] ?? null,
      now: new Date("2026-12-14T01:00:00.000Z"),
    });
    expect(readdirSync(delegationRecordDir(future.root))).not.toContain("codex-r10.reaped");
  });

  it("CANDIDATE-U-AMREC-021: .abandoned / .reaped は exact keys と recordId の一致を検査する。空 file は不正", () => {
    const { root, commits } = gitRepo();
    const [c1] = commits as [string, string, string];
    putRecord(
      root,
      "codex-m1",
      recordJson({ recordId: "codex-m1", model: frontier, headAtStart: c1, headAtEnd: c1 }),
    );
    putMarkerJson(root, "codex-e1.abandoned", "");
    expect(derive(root, c1)).toEqual(INVALID);
    const extra = gitRepo();
    putRecord(
      extra.root,
      "codex-m1",
      recordJson({
        recordId: "codex-m1",
        model: frontier,
        headAtStart: extra.commits[0],
        headAtEnd: extra.commits[0],
      }),
    );
    putMarkerJson(extra.root, "codex-e2.abandoned", {
      schemaVersion: DELEGATION_ABANDONED_SCHEMA,
      recordId: "codex-e2",
      abandonedAt: "x",
      extra: 1,
    });
    expect(derive(extra.root, extra.commits[0] as string)).toEqual(INVALID);
    const mismatch = gitRepo();
    putRecord(
      mismatch.root,
      "codex-m1",
      recordJson({
        recordId: "codex-m1",
        model: frontier,
        headAtStart: mismatch.commits[0],
        headAtEnd: mismatch.commits[0],
      }),
    );
    putMarkerJson(mismatch.root, "codex-e3.abandoned", {
      schemaVersion: DELEGATION_ABANDONED_SCHEMA,
      recordId: "other",
      abandonedAt: "x",
    });
    expect(derive(mismatch.root, mismatch.commits[0] as string)).toEqual(INVALID);
    const valid = gitRepo();
    putRecord(
      valid.root,
      "codex-m1",
      recordJson({
        recordId: "codex-m1",
        model: frontier,
        headAtStart: valid.commits[0],
        headAtEnd: valid.commits[0],
      }),
    );
    putMarkerJson(valid.root, "codex-e4.abandoned", {
      schemaVersion: DELEGATION_ABANDONED_SCHEMA,
      recordId: "codex-e4",
      abandonedAt: "x",
    });
    putMarkerJson(valid.root, "codex-e5.reaped", {
      schemaVersion: DELEGATION_REAPED_SCHEMA,
      recordId: "codex-e5",
      headAtReap: null,
      reapedAt: "x",
      reapReason: "owner_dead_deadline_passed",
    });
    expect(derive(valid.root, valid.commits[0] as string)).toEqual({ ok: true, model: frontier });
  });

  it("CANDIDATE-U-AMREC-022: 並行 run の予約 (owner 生存) は、確定するまで別 run の導出を止める", () => {
    const { root, commits } = gitRepo();
    const [c1] = commits as [string, string, string];
    putReservation(root, "codex-a", { model: worker, headAtStart: c1 });
    putRecord(
      root,
      "codex-b",
      recordJson({ recordId: "codex-b", model: frontier, headAtStart: c1, headAtEnd: c1 }),
    );
    expect(derive(root, c1)).toEqual(AMBIGUOUS);
    putRecord(
      root,
      "codex-a",
      recordJson({ recordId: "codex-a", model: frontier, headAtStart: c1, headAtEnd: c1 }),
    );
    expect(derive(root, c1)).toEqual({ ok: true, model: frontier });
  });

  it("CANDIDATE-U-AMREC-023: 親の kill 後に回収された孤児 (終了未確認) の子が commit した head は、別 model の record があっても導出しない", () => {
    const { root, commits } = gitRepo();
    const [c1, c2, c3] = commits as [string, string, string];
    putReservation(root, "codex-o1", {
      model: worker,
      headAtStart: c1,
      deadlineAt: "2020-01-01T00:00:00.000Z",
      ownerHost: "other-host",
      ownerPid: 1,
    });
    reapDelegationRecords({
      repoRoot: root,
      headNow: c1,
      now: new Date("2026-12-14T01:00:00.000Z"),
    });
    // 回収後に生存する孤児の子が c2 を author し、c2 には別 model M1 の正常 record がある
    putRecord(
      root,
      "codex-m1",
      recordJson({ recordId: "codex-m1", model: frontier, headAtStart: c2, headAtEnd: c2 }),
    );
    expect(derive(root, c2)).toEqual(UNCONFIRMED);
    expect(derive(root, c3)).toEqual(UNCONFIRMED);
    expect(derive(root, c1)).toEqual(UNCONFIRMED);
    // 例外: 子が正常終了 (.json 確定) していれば tombstone ではない
    putRecord(
      root,
      "codex-o1",
      recordJson({ recordId: "codex-o1", model: worker, headAtStart: c1, headAtEnd: c1 }),
    );
    expect(derive(root, c2)).toEqual({ ok: true, model: frontier });
    // 例外: 別 provider の tombstone は止めない
    const other = gitRepo();
    putReservation(other.root, "claude-o2", {
      provider: "claude",
      model: MODEL_IDS.claude.sonnet,
      headAtStart: other.commits[0],
      deadlineAt: "2020-01-01T00:00:00.000Z",
      ownerHost: "other-host",
      ownerPid: 1,
    });
    reapDelegationRecords({
      repoRoot: other.root,
      headNow: other.commits[0] ?? null,
      now: new Date("2026-12-14T01:00:00.000Z"),
    });
    putRecord(
      other.root,
      "codex-m1",
      recordJson({
        recordId: "codex-m1",
        model: frontier,
        headAtStart: other.commits[1],
        headAtEnd: other.commits[1],
      }),
    );
    expect(derive(other.root, other.commits[1] as string)).toEqual({ ok: true, model: frontier });
  });
});
