import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkTestDesignNaming } from "../src/doctor/plan-governance.ts";
import { candidatesForLine } from "../src/restructure/reference-candidates.ts";
import { planReferenceRewrites } from "../src/restructure/reference-rewrite.ts";
import { headSnapshotRoot } from "./support/workspace-roots.ts";

// statSync を path 末尾一致で失敗させる (presence() の ENOENT 以外 = unreadable の回帰用)。
const injected = vi.hoisted(() => ({ suffix: null as string | null, code: "EACCES" }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    statSync: ((path: unknown, ...rest: unknown[]) => {
      const norm = String(path).replaceAll("\\", "/");
      // 旧 root の suffix は target (dev/ 配下) に誤一致させない。
      const hit = injected.suffix?.startsWith("dev/")
        ? norm.endsWith(injected.suffix)
        : norm.endsWith(`/${injected.suffix}`) && !norm.includes("/dev/docs/");
      if (injected.suffix && hit) {
        throw Object.assign(new Error(injected.code), { code: injected.code });
      }
      return (actual.statSync as (...a: unknown[]) => unknown)(path, ...rest);
    }) as typeof actual.statSync,
  };
});
afterEach(() => {
  injected.suffix = null;
});

const READY = {
  productionRowIds: ["TPR-079"],
  transitional: [
    { id: "TRN-013", path: "docs/test-design/harness/proposal-document-coverage-routing.md" },
    { id: "TRN-014", path: "docs/test-design/harness/resource-kernel-fixture-manifest.yaml" },
  ],
};
const UNREADY_TPR = { ...READY, productionRowIds: [] };
const UNREADY_TRN016 = {
  ...READY,
  transitional: [...READY.transitional, { id: "TRN-016", path: "docs/process/" }],
};
const CURRENT = { productionRowIds: [], transitional: UNREADY_TRN016.transitional };

const REGISTRY = "layers:\n  - layer: L7\n    v31_layers: [L7]\n";
const DOC = "---\nexecuted_at_layer: L7\n---\n";

function put(root: string, rel: string, body: string): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, body);
}
function legacy(root: string, docs = ["L7-sample-test-design.md"]): void {
  put(root, "docs/process/vmodel-layer-registry.yaml", REGISTRY);
  for (const d of docs) put(root, `docs/test-design/harness/${d}`, DOC);
}
function target(root: string, docs = ["L7-sample-test-design.md"]): void {
  put(root, "dev/docs/process/vmodel-layer-registry.yaml", REGISTRY);
  for (const d of docs) put(root, `dev/docs/test-design/harness/L7-unit/${d}`, DOC);
}
const repo = () => mkdtempSync(join(tmpdir(), "tdnroot-"));
const text = (r: { messages: string[] }) => r.messages.join(";");

