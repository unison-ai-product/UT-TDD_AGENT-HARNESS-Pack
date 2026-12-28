/**
 * ③テスト設計 doc の右腕層命名標準 lint (PLAN-RECOVERY-09 Step 5、再発防止)。
 *
 * docs/test-design/harness/ 直下の doc filename は `L<右腕層>-<kebab>-test-design.md`
 * (右腕層 = L7 谷 / L8 / L9 / L10 / L12 / L14) に従い、frontmatter `executed_at_layer` が
 * filename の層と一致しなければならない。左腕層命名 (旧 L1-operational / L3-acceptance) の
 * 再流入と、標準外 doc の無断追加を fail-close で防ぐ。Markdown 判定は大文字拡張子
 * (`.MD`) も対象に取り込み (`isMarkdown`)、拡張子の大文字化で検査を素通りする穴を塞ぐ。
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import YAML from "yaml";

export interface TestDesignDocEntry {
  /** basename (例 `L8-integration-test-design.md`)。 */
  name: string;
  /** frontmatter `executed_at_layer` の値 (欠落は null)。 */
  executedAtLayer: string | null;
  /** 配置段階。旧配置 (直下) か目標配置 (層 directory の下)。省略は旧配置。 */
  placement?: "legacy" | "target";
  /** 目標配置の層 directory の層 (例 `L11`)。 */
  dirLayer?: string;
  /** 列挙時に見つかった違反 (`tdn.root_missing` / `tdn.unknown_dir`)。文書ではなく `checked` に数えない。 */
  loadViolation?: string;
}

export interface TestDesignNamingResult {
  ok: boolean;
  checked: number;
  violations: string[];
}

/** registry から導いた許可層。読めないときは `unreadable` で空集合。 */
export interface TestDesignLayerSets {
  legacy: Set<string>;
  target: Set<string>;
  /** 目標配置のcoverage必須層。許可層のうち registry の `v31_layers` が空でない層 (新設の L8 は含まない)。 */
  targetCoverage: Set<string>;
  unreadable?: boolean;
}

export interface TestDesignNamingOptions {
  /** 移動表と base_commit から導いた期待件数。渡したときだけ `checked` と照合する。 */
  expectedChecked?: number;
}

const TEST_DESIGN_DIR = "docs/test-design/harness";
const LAYER_REGISTRY_PATH = "docs/process/vmodel-layer-registry.yaml";

/** test-design を持たない層 (L13 は gate 証跡の設計であり test-design ではない)。 */
const NON_TEST_DESIGN_LAYERS = new Set(["L13"]);

/**
 * 標準命名の対象外として明示許可する doc (routing 等、テスト設計本体ではない)。
 * README.md は現時点で未実在だが、index doc 追加を見込んだ forward-looking exemption。
 */
const ALLOWED_NON_STANDARD = new Set(["README.md", "proposal-document-coverage-routing.md"]);

/** 連続ハイフンを許さない kebab core (層 prefix と `-test-design.md` suffix の間)。 */
const NAMING_PATTERN = /^(L\d+)-[a-z0-9]+(?:-[a-z0-9]+)*-test-design\.md$/;
const LAYER_DIR_PATTERN = /^(L\d+)-[a-z0-9]+(?:-[a-z0-9]+)*$/;

