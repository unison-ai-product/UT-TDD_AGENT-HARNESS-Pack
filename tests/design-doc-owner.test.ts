import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FULL_DOCTOR_OUTPUT_IDS } from "../src/doctor/profiles.ts";
import {
  checkDesignDocOwners,
  countOwners,
  type DesignDocOwnerConfig,
} from "../src/lint/design-doc-owner.ts";
import {
  checkDesignDocOwnerRepo,
  DESIGN_DOC_OWNER_BASELINE_PATH,
  loadDesignDocOwnerBaseline,
  loadDesignDocOwnerDocs,
} from "../src/lint/design-doc-owner-inputs.ts";
import { logicalName } from "../src/shared/logical-scan.ts";

const fm = (body: string) => `---\nlayer: L6\n${body}---\n\n# 本文\n`;
// 一時 repo は導入先の形なので、論理名で置く。
const OK_PATH = logicalName("dev/docs/design/harness/L6-function-design/a.md");
const OWNER_BASELINE = logicalName(DESIGN_DOC_OWNER_BASELINE_PATH);
const config = (
  grandfathered: string[] = [],
  previousGrandfathered: string[] | null = null,
  baseTreeDocs: string[] | null = grandfathered,
): DesignDocOwnerConfig => ({ grandfathered, previousGrandfathered, baseTreeDocs });
const run = (
  docs: { path: string; text: string }[],
  grandfathered: string[] = [],
  previous: string[] | null = null,
  baseTreeDocs: string[] | null = grandfathered,
) => checkDesignDocOwners({ docs, config: config(grandfathered, previous, baseTreeDocs) });
const okDoc = { path: OK_PATH, text: fm("owner: PO\n") };

describe("design doc owner lint: countOwners", () => {
  it("CANDIDATE-U-DOWN-001: 1 名は count 1", () => {
    expect(countOwners(fm("owner: PO\n"))).toEqual({ count: 1, unreadable: false });
    expect(run([okDoc]).ok).toBe(true);
  });
  it("CANDIDATE-U-DOWN-002: key が無ければ count 0", () => {
    expect(countOwners(fm("")).count).toBe(0);
  });
  it("CANDIDATE-U-DOWN-003: 空文字と空配列は count 0", () => {
    expect(countOwners(fm('owner: ""\n')).count).toBe(0);
    expect(countOwners(fm("owner: []\n")).count).toBe(0);
  });
  it("CANDIDATE-U-DOWN-004: 区切りは / , 、 のいずれも 2 名", () => {
    for (const v of ["PO / TL", "PO, TL", "PO、TL"]) {
      expect(countOwners(fm(`owner: ${v}\n`)).count).toBe(2);
    }
  });
  it("CANDIDATE-U-DOWN-005: 配列は要素数", () => {
    expect(countOwners(fm("owner: [PO, TL, QA]\n")).count).toBe(3);
  });
  it("CANDIDATE-U-DOWN-006: 丸括弧の中は名に数えない", () => {
    expect(countOwners(fm("owner: PM (Opus)\n")).count).toBe(1);
  });
  it("CANDIDATE-U-DOWN-007: frontmatter が無い文書と本文の owner は数えない", () => {
    expect(countOwners("# 本文\n").count).toBe(0);
    expect(countOwners("---\nlayer: L6\n---\n\nowner: PO\n").count).toBe(0);
  });
  it("CANDIDATE-U-DOWN-008: 壊れた YAML は unreadable で例外を投げない", () => {
    expect(countOwners("---\nowner: [PO\nlayer: : :\n---\n")).toEqual({
      count: 0,
      unreadable: true,
    });
  });
});