describe("doctor test-design-naming root wiring (#2843)", () => {
  it("CANDIDATE-U-TDNROOT-001: 旧 pair は現行 rows のまま通常 check で ok", () => {
    const root = repo();
    legacy(root);
    const r = checkTestDesignNaming(root, { placement: CURRENT });
    expect(r.ok).toBe(true);
    expect(text(r)).toContain("checked=1");
    expect(checkTestDesignNaming(root).ok).toBe(true);
  });

  it("CANDIDATE-U-TDNROOT-002: target pair は dev/ を base に docs と registry を読む", () => {
    const root = repo();
    target(root);
    const r = checkTestDesignNaming(root, { placement: READY });
    expect(r.ok).toBe(true);
    expect(text(r)).toContain("checked=1");
  });

  it("CANDIDATE-U-TDNROOT-003: 旧・target の完全 pair 混在は fallback せず ambiguous", () => {
    const root = repo();
    legacy(root);
    target(root);
    const r = checkTestDesignNaming(root, { placement: READY });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain("tdn.root_layout_ambiguous");
  });

  it("CANDIDATE-U-TDNROOT-004: 旧 pair + target 片 marker は旧 pair へ fallback せず fail", () => {
    const docsOnly = repo();
    legacy(docsOnly);
    put(docsOnly, "dev/docs/test-design/harness/L7-unit/L7-sample-test-design.md", DOC);
    expect(checkTestDesignNaming(docsOnly, { placement: READY }).ok).toBe(false);
    const regOnly = repo();
    legacy(regOnly);
    put(regOnly, "dev/docs/process/vmodel-layer-registry.yaml", REGISTRY);
    expect(checkTestDesignNaming(regOnly, { placement: READY }).ok).toBe(false);
  });

  it("CANDIDATE-U-TDNROOT-005: 各 pair の片側欠落は他段階 root で補わず fail", () => {
    const a = repo();
    put(a, "docs/test-design/harness/L7-sample-test-design.md", DOC);
    expect(checkTestDesignNaming(a).ok).toBe(false);
    const b = repo();
    put(b, "docs/process/vmodel-layer-registry.yaml", REGISTRY);
    expect(checkTestDesignNaming(b).ok).toBe(false);
    const c = repo();
    put(c, "dev/docs/test-design/harness/L7-unit/L7-sample-test-design.md", DOC);
    expect(text(checkTestDesignNaming(c, { placement: READY }))).toContain(
      "tdn.root_layout_incomplete",
    );
    const d = repo();
    put(d, "dev/docs/process/vmodel-layer-registry.yaml", REGISTRY);
    expect(checkTestDesignNaming(d, { placement: READY }).ok).toBe(false);
  });

  it("CANDIDATE-U-TDNROOT-006: pair 無しは incomplete、空の target docs は zero_targets", () => {
    const empty = repo();
    const r = checkTestDesignNaming(empty);
    expect(r.ok).toBe(false);
    expect(text(r)).toContain("tdn.root_layout_incomplete");
    const root = repo();
    target(root, []);
    mkdirSync(join(root, "dev/docs/test-design/harness"), { recursive: true });
    const z = checkTestDesignNaming(root, { placement: READY });
    expect(z.ok).toBe(false);
    expect(text(z)).toContain("tdn.zero_targets");
  });

  it("CANDIDATE-U-TDNROOT-007: target registry 不正は旧 root へ移らず fail", () => {
    const root = repo();
    target(root);
    put(root, "dev/docs/process/vmodel-layer-registry.yaml", "layers: [");
    put(root, "docs/process/vmodel-layer-registry.yaml", REGISTRY);
    expect(checkTestDesignNaming(root, { placement: READY }).ok).toBe(false);
    const bad = repo();
    target(bad);
    put(bad, "dev/docs/process/vmodel-layer-registry.yaml", "layers: [");
    const r = checkTestDesignNaming(bad, { placement: READY });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain("tdn.registry_unreadable");
  });

  it("CANDIDATE-U-TDNROOT-008: 通常 mode は件数を固定せず doc 追加・退役で checked が変わる", () => {
    const root = repo();
    legacy(root, ["L7-a-test-design.md", "L7-b-test-design.md"]);
    expect(text(checkTestDesignNaming(root))).toContain("checked=2");
    legacy(root, ["L7-c-test-design.md"]);
    expect(text(checkTestDesignNaming(root))).toContain("checked=3");
  });

  it("CANDIDATE-U-TDNROOT-010: 期待件数を渡したときだけ tdn.count_mismatch (doctor 側)", () => {
    const root = repo();
    target(root);
    const ok = checkTestDesignNaming(root, { placement: READY, expectedChecked: 1 });
    expect(ok.ok).toBe(true);
    const r = checkTestDesignNaming(root, { placement: READY, expectedChecked: 2 });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain("tdn.count_mismatch");
  });

  it("CANDIDATE-U-TDNROOT-013: 旧 root の登録済み TRN 残留だけなら target pair を選び checked に混ぜない", () => {
    const root = repo();
    target(root);
    put(root, "docs/test-design/harness/proposal-document-coverage-routing.md", "x");
    put(root, "docs/test-design/harness/resource-kernel-fixture-manifest.yaml", "x");
    const r = checkTestDesignNaming(root, { placement: READY });
    expect(r.ok).toBe(true);
    expect(text(r)).toContain("checked=1");
  });

  it("CANDIDATE-U-TDNROOT-014: 旧 root が無い target-only も選択できる", () => {
    const root = repo();
    target(root);
    expect(checkTestDesignNaming(root, { placement: READY }).ok).toBe(true);
  });

  it("CANDIDATE-U-TDNROOT-016: 近似名・unknown・現役 doc の旧残留は tdn.root_layout_residual_invalid", () => {
    for (const name of [
      "proposal-document-coverage-routing-copy.md",
      "resource-kernel-fixture-manifest-backup.yaml",
      "retained.md",
      "L7-extra-test-design.md",
    ]) {
      const root = repo();
      target(root);
      put(root, `docs/test-design/harness/${name}`, "x");
      const r = checkTestDesignNaming(root, { placement: READY });
      expect(r.ok).toBe(false);
      expect(text(r)).toContain("tdn.root_layout_residual_invalid");
    }
  });

  it("CANDIDATE-U-TDNROOT-017: 旧 registry 混在と TRN-016 現役 / TPR-079 未実装は target を未準備として拒否", () => {
    const mixed = repo();
    target(mixed);
    put(mixed, "docs/process/vmodel-layer-registry.yaml", REGISTRY);
    expect(text(checkTestDesignNaming(mixed, { placement: READY }))).toContain(
      "tdn.root_layout_ambiguous",
    );
    const trn = repo();
    target(trn);
    expect(text(checkTestDesignNaming(trn, { placement: UNREADY_TRN016 }))).toContain(
      "tdn.root_layout_target_unready",
    );
    expect(text(checkTestDesignNaming(trn, { placement: UNREADY_TPR }))).toContain(
      "tdn.root_layout_target_unready",
    );
    const defaultReady = repo();
    target(defaultReady);
    const ordinary = checkTestDesignNaming(defaultReady);
    expect(ordinary.ok).toBe(true);
    expect(text(ordinary)).toContain("checked=1");
  });

  it("CANDIDATE-U-TDNROOT-004: 旧 pair に target の異種型 path (通常 file) があれば fail", () => {
    const root = repo();
    legacy(root);
    put(root, "dev/docs/test-design/harness", "file");
    expect(checkTestDesignNaming(root, { placement: READY }).ok).toBe(false);
    const reg = repo();
    legacy(reg);
    put(reg, "dev/docs/process/vmodel-layer-registry.yaml/x", "x");
    expect(checkTestDesignNaming(reg, { placement: READY }).ok).toBe(false);
  });

  it("CANDIDATE-U-TDNROOT-016: 準備済み target pair に旧 root 位置の通常 file が残れば residual_invalid", () => {
    const root = repo();
    target(root);
    put(root, "docs/test-design/harness", "file");
    const r = checkTestDesignNaming(root, { placement: READY });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain("tdn.root_layout_residual_invalid");
  });

  it("CANDIDATE-U-TDNROOT-017: 旧 registry 位置が通常 file でない場合も target と混在として拒否", () => {
    const root = repo();
    target(root);
    put(root, "docs/process/vmodel-layer-registry.yaml/x", "x");
    expect(text(checkTestDesignNaming(root, { placement: READY }))).toContain(
      "tdn.root_layout_ambiguous",
    );
  });

  it("CANDIDATE-U-TDNROOT-004: target registry が directory (配下に file あり) なら旧 pair へ fallback せず fail", () => {
    const root = repo();
    put(root, "dev/docs/process/vmodel-layer-registry.yaml/inner.yaml", REGISTRY);
    put(root, "dev/docs/test-design/harness/L7-unit/L7-sample-test-design.md", DOC);
    const r = checkTestDesignNaming(root, { placement: READY });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain("tdn.root_layout_incomplete");
    const withLegacy = repo();
    legacy(withLegacy);
    put(withLegacy, "dev/docs/process/vmodel-layer-registry.yaml/inner.yaml", REGISTRY);
    expect(checkTestDesignNaming(withLegacy, { placement: READY }).ok).toBe(false);
  });

  it("CANDIDATE-U-TDNROOT-016: 準備済み target pair + 旧 registry 位置が directory でも拒否", () => {
    const root = repo();
    target(root);
    put(root, "docs/process/vmodel-layer-registry.yaml/inner.yaml", REGISTRY);
    expect(checkTestDesignNaming(root, { placement: READY }).ok).toBe(false);
  });

  it.each([
    "EACCES",
    "EIO",
    "ENOTDIR",
  ])("CANDIDATE-U-TDNROOT-020: stat が %s (ENOENT 以外) なら absent 扱いせず unreadable で fail し旧 pair へ fallback しない", (code) => {
    injected.code = code;
    // target docs が読めない: 旧 pair が健全でも fallback せず root_layout_unreadable。
    const t = repo();
    legacy(t);
    injected.suffix = "dev/docs/test-design/harness";
    const rt = checkTestDesignNaming(t, { placement: READY });
    expect(rt.ok).toBe(false);
    expect(text(rt)).toContain("tdn.root_layout_unreadable");
    // target registry が読めない場合も同様。
    const g = repo();
    legacy(g);
    injected.suffix = "dev/docs/process/vmodel-layer-registry.yaml";
    const rg = checkTestDesignNaming(g, { placement: READY });
    expect(rg.ok).toBe(false);
    expect(text(rg)).toContain("tdn.root_layout_unreadable");
    // target 無しで旧 pair 側が読めない: 空扱いにせず unreadable。
    const l = repo();
    legacy(l);
    injected.suffix = "docs/test-design/harness";
    const rl = checkTestDesignNaming(l, { placement: READY });
    expect(rl.ok).toBe(false);
    expect(text(rl)).toContain("tdn.root_layout_unreadable");
    // target 選択後の旧 root 残留 dir が読めない: residual_unreadable。
    const r = repo();
    target(r);
    injected.suffix = "docs/test-design/harness";
    const rr = checkTestDesignNaming(r, { placement: READY });
    expect(rr.ok).toBe(false);
    expect(text(rr)).toContain("tdn.root_layout_residual_unreadable");
  });
});

