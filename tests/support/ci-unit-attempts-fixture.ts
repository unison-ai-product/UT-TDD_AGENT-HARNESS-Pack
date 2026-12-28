/**
 * #2524 の fixture: 失敗したジョブだけの再実行の artifact 一覧 (名前と中身) と、`resolveUnitAttempts` の変異。
 * 契約: dev/docs/design/harness/L6-function-design/ci-unit-selection.md §13「失敗したジョブだけの再実行と attempt の解決」。
 * test-design: dev/docs/test-design/harness/L7-unit/L7-ci-unit-selection-test-design.md の `CANDIDATE-U-CISPLIT-032`。
 * 変異は実装の入出力を 1 か所だけ書き換える wrapper で、L7 が赤になるべきと挙げた実装の振る舞いを再現する。
 */
import { createHash } from "node:crypto";
import type {
  AttemptCurrent,
  AttemptResolution,
  UnitArtifact,
} from "../../src/github/ci-unit-attempts.ts";
import { singleLogicalRoot } from "../../src/shared/logical-roots.ts";

export const SHA = "a".repeat(40);
export const OTHER_SHA = "b".repeat(40);
export const RUN_ID = 100;
// Synthetic absolute Vitest report names preserve their value without a path-shaped source literal.
// 報告の path は本体の tests の実際の置き場で組む (移動の前後で変わる、#2868)。
const testRootSegment = singleLogicalRoot(process.cwd(), "tests");
export const current = (run_attempt = 3, lane = "full"): AttemptCurrent => ({
  head_sha: SHA,
  run_id: RUN_ID,
  run_attempt,
  lane,
});

type Frame = { key: string; unit: string; job_index: number | null; reports: boolean };
export const FRAMES: readonly Frame[] = [
  {
    key: "harness-check-pr-discipline",
    unit: "harness-check-pr-discipline",
    job_index: null,
    reports: false,
  },
  { key: "harness-check-static", unit: "harness-check-static", job_index: null, reports: false },
  { key: "harness-check-linux", unit: "harness-check-linux", job_index: null, reports: true },
  ...[0, 1, 2].map((i) => ({
    key: `harness-check-windows-${i}`,
    unit: "harness-check-windows",
    job_index: i,
    reports: true,
  })),
  { key: "node-generation-linux", unit: "node-generation-linux", job_index: null, reports: false },
  {
    key: "node-generation-windows",
    unit: "node-generation-windows",
    job_index: null,
    reports: false,
  },
];
const frameOf = (key: string): Frame => {
  const f = FRAMES.find((x) => x.key === key);
  if (!f) throw new Error(`fixture: unknown frame ${key}`);
  return f;
};

const bytes = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8");
const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

/** vitest の JSON 報告。`marker` で、どの attempt の報告が読まれたかを識別する。 */
export function reportBytes(key: string, attempt: number): Buffer {
  return bytes({
    marker: `${key}@${attempt}`,
    testResults: [
      {
        name: ["", "w", "repo", testRootSegment, `${key}.test.ts`].join("/"),
        assertionResults: [{ status: "passed" }],
      },
    ],
  });
}
export const reportArtifact = (key: string, attempt: number | string, content?: Buffer) => ({
  name: `unit-report-${key}-attempt-${attempt}`,
  content: content ?? reportBytes(key, Number(attempt)),
});
export function doneArtifact(
  key: string,
  attempt: number | string,
  patch: Record<string, unknown> = {},
  report: Buffer | null | undefined = undefined,
): UnitArtifact {
  const f = frameOf(key);
  const digestOf =
    report === undefined ? (f.reports ? reportBytes(key, Number(attempt)) : null) : report;
  return {
    name: `unit-done-${key}-attempt-${attempt}`,
    content: bytes({
      head_sha: SHA,
      run_id: RUN_ID,
      run_attempt: Number(attempt),
      unit: f.unit,
      job_index: f.job_index,
      lane: "full",
      report_digest: digestOf ? sha256(digestOf) : null,
      ...patch,
    }),
  };
}
/** 1 つのジョブが attempt で全 step を成功で終えた: 完了印と (報告を作る枠なら) 報告。 */
export const succeeded = (key: string, attempt: number): UnitArtifact[] => [
  doneArtifact(key, attempt),
  ...(frameOf(key).reports ? [reportArtifact(key, attempt)] : []),
];

/**
 * 通る入力 (L7 032): 現 attempt 3。Linux と Windows shard 0・2 などは attempt 1 で成功、shard 1 は attempt 1 の
 * 報告 (完了印なし = 失敗) と、attempt 3 の完了印と報告を持つ。
 */
export function partialRerun(): UnitArtifact[] {
  return [
    ...FRAMES.filter((f) => f.key !== "harness-check-windows-1").flatMap((f) =>
      succeeded(f.key, 1),
    ),
    reportArtifact("harness-check-windows-1", 1),
    ...succeeded("harness-check-windows-1", 3),
  ];
}
export const without = (arts: UnitArtifact[], name: string) => {
  if (!arts.some((a) => a.name === name)) throw new Error(`fixture: ${name} missing`);
  return arts.filter((a) => a.name !== name);
};
export const replaced = (arts: UnitArtifact[], next: UnitArtifact) => [
  ...without(arts, next.name),
  next,
];

