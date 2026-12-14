import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** 導入先の差し替え口 (#2484, UTV4-FR-087)。強める方向だけを許し、弱める差し替えは読み込みで拒否する。 */

export const OVERRIDES_DIR = join(".ut-tdd", "overrides");

export type ThresholdDirection = "max" | "min";
export interface ControlBaseline {
  readonly thresholds: Readonly<Record<string, { value: number; direction: ThresholdDirection }>>;
}

/** 値は現行 gate の値 (code-size src 500 / doc-split topic 400 / branch protection の承認数 1)。 */
export const DEFAULT_CONTROL_BASELINE: ControlBaseline = {
  thresholds: {
    "code-size.maxFileLines": { value: 500, direction: "max" },
    "doc-split.maxLines": { value: 400, direction: "max" },
    "review.minApprovals": { value: 1, direction: "min" },
  },
};

export interface OverrideDeps {
  /** ENOENT (未作成) のときだけ undefined を返す。それ以外の失敗は throw する (fail-closed)。 */
  listDir(path: string): { name: string; isFile: boolean }[] | undefined;
  readText(path: string): string;
}

export const nodeOverrideDeps: OverrideDeps = {
  listDir(path) {
    try {
      return readdirSync(path, { withFileTypes: true }).map((e) => ({
        name: e.name,
        isFile: e.isFile(),
      }));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  },
  readText: (path) => readFileSync(path, "utf8"),
};

export type OverrideRejectionReason =
  | "override_file_invalid"
  | "override_key_not_allowed"
  | "override_weakens_control"
  | "override_threshold_unknown"
  | "override_threshold_weakened"
  | "override_value_invalid"
  | "override_duplicate_key";

export interface OverrideRejection {
  file: string;
  key: string;
  reason: OverrideRejectionReason;
}

export interface EffectiveOverrides {
  thresholds: Record<string, number>;
  additionalChecks: string[];
  templates: Record<string, string>;
  glossary: Record<string, string>;
}

export type OverrideLoadResult =
  | { ok: true; effective: EffectiveOverrides }
  | { ok: false; rejections: OverrideRejection[] };

const ALLOWED_KEYS = new Set([
  "schemaVersion",
  "thresholds",
  "additionalChecks",
  "templates",
  "glossary",
]);
const WEAKENING_KEY = /^(disable|skip|bypass|waive|exempt|ignore)/i;
const WEAKENING_NAMES = new Set(["gates", "review", "merge", "checks"]);
const CHECK_ID = /^[a-z0-9][a-z0-9._-]*$/;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const stricter = (direction: ThresholdDirection, a: number, b: number): number =>
  direction === "max" ? Math.min(a, b) : Math.max(a, b);

function checkTopLevel(file: string, doc: Record<string, unknown>, out: OverrideRejection[]): void {
  for (const key of Object.keys(doc)) {
    if (WEAKENING_KEY.test(key) || WEAKENING_NAMES.has(key)) {
      out.push({ file, key, reason: "override_weakens_control" });
    } else if (!ALLOWED_KEYS.has(key)) {
      out.push({ file, key, reason: "override_key_not_allowed" });
    }
  }
  if ("schemaVersion" in doc && doc.schemaVersion !== 1) {
    out.push({ file, key: "schemaVersion", reason: "override_value_invalid" });
  }
}

/** 1 file 分の走査文脈 (coding-rule max-source-params のため object にまとめる)。 */
interface FileScan {
  file: string;
  doc: Record<string, unknown>;
  baseline: ControlBaseline;
  out: OverrideRejection[];
}

function collectThresholds(scan: FileScan, into: Record<string, number>): void {
  const { file, baseline, out } = scan;
  const value = scan.doc.thresholds;
  if (!isRecord(value)) {
    out.push({ file, key: "thresholds", reason: "override_value_invalid" });
    return;
  }
  for (const [name, raw] of Object.entries(value)) {
    const base = Object.hasOwn(baseline.thresholds, name) ? baseline.thresholds[name] : undefined;
    if (base === undefined) {
      out.push({ file, key: name, reason: "override_threshold_unknown" });
    } else if (typeof raw !== "number" || !Number.isInteger(raw)) {
      out.push({ file, key: name, reason: "override_value_invalid" });
    } else if (stricter(base.direction, raw, base.value) !== raw) {
      out.push({ file, key: name, reason: "override_threshold_weakened" });
    } else {
      const prior = Object.hasOwn(into, name) ? into[name] : raw;
      into[name] = stricter(base.direction, prior, raw);
    }
  }
}

function collectTexts(
  scan: FileScan,
  field: "templates" | "glossary",
  into: Record<string, string>,
): void {
  const { file, out } = scan;
  const value = scan.doc[field];
  if (!isRecord(value)) {
    out.push({ file, key: field, reason: "override_value_invalid" });
    return;
  }
  for (const [name, raw] of Object.entries(value)) {
    if (typeof raw !== "string") out.push({ file, key: name, reason: "override_value_invalid" });
    else if (Object.hasOwn(into, name))
      out.push({ file, key: name, reason: "override_duplicate_key" });
    else into[name] = raw;
  }
}

function collectChecks(scan: FileScan, into: Set<string>): void {
  const { file, out } = scan;
  const value = scan.doc.additionalChecks;
  if (!Array.isArray(value)) {
    out.push({ file, key: "additionalChecks", reason: "override_value_invalid" });
    return;
  }
  for (const id of value) {
    if (typeof id === "string" && CHECK_ID.test(id)) into.add(id);
    else out.push({ file, key: "additionalChecks", reason: "override_value_invalid" });
  }
}

/** `<root>/.ut-tdd/overrides/*.json` を読む。1 件でも拒否があれば有効値は返さない (fail-closed)。 */
export function loadConsumerOverrides(
  root: string,
  deps: OverrideDeps = nodeOverrideDeps,
  baseline: ControlBaseline = DEFAULT_CONTROL_BASELINE,
): OverrideLoadResult {
  const dir = join(root, OVERRIDES_DIR);
  const rejections: OverrideRejection[] = [];
  let entries: { name: string; isFile: boolean }[] | undefined;
  try {
    entries = deps.listDir(dir);
  } catch {
    return {
      ok: false,
      rejections: [{ file: OVERRIDES_DIR, key: "", reason: "override_file_invalid" }],
    };
  }
  const effective: EffectiveOverrides = {
    thresholds: {},
    additionalChecks: [],
    templates: {},
    glossary: {},
  };
  for (const [name, def] of Object.entries(baseline.thresholds))
    effective.thresholds[name] = def.value;
  const checks = new Set<string>();
  const sorted = [...(entries ?? [])].sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const entry of sorted) {
    if (!entry.isFile || !entry.name.endsWith(".json")) {
      rejections.push({ file: entry.name, key: "", reason: "override_file_invalid" });
      continue;
    }
    let doc: unknown;
    try {
      doc = JSON.parse(deps.readText(join(dir, entry.name)));
    } catch {
      rejections.push({ file: entry.name, key: "", reason: "override_file_invalid" });
      continue;
    }
    if (!isRecord(doc)) {
      rejections.push({ file: entry.name, key: "", reason: "override_file_invalid" });
      continue;
    }
    checkTopLevel(entry.name, doc, rejections);
    const scan: FileScan = { file: entry.name, doc, baseline, out: rejections };
    if ("thresholds" in doc) collectThresholds(scan, effective.thresholds);
    if ("additionalChecks" in doc) collectChecks(scan, checks);
    if ("templates" in doc) collectTexts(scan, "templates", effective.templates);
    if ("glossary" in doc) collectTexts(scan, "glossary", effective.glossary);
  }
  if (rejections.length > 0) return { ok: false, rejections };
  effective.additionalChecks = [...checks].sort();
  return { ok: true, effective };
}