const UNREADABLE: () => TestDesignLayerSets = () => ({
  legacy: new Set(),
  target: new Set(),
  targetCoverage: new Set(),
  unreadable: true,
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string");
}

/** registry (parse 結果、未検証) から許可層を導く。層の一覧は複製しない。構造が 1 行でも不正なら unreadable。 */
export function testDesignLayerSets(registry: unknown): TestDesignLayerSets {
  if (!isRecord(registry) || !Array.isArray(registry.layers) || registry.layers.length === 0) {
    return UNREADABLE();
  }
  const retiredRows = registry.retired_layers ?? [];
  if (!Array.isArray(retiredRows)) return UNREADABLE();
  const retired = new Set<string>();
  for (const row of retiredRows) {
    if (!isRecord(row) || typeof row.v31_layer !== "string") return UNREADABLE();
    retired.add(row.v31_layer);
  }
  const target = new Set<string>();
  const targetCoverage = new Set<string>();
  const legacy = new Set<string>();
  for (const entry of registry.layers) {
    if (!isRecord(entry) || typeof entry.layer !== "string") return UNREADABLE();
    const v31 = entry.v31_layers;
    // 新設層は明示の [] だけで表す。欠落・null は新設層に見せかけた coverage 欠落になるため読めない扱い。
    if (!isStringArray(v31)) return UNREADABLE();
    if (!NON_TEST_DESIGN_LAYERS.has(entry.layer)) {
      target.add(entry.layer);
      if (v31.length > 0) targetCoverage.add(entry.layer);
    }
    for (const l of v31) {
      if (!retired.has(l) && !NON_TEST_DESIGN_LAYERS.has(l)) legacy.add(l);
    }
  }
  if (target.size === 0) return UNREADABLE();
  return { legacy, target, targetCoverage };
}

export function loadTestDesignLayerSets(repoRoot = process.cwd()): TestDesignLayerSets {
  try {
    return testDesignLayerSets(
      YAML.parse(readFileSync(resolve(repoRoot, LAYER_REGISTRY_PATH), "utf8")),
    );
  } catch {
    return UNREADABLE();
  }
}

/** frontmatter (先頭 `---`...`---`) 内に限定し、trailing comment / quote を許容して値抽出。 */
function executedAtLayerOf(content: string): string | null {
  const fm = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const scope = fm ? fm[1] : content;
  const m = scope.match(/^executed_at_layer:\s*(\S+?)\s*(?:#.*)?$/m);
  return m ? m[1].replace(/^["']|["']$/g, "") : null;
}

/** Markdown 判定は大文字拡張子 (`.MD`) も含める (case-bypass の fail-close 穴を塞ぐ)。 */
function isMarkdown(name: string): boolean {
  return name.toLowerCase().endsWith(".md");
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** dir 配下の `.md` を再帰的に列挙する (相対 path、sort 済み)。 */
function markdownFilesUnder(dir: string): string[] {
  const found: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const full = resolve(dir, name);
    if (isDirectory(full)) found.push(...markdownFilesUnder(full));
    else if (isMarkdown(name)) found.push(full);
  }
  return found;
}

function entryOf(
  path: string,
  placement: "legacy" | "target",
  dirLayer?: string,
): TestDesignDocEntry {
  const name = path.split(/[\\/]/).pop() ?? path;
  return {
    name,
    executedAtLayer: executedAtLayerOf(readFileSync(path, "utf8")),
    placement,
    ...(dirLayer ? { dirLayer } : {}),
  };
}

/** 旧配置 (直下) と目標配置 (層 directory) の両方を列挙する。例外を投げない。 */
export function loadTestDesignDocs(repoRoot = process.cwd()): TestDesignDocEntry[] {
  const dir = resolve(repoRoot, TEST_DESIGN_DIR);
  const problem = (loadViolation: string): TestDesignDocEntry => ({
    name: loadViolation,
    executedAtLayer: null,
    loadViolation,
  });
  if (!existsSync(dir) || !isDirectory(dir)) return [problem("tdn.root_missing")];
  const docs: TestDesignDocEntry[] = [];
  try {
    for (const name of readdirSync(dir).sort()) {
      const full = resolve(dir, name);
      if (!isDirectory(full)) {
        if (isMarkdown(name)) docs.push(entryOf(full, "legacy"));
        continue;
      }
      const layerDir = name.match(LAYER_DIR_PATTERN);
      const files = markdownFilesUnder(full);
      if (!layerDir) {
        if (files.length > 0) docs.push(problem(`tdn.unknown_dir: ${name}`));
        continue;
      }
      for (const file of files) docs.push(entryOf(file, "target", layerDir[1]));
    }
  } catch {
    return [problem("tdn.root_missing")];
  }
  return docs;
}

function layerErrors(doc: TestDesignDocEntry, layer: string, allowed: Set<string>): string | null {
  if (!allowed.has(layer)) {
    return `${doc.name}: 層 ${layer} は右腕層でない (③テスト設計は右腕層所属、左腕層命名は PLAN-RECOVERY-09 で撤去済み)`;
  }
  if (doc.placement === "target") {
    if (doc.dirLayer !== layer || doc.executedAtLayer !== layer) {
      return `${doc.name}: tdn.dir_layer_mismatch (directory 層=${doc.dirLayer ?? "(なし)"} / filename 層=${layer} / executed_at_layer=${doc.executedAtLayer ?? "(欠落)"})`;
    }
    return null;
  }
  if (doc.executedAtLayer !== layer) {
    return `${doc.name}: frontmatter executed_at_layer=${doc.executedAtLayer ?? "(欠落)"} が filename 層 ${layer} と不一致`;
  }
  return null;
}

export function analyzeTestDesignNaming(
  docs: TestDesignDocEntry[],
  layers: TestDesignLayerSets,
  options: TestDesignNamingOptions = {},
): TestDesignNamingResult {
  const violations: string[] = [];
  if (layers.unreadable) violations.push("tdn.registry_unreadable");
  const covered = new Set<string>();
  let checked = 0;
  let targetStage = false;
  for (const doc of docs) {
    if (doc.loadViolation) {
      violations.push(doc.loadViolation);
      continue;
    }
    if (doc.placement !== "target" && ALLOWED_NON_STANDARD.has(doc.name)) continue;
    checked += 1;
    if (doc.placement === "target") targetStage = true;
    const m = doc.name.match(NAMING_PATTERN);
    if (!m) {
      const allowedNames = [...(doc.placement === "target" ? layers.target : layers.legacy)].join(
        "/",
      );
      violations.push(
        `${doc.name}: 命名標準外 (正: L<右腕層>-<kebab>-test-design.md、右腕層=${allowedNames})`,
      );
      continue;
    }
    const layer = m[1];
    const allowed = doc.placement === "target" ? layers.target : layers.legacy;
    const error = layerErrors(doc, layer, allowed);
    if (error) violations.push(error);
    else covered.add(layer);
  }
  if (checked === 0) violations.push("tdn.zero_targets: 検査対象の test-design 文書が 0 件");
  if (!layers.unreadable) {
    for (const layer of targetStage ? layers.targetCoverage : layers.legacy) {
      if (!covered.has(layer) && checked > 0) violations.push(`tdn.layer_uncovered:${layer}`);
    }
  }
  if (options.expectedChecked !== undefined && options.expectedChecked !== checked) {
    violations.push(
      `tdn.count_mismatch: checked=${checked} が期待 ${options.expectedChecked} と不一致`,
    );
  }
  return { ok: violations.length === 0, checked, violations };
}

export function testDesignNamingMessages(result: TestDesignNamingResult): string[] {
  if (result.ok) {
    return [`test-design-naming - OK (checked=${result.checked}, 右腕層命名標準 準拠)`];
  }
  return [`test-design-naming - violation: ${result.violations.join("; ")}`];
}
