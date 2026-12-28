// L6: dev/docs/design/harness/L6-function-design/l8-discrepancy-register.md (#2481, UTV4-FR-067 / AC-080)。
// L8 の as-built 照合で見つけた食い違いの振り分け register を検査し、リリース前 gate の判定を返す純関数。
// file を読まず、入力を書き換えず、family の強証明はしない (記録値を突き合わせるだけ)。

export interface DiscrepancyRegisterResult {
  ok: boolean;
  findings: string[];
  count: number;
}

const SCHEMA_VERSION = "ut-tdd.l8-discrepancy-register/v1";
const DESTINATIONS = ["fix_implementation", "backfill_design", "escalate_design_decision"];
const PENDING = "pending";
const FAMILIES = ["claude", "codex"];
const REQUIRED_KEYS = [
  "id",
  "summary",
  "design_ref",
  "as_built_ref",
  "author_family",
  "disposition",
];
const ROW_KEYS = [...REQUIRED_KEYS, "triager_family"];

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;

interface Row {
  id: string;
  authorFamily: string;
  disposition: string | "multiple";
  triagerFamily: string | undefined;
}

function rowKeyErrors(row: Rec, path: string): string[] {
  const errors: string[] = [];
  for (const key of Object.keys(row)) {
    if (!ROW_KEYS.includes(key)) errors.push(`dr.schema_invalid:${path}.${key} unknown key`);
  }
  for (const key of REQUIRED_KEYS) {
    if (!(key in row)) errors.push(`dr.schema_invalid:${path}.${key} required`);
  }
  return errors;
}

function textErrors(row: Rec, path: string): string[] {
  const errors: string[] = [];
  for (const key of ["id", "summary", "design_ref", "as_built_ref"]) {
    if (key in row && !isText(row[key]))
      errors.push(`dr.schema_invalid:${path}.${key} must be text`);
  }
  return errors;
}

function familyErrors(row: Rec, path: string): string[] {
  const errors: string[] = [];
  for (const key of ["author_family", "triager_family"]) {
    if (key in row && !FAMILIES.includes(row[key] as string)) {
      errors.push(`dr.schema_invalid:${path}.${key} must be one of ${FAMILIES.join("|")}`);
    }
  }
  return errors;
}

// 行き先は単一の enum 値。複数 (配列・複合文字列) は schema 不正ではなく (b) の対象にする。
function parseDisposition(value: unknown): string | "multiple" | undefined {
  const parts = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(/[\s,|]+/).filter(Boolean)
      : [];
  if (parts.length >= 2 && parts.every((p) => DESTINATIONS.includes(p as string)))
    return "multiple";
  if (typeof value === "string" && (value === PENDING || DESTINATIONS.includes(value)))
    return value;
  return undefined;
}

function rowErrors(raw: unknown, index: number): { errors: string[]; row?: Row } {
  const path = `discrepancies[${index}]`;
  if (!isRec(raw)) return { errors: [`dr.schema_invalid:${path} must be a mapping`] };
  const errors = [...rowKeyErrors(raw, path), ...textErrors(raw, path), ...familyErrors(raw, path)];
  const disposition = parseDisposition(raw.disposition);
  if ("disposition" in raw && disposition === undefined) {
    errors.push(`dr.schema_invalid:${path}.disposition must be a single destination or pending`);
  }
  if (errors.length > 0 || disposition === undefined) return { errors };
  return {
    errors,
    row: {
      id: raw.id as string,
      authorFamily: raw.author_family as string,
      disposition,
      triagerFamily: raw.triager_family as string | undefined,
    },
  };
}

function parseRegister(register: unknown): { errors: string[]; rows: Row[] } {
  if (!isRec(register))
    return { errors: ["dr.schema_invalid:register must be a mapping"], rows: [] };
  const errors: string[] = [];
  for (const key of Object.keys(register)) {
    if (key !== "schema_version" && key !== "discrepancies") {
      errors.push(`dr.schema_invalid:${key} unknown key`);
    }
  }
  if (register.schema_version !== SCHEMA_VERSION) {
    errors.push(`dr.schema_invalid:schema_version must be ${SCHEMA_VERSION}`);
  }
  const list = register.discrepancies;
  if (!Array.isArray(list)) {
    errors.push("dr.schema_invalid:discrepancies must be an array");
    return { errors, rows: [] };
  }
  const rows: Row[] = [];
  list.forEach((raw, index) => {
    const parsed = rowErrors(raw, index);
    errors.push(...parsed.errors);
    if (parsed.row) rows.push(parsed.row);
  });
  return { errors, rows };
}

function rowFindings(row: Row): string[] {
  if (row.disposition === PENDING) return [`dr.unresolved:${row.id}`];
  const findings: string[] = [];
  if (row.disposition === "multiple") findings.push(`dr.multiple_destinations:${row.id}`);
  if (row.triagerFamily === undefined) findings.push(`dr.triager_missing:${row.id}`);
  else if (row.triagerFamily === row.authorFamily) findings.push(`dr.same_family_triage:${row.id}`);
  return findings;
}

function duplicateFindings(rows: Row[]): string[] {
  const seen = new Set<string>();
  const dup = new Set<string>();
  for (const row of rows) (seen.has(row.id) ? dup : seen).add(row.id);
  return [...dup].map((id) => `dr.duplicate_id:${id}`);
}

export function checkDiscrepancyRegister(register: unknown): DiscrepancyRegisterResult {
  const { errors, rows } = parseRegister(register);
  if (errors.length > 0) return { ok: false, findings: [...errors].sort(), count: 0 };
  const findings = [...duplicateFindings(rows), ...rows.flatMap(rowFindings)].sort();
  return { ok: findings.length === 0, findings, count: rows.length };
}