// ---- 変異 (L7 032 が赤になるべきと挙げた実装) ----
type Resolve = (arts: readonly UnitArtifact[], cur: AttemptCurrent) => AttemptResolution;
const NAME = /^unit-(report|done|expected)-(.+)-attempt-(.+)$/;
const parts = (name: string) => {
  const m = NAME.exec(name);
  return m ? { kind: m[1] as string, key: m[2] as string, attempt: m[3] as string } : null;
};
const doneKeys = (arts: readonly UnitArtifact[]) =>
  arts.filter((a) => parts(a.name)?.kind === "done");
const content = (a: UnitArtifact) => JSON.parse(Buffer.from(a.content ?? []).toString("utf8"));

export function mutantsOf(real: Resolve): Record<string, Resolve> {
  return {
    // 改訂前: 現 attempt の名前だけを読む
    currentOnly: (arts, cur) =>
      real(
        arts.filter((a) => parts(a.name)?.attempt === String(cur.run_attempt)),
        cur,
      ),
    // 報告の最大 attempt を、完了印なしで採る (報告に合わせて完了印を作ってしまう)
    reportWithoutDone: (arts, cur) =>
      real(
        [
          ...arts,
          ...arts.flatMap((a) => {
            const p = parts(a.name);
            if (
              p?.kind !== "report" ||
              arts.some((d) => d.name === `unit-done-${p.key}-attempt-${p.attempt}`)
            )
              return [];
            return FRAMES.some((x) => x.key === p.key)
              ? [doneArtifact(p.key, p.attempt, {}, a.content as Buffer)]
              : [];
          }),
        ],
        cur,
      ),
    // 辞書順の最大の完了印だけを残す
    lexicalMax: (arts, cur) => {
      const best = new Map<string, string>();
      for (const d of doneKeys(arts)) {
        const k = parts(d.name)?.key ?? "";
        if (!best.has(k) || d.name > (best.get(k) ?? "")) best.set(k, d.name);
      }
      return real(
        arts.filter((a) => parts(a.name)?.kind !== "done" || [...best.values()].includes(a.name)),
        cur,
      );
    },
    // 最初に見つかった完了印だけを残す
    firstFound: (arts, cur) => {
      const seen = new Set<string>();
      return real(
        arts.filter((a) => {
          const p = parts(a.name);
          if (p?.kind !== "done") return true;
          if (seen.has(p.key)) return false;
          seen.add(p.key);
          return true;
        }),
        cur,
      );
    },
    // attempt をまたいで報告を足し合わせる
    sumAcross: (arts, cur) => {
      const out = real(arts, cur);
      if (!out.ok) return out;
      const older = arts.flatMap((a) => {
        const p = parts(a.name);
        const r = p?.kind === "report" ? out.reports.find((x) => x.frame === p.key) : undefined;
        return r && Number(p?.attempt) < r.attempt
          ? [{ ...r, attempt: Number(p?.attempt), report: content(a) }]
          : [];
      });
      return { ...out, reports: [...out.reports, ...older] };
    },
    // 範囲外・解釈できない・枠に無い名前を読み飛ばす
    skipUnparseable: (arts, cur) =>
      real(
        arts.filter((a) => {
          const p = parts(a.name);
          return (
            !!p &&
            /^[1-9][0-9]*$/.test(p.attempt) &&
            Number(p.attempt) <= cur.run_attempt &&
            FRAMES.some((f) => f.key === p.key)
          );
        }),
        cur,
      ),
    // 完了印の中身を照合しない (中身を名前と現 run に合わせて書き換える)
    noContentCheck: (arts, cur) =>
      real(
        arts.map((a) => {
          const p = parts(a.name);
          const f = FRAMES.find((x) => x.key === p?.key);
          if (p?.kind !== "done" || !f) return a;
          const c = content(a);
          return {
            ...a,
            content: bytes({
              ...c,
              head_sha: cur.head_sha,
              run_id: cur.run_id,
              run_attempt: Number(p.attempt),
              unit: f.unit,
              job_index: f.job_index,
              lane: cur.lane,
            }),
          };
        }),
        cur,
      ),
    // s より新しい報告を無視する
    ignoreNewer: (arts, cur) => {
      const maxDone = new Map<string, number>();
      for (const d of doneKeys(arts)) {
        const p = parts(d.name);
        if (p) maxDone.set(p.key, Math.max(maxDone.get(p.key) ?? 0, Number(p.attempt)));
      }
      return real(
        arts.filter((a) => {
          const p = parts(a.name);
          return !p || p.kind === "done" || Number(p.attempt) <= (maxDone.get(p.key) ?? 0);
        }),
        cur,
      );
    },
    // 1 枠の判定で止まり、残りの枠を見ない
    stopAtFirst: (arts, cur) => {
      const out = real(arts, cur);
      return out.ok ? out : { ...out, affected: out.affected.slice(0, 1) };
    },
  };
}
