/**
 * 機械記録の置き場 lint の純粋関数 (issue #2476, UTV4-AC-011)。
 * 契約: dev/docs/design/harness/L6-function-design/machine-record-placement.md §2 / §3 / §4。
 * ファイルも git も読まない。I/O は record-placement-inputs.ts が担う。
 */

export type PlacementKind = "record" | "design_doc";

export interface PlacementFile {
  path: string;
  text: string;
}

export type PlacementRule =
  | "record-not-json"
  | "record-multiple-per-file"
  | "record-unreadable"
  | "placement-unreadable"
  | "design-doc-evidence-body";

export interface PlacementFinding {
  path: string;
  rule: PlacementRule;
  line: number;
}

const RECORD_PATH = /^\.ut-tdd\/review\/(?:requests|receipts)\/[^/]+$/;
// #2237 の移動後の配置 (dev/docs/...) も同じ設計文書として扱う。
const DESIGN_DOC_PATH = /^(?:dev\/)?docs\/(?:design|test-design)\/.+\.md$/;
const RECORD_KEY_LINE = /^\s*(?:receipt_id|record_id)\s*:/;
const JSON_FENCE_OPEN = /^\s*```json\b/;
const FENCE_CLOSE = /^\s*```\s*$/;

function normalizePath(path: string): string {
  return path.replaceAll("\\", "/");
}

export function classifyPlacementTarget(path: string): PlacementKind | null {
  const normalized = normalizePath(path);
  if (RECORD_PATH.test(normalized)) return "record";
  return DESIGN_DOC_PATH.test(normalized) ? "design_doc" : null;
}

function checkRecordFile(file: PlacementFile): PlacementFinding[] {
  const path = normalizePath(file.path);
  if (!path.endsWith(".json")) return [{ path, rule: "record-not-json", line: 1 }];
  let parsed: unknown;
  try {
    parsed = JSON.parse(file.text);
  } catch {
    return [{ path, rule: "record-unreadable", line: 1 }];
  }
  const many =
    Array.isArray(parsed) ||
    (parsed !== null &&
      typeof parsed === "object" &&
      Array.isArray((parsed as { records?: unknown }).records));
  return many ? [{ path, rule: "record-multiple-per-file", line: 1 }] : [];
}

function isEvidenceBody(block: string): boolean {
  return block.includes('"verdict"') && (block.includes('"digest"') || block.includes('"headSha"'));
}

function checkDesignDoc(file: PlacementFile): PlacementFinding[] {
  const path = normalizePath(file.path);
  const findings: PlacementFinding[] = [];
  const lines = file.text.split(/\r?\n/);
  let fenceStart = -1;
  let block: string[] = [];
  lines.forEach((text, index) => {
    if (fenceStart < 0) {
      if (JSON_FENCE_OPEN.test(text)) {
        fenceStart = index;
        block = [];
      } else if (RECORD_KEY_LINE.test(text)) {
        findings.push({ path, rule: "design-doc-evidence-body", line: index + 1 });
      }
      return;
    }
    if (FENCE_CLOSE.test(text)) {
      if (isEvidenceBody(block.join("\n"))) {
        findings.push({ path, rule: "design-doc-evidence-body", line: fenceStart + 1 });
      }
      fenceStart = -1;
      return;
    }
    block.push(text);
  });
  // 閉じフェンスが無いまま EOF に達した場合も、開いたままのブロックを同じ基準で検査する (fail-closed)。
  if (fenceStart >= 0 && isEvidenceBody(block.join("\n"))) {
    findings.push({ path, rule: "design-doc-evidence-body", line: fenceStart + 1 });
  }
  return findings;
}

export function comparePlacementFinding(a: PlacementFinding, b: PlacementFinding): number {
  if (a.path !== b.path) return a.path < b.path ? -1 : 1;
  if (a.rule !== b.rule) return a.rule < b.rule ? -1 : 1;
  return a.line - b.line;
}

export function checkRecordPlacement(files: readonly PlacementFile[]): PlacementFinding[] {
  const findings = files.flatMap((file) => {
    const kind = classifyPlacementTarget(file.path);
    if (kind === "record") return checkRecordFile(file);
    return kind === "design_doc" ? checkDesignDoc(file) : [];
  });
  return findings.sort(comparePlacementFinding);
}