describe("CANDIDATE-U-TDN-ROOT-LITERAL: codemod fails closed on post-move literal targets", () => {
  const source = readFileSync(
    join(headSnapshotRoot(), "src/doctor/test-design-naming-root.ts"),
    "utf8",
  );
  const lineOf = (name: string): string => {
    const line = source.split("\n").find((l) => l.startsWith(`const ${name} =`));
    if (!line) throw new Error(`missing ${name}`);
    return line;
  };
  const move = { from: "docs/process", to: "dev/docs/process", kind: "dir" as const };
  const index = { moves: [move], files: new Set<string>(), dirs: new Set<string>() };
  const plan = (line: string) => {
    const hits = candidatesForLine(line, "src/doctor/test-design-naming-root.ts", index).map(
      (c) => ({
        file: "src/doctor/test-design-naming-root.ts",
        blob: "a".repeat(40),
        offset: c.start,
        end: c.end,
        kind: c.kind,
        from: c.move.from,
        text: c.text,
      }),
    );
    return { hits, result: planReferenceRewrites({ hits, moves: [move], resolutions: [] }) };
  };

  it("TARGET_REGISTRY literal is ambiguous and the plan is rewrite_unresolved", () => {
    const { hits, result } = plan(lineOf("TARGET_REGISTRY"));
    expect(hits.map((h) => h.kind)).toEqual(["ambiguous"]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("rewrite_unresolved");
  });

  it("control: the pre-move OLD_REGISTRY literal is a silently rewritten path", () => {
    const { hits, result } = plan(lineOf("OLD_REGISTRY"));
    expect(hits.map((h) => h.kind)).toEqual(["path"]);
    expect(result.ok).toBe(true);
  });
});
