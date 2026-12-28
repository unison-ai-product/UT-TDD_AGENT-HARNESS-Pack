import { describe, expect, it } from "vitest";
import {
  attachImpactBlock,
  evaluateChangeClosure,
  expectedImpactIds,
  parseImpactBlock,
  renderImpactBlock,
} from "../src/change/change-unit.ts";
import { CODE_ROOTS, findResidualChangeDocs } from "../src/change/residual-docs.ts";
import type { TraceImpactNode, TraceImpactResult } from "../src/trace/impact.ts";

function node(id: string, kind = "design", layer = "L6"): TraceImpactNode {
  return {
    spec_id: id,
    spec_kind: kind,
    layer,
    sub_doc: "function-spec",
    owner_path: `docs/${id}.md`,
    title: id,
  };
}

const ctx = { expectedIds: ["REQ-1", "BR-1", "DES-1", "TST-1"], residualDocs: [] as string[] };

const result: TraceImpactResult = {
  ok: true,
  root: node("REQ-1", "requirement", "L1"),
  upstream: [node("BR-1", "business", "L0")],
  downstream: [node("DES-1"), node("TST-1", "unit-oracle", "L7")],
  tests: [node("TST-1", "unit-oracle", "L7")],
  edges: [],
  findings: [],
};

describe("change unit impact (U-CHGUNIT)", () => {
  it("U-CHGUNIT-001 renders a deduplicated pending list and keeps the outer body", () => {
    const block = renderImpactBlock(result);
    const lines = block.split("\n").filter((l) => l.startsWith("- [ ]"));
    expect(lines).toHaveLength(4);
    const body = "# 要件変更\n\n本文\n";
    const next = attachImpactBlock(body, block);
    expect(next.startsWith(body)).toBe(true);
    expect(next.replace(block, "")).toBe(`${body}\n\n`);
  });

  it("U-CHGUNIT-002 keeps handled states on re-attach and keeps one block", () => {
    const first = attachImpactBlock("head\n", renderImpactBlock(result));
    const edited = first
      .replace("- [ ] REQ-1", "- [x] REQ-1")
      .replace(
        "- [ ] BR-1 | business | L0 | upstream | docs/BR-1.md",
        "- [-] BR-1 | business | L0 | upstream | docs/BR-1.md | 対象外: 影響なし",
      );
    const again = attachImpactBlock(
      edited,
      renderImpactBlock(result, parseImpactBlock(edited) as never),
    );
    const parsed = parseImpactBlock(again);
    expect(typeof parsed).toBe("object");
    const items = (parsed as { items: { specId: string; state: string; reason: string }[] }).items;
    expect(items.find((i) => i.specId === "REQ-1")?.state).toBe("done");
    expect(items.find((i) => i.specId === "BR-1")).toMatchObject({
      state: "waived",
      reason: "影響なし",
    });
    expect(items.find((i) => i.specId === "DES-1")?.state).toBe("pending");
    expect(again.split("ut-tdd:change-impact root=").length - 1).toBe(1);
  });

  it("U-CHGUNIT-004 rejects a missing, empty or malformed block", () => {
    expect(evaluateChangeClosure("no block", ctx).findings[0]?.code).toBe("no-impact-block");
    const empty = "<!-- ut-tdd:change-impact root=A -->\n<!-- /ut-tdd:change-impact -->";
    expect(evaluateChangeClosure(empty, ctx)).toMatchObject({ ok: false });
    expect(evaluateChangeClosure(empty, ctx).findings[0]?.code).toBe("empty-impact-list");
    const open = "<!-- ut-tdd:change-impact root=A -->\n- [x] A | k | L6 | root | p";
    expect(evaluateChangeClosure(open, ctx).findings[0]?.code).toBe("malformed-block");
    const two = `${renderImpactBlock(result)}\n${renderImpactBlock(result)}`;
    expect(evaluateChangeClosure(two, ctx).findings[0]?.code).toBe("malformed-block");
  });

  it("U-CHGUNIT-005 rejects pending items and waivers without a reason", () => {
    const body = attachImpactBlock("", renderImpactBlock(result)).replace(/- \[ \]/g, "- [x]");
    expect(evaluateChangeClosure(body, ctx).ok).toBe(true);
    const oneLeft = body.replace("- [x] DES-1", "- [ ] DES-1");
    const v = evaluateChangeClosure(oneLeft, ctx);
    expect(v.ok).toBe(false);
    expect(v.findings).toEqual([{ code: "pending-impact", specId: "DES-1" }]);
    const noReason = body.replace("- [x] DES-1", "- [-] DES-1");
    expect(evaluateChangeClosure(noReason, ctx).findings).toEqual([
      { code: "waiver-without-reason", specId: "DES-1" },
    ]);
  });

  it("U-CHGUNIT-006 passes when every item is done or waived with a reason", () => {
    const all = attachImpactBlock("", renderImpactBlock(result)).replace(/- \[ \]/g, "- [x]");
    const waived = all.replace(
      "- [x] DES-1 | design | L6 | downstream | docs/DES-1.md",
      "- [-] DES-1 | design | L6 | downstream | docs/DES-1.md | 対象外: 文言のみ",
    );
    expect(evaluateChangeClosure(waived, ctx)).toEqual({ ok: true, findings: [] });
  });
});