describe("design doc owner lint: checkDesignDocOwners", () => {
  it("CANDIDATE-U-DOWN-009: owner が無い文書は owner_missing", () => {
    const r = run([{ path: OK_PATH, text: fm("") }]);
    expect(r.ok).toBe(false);
    expect(r.findings).toEqual([{ path: OK_PATH, code: "down.owner_missing" }]);
  });
  it("CANDIDATE-U-DOWN-010: 2 名は猶予に入れても owner_multiple", () => {
    const docs = [{ path: OK_PATH, text: fm("owner: PO / TL\n") }];
    expect(run(docs).findings[0]?.code).toBe("down.owner_multiple");
    expect(run(docs, [OK_PATH]).findings[0]?.code).toBe("down.owner_multiple");
  });
  it("CANDIDATE-U-DOWN-011: L0〜L4 も免除しない (一覧に無ければ missing、2 名は一覧でも multiple)", () => {
    const l3 = "dev/docs/design/harness/L3-functional/x.md";
    const l0 = "dev/docs/design/harness/L0-planning/y.md";
    const docs = [
      { path: l3, text: "# x\n" },
      { path: l0, text: "# y\n" },
    ];
    expect(run(docs).findings.map((f) => f.code)).toEqual([
      "down.owner_missing",
      "down.owner_missing",
    ]);
    expect(run(docs, [l3, l0]).ok).toBe(true);
    const multi = [{ path: l3, text: "---\nlayer: L3\nowner: [PO, TL]\n---\n" }];
    expect(run(multi, [l3]).findings[0]?.code).toBe("down.owner_multiple");
  });
  it("CANDIDATE-U-DOWN-012: frontmatter の layer の値では免除しない", () => {
    const text = "---\nlayer: L2\n---\n\n# z\n";
    expect(run([{ path: OK_PATH, text }]).findings[0]?.code).toBe("down.owner_missing");
  });
  it("CANDIDATE-U-DOWN-013: 猶予は一覧の文書だけ", () => {
    const other = "dev/docs/design/harness/L6-function-design/b.md";
    const docs = [
      { path: OK_PATH, text: fm("") },
      { path: other, text: fm("") },
    ];
    expect(run(docs, [OK_PATH]).findings).toEqual([{ path: other, code: "down.owner_missing" }]);
  });
  it("CANDIDATE-U-DOWN-014: owner を得た猶予の文書は baseline_stale、入力に無い一覧の path は無視", () => {
    const r = run([okDoc], [OK_PATH, "dev/docs/design/harness/L6-function-design/gone.md"]);
    expect(r.findings).toEqual([{ path: OK_PATH, code: "down.baseline_stale" }]);
  });
});

describe("design doc owner lint: separators and baseline growth", () => {
  it("CANDIDATE-U-DOWN-017: + & and は区切り、語中の and は区切りでない", () => {
    for (const v of ["PO + TL", "PO & TL", "PO and TL"]) {
      expect(countOwners(fm(`owner: ${v}\n`)).count).toBe(2);
    }
    expect(countOwners(fm("owner: Brand\n")).count).toBe(1);
  });
  it("CANDIDATE-U-DOWN-018: 丸括弧 (半角・全角) の中の区切りは無視する", () => {
    expect(countOwners(fm("owner: PM (Opus / Sonnet)\n")).count).toBe(1);
    expect(countOwners(fm("owner: PM（Opus、Sonnet）\n")).count).toBe(1);
    expect(countOwners(fm("owner: PM (Opus) / TL\n")).count).toBe(2);
  });
  it("CANDIDATE-U-DOWN-019: 一覧への path の追加は baseline_grew、導入 PR は merge-base の tree に無い path を拒否し、縮小・同一は許す", () => {
    const n = logicalName("dev/docs/design/harness/L6-function-design/n.md");
    const docs = [{ path: n, text: fm("") }];
    const grew = run(docs, [n], [OK_PATH]);
    expect(grew.ok).toBe(false);
    expect(grew.findings).toEqual([{ path: n, code: "down.baseline_grew" }]);
    // 導入 PR (比較元なし): merge-base の tree に既にある文書だけ猶予できる
    expect(run(docs, [n], null, [n]).ok).toBe(true);
    const intro = run(docs, [n], null, [OK_PATH]);
    expect(intro.ok).toBe(false);
    expect(intro.findings).toEqual([{ path: n, code: "down.baseline_grew" }]);
    expect(run(docs, [n], null, null).findings).toEqual([{ path: n, code: "down.baseline_grew" }]);
    expect(run(docs, [n], [n]).ok).toBe(true);
    expect(run(docs, [n], [n, OK_PATH]).ok).toBe(true);
    expect(run([okDoc], [], [OK_PATH]).ok).toBe(true);
  });
});

