/**
 * doctor `test-design-naming` の配置 root 選択 (Issue #2843、L6 doctor-test-design-naming-root.md)。
 *
 * 旧配置 (`<root>/docs/...`) と目標配置 (`<root>/dev/docs/...`) のどちらか一意の pair を選び、
 * test-design 文書と registry を同じ base root から読む。片側の欠落・新旧混在・旧 root の未許可残留は
 * fail-close とし、別 root からの fallback をしない。通常運用では T0・移動表・固定件数に依存しない。
 */

import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  analyzeTestDesignNaming,
  loadTestDesignDocs,
  loadTestDesignLayerSets,
  type TestDesignNamingOptions,
  testDesignNamingMessages,
} from "../lint/test-design-naming.ts";
import { PRODUCTION_ROW_IDS, TRANSITIONAL_PLACEMENT_ROWS } from "../schema/file-placement-table.ts";
import { resolveVModelRoots } from "../shared/design-root.ts";

const OLD_DOCS = "docs/test-design/harness";
const OLD_REGISTRY = "docs/process/vmodel-layer-registry.yaml";
const TARGET_BASE = "dev";
const TARGET_DOCS = "dev/docs/test-design/harness";
const TARGET_REGISTRY = "dev/docs/process/vmodel-layer-registry.yaml";
const TARGET_REGISTRY_ROW_ID = "TPR-079";
const REGISTRY_TRANSITIONAL_ROW_ID = "TRN-016";

export interface TestDesignNamingRootOptions extends TestDesignNamingOptions {
  /** 配置 rows の差し替え (テスト用)。省略時は本番の rows。 */
  placement?: {
    productionRowIds: readonly string[];
    transitional: readonly { id: string; path: string }[];
  };
}

export type CheckResult = { messages: string[]; ok: boolean };

type Presence = "present" | "absent" | "unreadable" | "wrong_type";

function presence(path: string, kind: "dir" | "file"): Presence {
  try {
    const s = statSync(path);
    return (kind === "dir" ? s.isDirectory() : s.isFile()) ? "present" : "wrong_type";
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "unreadable";
  }
}

function fail(...violations: string[]): CheckResult {
  return { ok: false, messages: [`test-design-naming - violation: ${violations.join("; ")}`] };
}

/** dir 配下の全 file を base からの相対 posix path で列挙する。読めなければ throw。 */
function listFiles(base: string, rel: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(join(base, rel), { withFileTypes: true })) {
    const child = `${rel}/${e.name}`;
    if (e.isDirectory()) out.push(...listFiles(base, child));
    else out.push(child);
  }
  return out.sort();
}

/** target 配置で旧 test-design root に残ってよいのは、現役の移行行の正確な path だけ。 */
function residualViolation(
  repoRoot: string,
  transitional: readonly { path: string }[],
): string | null {
  const state = presence(join(repoRoot, OLD_DOCS), "dir");
  if (state === "unreadable") return "tdn.root_layout_residual_unreadable";
  if (state === "wrong_type")
    return `tdn.root_layout_residual_invalid: ${OLD_DOCS} が directory でない`;
  if (state === "absent") return null;
  const allowed = new Set(
    transitional.map((r) => r.path).filter((p) => p.startsWith(`${OLD_DOCS}/`)),
  );
  try {
    const bad = listFiles(repoRoot, OLD_DOCS).filter((f) => !allowed.has(f));
    return bad.length > 0 ? `tdn.root_layout_residual_invalid: ${bad.join(", ")}` : null;
  } catch {
    return "tdn.root_layout_residual_unreadable";
  }
}

function targetBlocker(repoRoot: string, opts: TestDesignNamingRootOptions): string | null {
  const production = opts.placement?.productionRowIds ?? PRODUCTION_ROW_IDS;
  const transitional = opts.placement?.transitional ?? TRANSITIONAL_PLACEMENT_ROWS;
  if (
    !production.includes(TARGET_REGISTRY_ROW_ID) ||
    transitional.some((r) => r.id === REGISTRY_TRANSITIONAL_ROW_ID)
  ) {
    return `tdn.root_layout_target_unready: ${TARGET_REGISTRY_ROW_ID} 未実装または ${REGISTRY_TRANSITIONAL_ROW_ID} 現役`;
  }
  const docs = presence(join(repoRoot, TARGET_DOCS), "dir");
  const registry = presence(join(repoRoot, TARGET_REGISTRY), "file");
  if (docs === "unreadable" || registry === "unreadable") return "tdn.root_layout_unreadable";
  if (docs !== "present" || registry !== "present") {
    return "tdn.root_layout_incomplete: target pair の一方が欠落";
  }
  const oldRegistry = presence(join(repoRoot, OLD_REGISTRY), "file");
  if (oldRegistry !== "absent")
    return "tdn.root_layout_ambiguous: 旧 registry と target pair が混在";
  return residualViolation(repoRoot, transitional);
}

function analyze(base: string, options: TestDesignNamingOptions): CheckResult {
  const r = analyzeTestDesignNaming(
    loadTestDesignDocs(base),
    loadTestDesignLayerSets(base),
    options,
  );
  return { messages: testDesignNamingMessages(r), ok: r.ok };
}

export function checkTestDesignNamingRoot(
  repoRoot: string,
  options: TestDesignNamingRootOptions = {},
): CheckResult {
  const { placement: _placement, ...naming } = options;
  // 配置段階の候補は既存 resolver から得る。候補は証明ではなく、pair の完全検証は後段で行う。
  const resolverTarget = resolveVModelRoots(repoRoot).testDesignRoot.startsWith(`${TARGET_BASE}/`);
  const targetMarkers = [
    presence(join(repoRoot, TARGET_DOCS), "dir"),
    presence(join(repoRoot, TARGET_REGISTRY), "file"),
  ];
  if (resolverTarget || targetMarkers.some((s) => s !== "absent")) {
    const blocker = targetBlocker(repoRoot, options);
    return blocker ? fail(blocker) : analyze(join(repoRoot, TARGET_BASE), naming);
  }
  const legacy = [
    presence(join(repoRoot, OLD_DOCS), "dir"),
    presence(join(repoRoot, OLD_REGISTRY), "file"),
  ];
  if (legacy.some((s) => s === "unreadable")) return fail("tdn.root_layout_unreadable");
  if (legacy.some((s) => s === "wrong_type"))
    return fail("tdn.root_layout_incomplete: 旧 pair の path が想定外の種類");
  if (legacy.every((s) => s === "absent")) {
    return fail("tdn.root_layout_incomplete: 旧・target どちらの pair も無い");
  }
  // 旧配置。片側欠落は既存 loader の tdn.root_missing / tdn.registry_unreadable で fail する。
  return analyze(repoRoot, naming);
}