describe("change unit attach precondition (U-CHGUNIT-003)", () => {
  it("U-CHGUNIT-003 attach has no material when the root spec id is absent", async () => {
    const { openHarnessDb } = await import("../src/state-db/index.ts");
    const { migrate } = await import("../src/state-db/migration.ts");
    const { analyzeTraceImpact } = await import("../src/trace/impact.ts");
    const db = openHarnessDb(":memory:");
    try {
      migrate(db);
      expect(analyzeTraceImpact(db, "NOPE-1").ok).toBe(false);
    } finally {
      db.close();
    }
  });
});

describe("change unit closure against trace (U-CHGUNIT-007, 008)", () => {
  const allDone = attachImpactBlock("", renderImpactBlock(result)).replace(/- \[ \]/g, "- [x]");

  it("U-CHGUNIT-007 rejects a deleted impact row and an unverifiable expected set", () => {
    const deleted = allDone
      .split("\n")
      .filter((l) => !l.includes("DES-1"))
      .join("\n");
    const v = evaluateChangeClosure(deleted, ctx);
    expect(v.ok).toBe(false);
    expect(v.findings).toEqual([{ code: "missing-impact", specId: "DES-1" }]);
    const unverifiable = evaluateChangeClosure(allDone, { ...ctx, expectedIds: undefined });
    expect(unverifiable.findings).toEqual([{ code: "impact-unverifiable" }]);
    expect(expectedImpactIds({ ...result, ok: false })).toBeUndefined();
    expect(expectedImpactIds(result)?.sort()).toEqual(["BR-1", "DES-1", "REQ-1", "TST-1"]);
  });

  it("U-CHGUNIT-008 rejects a per-change document left outside the canon", () => {
    const v = evaluateChangeClosure(allDone, {
      ...ctx,
      residualDocs: ["docs/x/change-unit-2483.md"],
    });
    expect(v.ok).toBe(false);
    expect(v.findings).toEqual([
      { code: "residual-change-document", specId: "docs/x/change-unit-2483.md" },
    ]);
    expect(evaluateChangeClosure(allDone, { ...ctx, residualDocs: undefined }).findings).toEqual([
      { code: "impact-unverifiable" },
    ]);
    expect(findResidualChangeDocs(undefined)).toBeUndefined();
    const reviewerExamples = [
      "notes/2483-change.md",
      "2483-change.md",
      "product/parts/skills/change-unit-2483.md",
      "change-unit-2483.md",
    ];
    const subdir = ["docs/notes/2483-change.md", "docs/changes/2483.md", "docs/sub/x/y.md"];
    const outside = ["src/notes.md", ".claude/x.json", "unknown.bin", "README.md"];
    for (const f of [...reviewerExamples, ...subdir, ...outside]) {
      expect(findResidualChangeDocs([f])).toEqual([f]);
    }
    expect(
      findResidualChangeDocs([
        "dev/docs/design/harness/L6-function-design/a.md",
        "docs/test-design/harness/b.md",
        "docs/governance/c.md",
        "src/change/d.ts",
        "dev/tests/e.test.ts",
        "dev/scripts/f.ts",
        ".github/workflows/g.yml",
        "package.json",
        "package-lock.json",
        ".gitignore",
      ]),
    ).toEqual([]);
  });
});