describe("design doc owner lint: doctor check", () => {
  const repo = (files: Record<string, string>) => {
    const root = mkdtempSync(join(tmpdir(), "ut-tdd-down-"));
    for (const [p, t] of Object.entries(files)) {
      mkdirSync(join(root, p, ".."), { recursive: true });
      writeFileSync(join(root, p), t);
    }
    return root;
  };
  const baseline = (g: string[]) => JSON.stringify({ grandfathered: g });

  it("CANDIDATE-U-DOWN-015: 実 repo は ok、違反は violation、一覧と比較元が読めなければ fail", () => {
    const real = loadDesignDocOwnerBaseline(process.cwd());
    expect(
      checkDesignDocOwnerRepo(process.cwd(), () => ({ previous: real, baseTreeDocs: real })).ok,
    ).toBe(true);
    const bad = repo({ [OK_PATH]: fm(""), [OWNER_BASELINE]: baseline([]) });
    const r = checkDesignDocOwnerRepo(bad, () => ({ previous: [], baseTreeDocs: [] }));
    expect(r.ok).toBe(false);
    expect(r.messages[0]).toContain("design-doc-owner - violation: down.owner_missing");
    const noBase = checkDesignDocOwnerRepo(repo({ [OK_PATH]: fm("owner: PO\n") }), () => ({
      previous: [],
      baseTreeDocs: [],
    }));
    expect(noBase).toEqual({
      messages: ["design-doc-owner - violation: baseline could not be read"],
      ok: false,
    });
    const ok = repo({
      [OK_PATH]: fm("owner: PO\n"),
      [OWNER_BASELINE]: baseline([]),
    });
    const throwing = () => {
      throw new Error("no git");
    };
    const noPrev = checkDesignDocOwnerRepo(ok, throwing);
    expect(noPrev).toEqual({
      messages: ["design-doc-owner - violation: previous baseline could not be read"],
      ok: false,
    });
    expect(checkDesignDocOwnerRepo(ok).ok).toBe(false);
    const n = logicalName("dev/docs/design/harness/L6-function-design/n.md");
    const grew = repo({ [n]: fm(""), [OWNER_BASELINE]: baseline([n]) });
    // 導入 PR (比較元なし) で、merge-base に無い新規文書を一覧に足しても通らない
    const intro = checkDesignDocOwnerRepo(grew, () => ({ previous: null, baseTreeDocs: [] }));
    expect(intro.ok).toBe(false);
    expect(intro.messages).toEqual([`design-doc-owner - violation: down.baseline_grew ${n}`]);
    expect(checkDesignDocOwnerRepo(grew, () => ({ previous: [], baseTreeDocs: [] }))).toEqual({
      messages: [`design-doc-owner - violation: down.baseline_grew ${n}`],
      ok: false,
    });
  });

  it("CANDIDATE-U-DOWN-016: 実 repo の全対象 file に finding が無く、full group に 1 件登録される", () => {
    const docs = loadDesignDocOwnerDocs(process.cwd());
    const grandfathered = loadDesignDocOwnerBaseline(process.cwd());
    const a = checkDesignDocOwners({
      docs,
      config: config(grandfathered, grandfathered, grandfathered),
    });
    const b = checkDesignDocOwners({
      docs,
      config: config(grandfathered, grandfathered, grandfathered),
    });
    expect(a).toEqual({ ok: true, findings: [] });
    expect(b).toEqual(a);
    expect(FULL_DOCTOR_OUTPUT_IDS.filter((id) => id === "design-doc-owner")).toHaveLength(1);
  });
});