describe("residual document bypass matrix (U-CHGUNIT-008)", () => {
  const allDone = attachImpactBlock("", renderImpactBlock(result)).replace(/- \[ \]/g, "- [x]");
  const bypasses = [
    // 未知の文書形式 (拡張子 allowlist 外)
    "src/change-unit-2483.adoc",
    "src/change-unit-2483.html",
    "src/notes.org",
    "dev/tests/notes.docx",
    "dev/scripts/readme.pdf",
    ".github/notes.md",
    // 大文字小文字
    "src/notes.MD",
    "src/Notes.Md",
    "src/index.TS",
    "docs/design/x.MD",
    "dev/docs/design/x.MD",
    "dev/docs/test-design/example.MD",
    "dev/docs/notes/example.md",
    "dev/docs/archive/example.md",
    "dev/docs/designs/example.md",
    "dev/docs/design/../example.md",
    "dev/docs/design/change-unit-2483.md",
    "Dev/docs/design/x.md",
    "dev/Docs/design/x.md",
    // 二重拡張子・バックアップ
    "src/notes.md.bak",
    "src/notes.md.ts",
    "src/notes.adoc.json",
    "docs/design/x.md.bak",
    "dev/docs/design/x.md.bak",
    "docs/governance/x.md.orig",
    // 拡張子なし・隠し file
    "src/NOTES",
    "dev/scripts/git-hooks/notes",
    "dev/scripts/ut-tdd.md",
    "src/change-unit-2483",
    "docs/design/NOTES",
    "dev/docs/design/NOTES",
    "dev/tests/.notes",
    // 置き場の差異・root・別 directory
    "docs/change-unit-2483.md",
    "Docs/design/x.md",
    "DOCS/design/x.md",
    "docs/designs/x.md",
    "docs/design",
    "src.md",
    // 名前だけで識別する (置き場・拡張子に関わらず)
    "docs/design/harness/change-unit-2483.md",
    "docs/governance/2483-change.md",
    "src/change/change-unit-2483.ts",
    "dev/tests/chg2483.test.ts",
    // path の正規化崩れ・迂回
    "src/../notes.adoc",
    "dev/tests/../notes.ts",
    "dev/scripts/../notes.ts",
    "dev/tests/notes.md",
    "dev/scripts/change-unit-2483.ts",
    // 移動後 root の境界偽装 (許可拡張子を保つ)
    "dev/release/x.ts",
    "dev/docs/notes/x.ts",
    "dev/src/x.ts",
    "Dev/tests/x.ts",
    "dev/Tests/x.ts",
    "dev/test/x.ts",
    "dev/scripts2/x.mjs",
    // 移動後の完全一致例外以外は許可しない
    "dev/scripts/git-hooks/other",
    "dev/scripts/git-hooks/other",
    "packages/vitest.config.ts",
    "dev/packages/vitest.config.ts",
    "packages/a/.gitignore",
    "packages/dev/vitest.config.ts",
    "docs/design/../../notes.md",
    "docs/design/./x.md",
    "docs//design/x.md",
    "src//x.ts",
    "/src/x.ts",
    "src/x.md.",
    "src/x.ts ",
    "src/x.ts:notes.md",
    "src/x.md:y.ts",
    "src/x.ts::$DATA",
    "src/x\u0000.ts",
  ];

  it("U-CHGUNIT-008 registers both migrated code roots explicitly", () => {
    expect(CODE_ROOTS).toEqual(expect.arrayContaining(["dev/tests/", "dev/scripts/"]));
  });

  it.each([
    "dev/tests/example.test.ts",
    "dev/tests/example.mjs",
    "dev/scripts/example.mjs",
    "dev/docs/design/harness/example.md",
    "dev/docs/test-design/harness/example.json",
    "dev/docs/governance/example.yml",
    "dev/scripts/git-hooks/commit-msg",
    "dev/scripts/git-hooks/pre-push",
    "dev/scripts/ut-tdd",
    "dev/scripts/git-hooks/commit-msg",
    "dev/scripts/git-hooks/pre-push",
    "dev/scripts/ut-tdd",
    "vitest.config.ts",
    "dev/vitest.config.ts",
  ])("U-CHGUNIT-008 individually allows %s", (path) => {
    expect(findResidualChangeDocs([path])).toEqual([]);
  });

  it.each(bypasses)("U-CHGUNIT-008 flags %s and closure fails", (f) => {
    expect(findResidualChangeDocs([f])).toEqual([f]);
    const v = evaluateChangeClosure(allDone, { ...ctx, residualDocs: findResidualChangeDocs([f]) });
    expect(v.ok).toBe(false);
    expect(v.findings).toEqual([{ code: "residual-change-document", specId: f }]);
  });

  it("U-CHGUNIT-008 flags every bypass even mixed with legitimate files and keeps order", () => {
    const mixed = ["src/a.ts", ...bypasses, "package.json"];
    expect(findResidualChangeDocs(mixed)).toEqual(bypasses);
  });

  it("U-CHGUNIT-008 backslash separators are normalised before judging", () => {
    expect(findResidualChangeDocs(["src\\change-unit-2483.adoc"])).toEqual([
      "src/change-unit-2483.adoc",
    ]);
    expect(findResidualChangeDocs(["src\\change\\a.ts", "docs\\design\\x.md"])).toEqual([]);
  });

  it("U-CHGUNIT-008 explicit allowlist still passes real canon, code and config files", () => {
    expect(
      findResidualChangeDocs([
        "dev/docs/design/harness/L6-function-design/change-unit-impact.md",
        "dev/docs/design/harness/L6-function-design/change-unit-impact.md",
        "dev/docs/test-design/harness/b.md",
        "dev/docs/governance/c.md",
        "dev/docs/design/example.json",
        "dev/docs/test-design/example.yml",
        "dev/docs/governance/doc-split-baseline.json",
        "docs/governance/x.mjs",
        "src/change/residual-docs.ts",
        "src/.gitkeep",
        "dev/tests/fixtures/a.json",
        "dev/scripts/run.mjs",
        "dev/scripts/x.ps1",
        ".github/workflows/ci.yml",
        ".editorconfig",
        "dev/scripts/git-hooks/pre-push",
        "dev/tests/a.test.ts",
        "dev/scripts/a.mjs",
        "dev/scripts/git-hooks/commit-msg",
        "dev/scripts/git-hooks/pre-push",
        "dev/scripts/ut-tdd",
        "vitest.config.ts",
        "dev/vitest.config.ts",
      ]),
    ).toEqual([]);
  });
});
