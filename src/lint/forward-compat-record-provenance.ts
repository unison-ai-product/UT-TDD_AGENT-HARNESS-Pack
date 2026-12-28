/**
 * 2.0.0 互換の予約: 記録の書き手の欄 (`writer`) の検査。UTV4-AC-111 (a)。
 * 契約: dev/docs/design/harness/L6-function-design/forward-compat-reservation.md §3・§4。
 * 純関数。file・process・時刻に触れず、入力を書き換えず、例外を投げない。
 */

export interface RecordProvenanceFinding {
  rule: string;
  subject: string;
  field?: string;
}

export interface RecordProvenanceRecord {
  path: string;
  schema_id: string;
  raw: unknown;
}

export interface RecordProvenanceInput {
  registry: unknown;
  records: RecordProvenanceRecord[];
}

const OPERATOR_ID = /^op_[0-9a-f]{16}$/;
const MACHINE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PROVIDERS = new Set<string>(["claude", "codex"]);

/** code point 昇順の比較 (UTF-16 の比較と違い、surrogate pair を 1 文字として扱う)。 */
export function compareCodePoints(a: string, b: string): number {
  const left = [...a];
  const right = [...b];
  const length = Math.min(left.length, right.length);
  for (let i = 0; i < length; i++) {
    const delta = (left[i] ?? "").codePointAt(0) ?? 0;
    const other = (right[i] ?? "").codePointAt(0) ?? 0;
    if (delta !== other) return delta - other;
  }
  return left.length - right.length;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function familyIds(registry: unknown): Set<string> {
  const ids = new Set<string>();
  if (!isRecord(registry) || !Array.isArray(registry.families)) return ids;
  for (const family of registry.families) {
    if (isRecord(family) && typeof family.schema_id === "string") ids.add(family.schema_id);
  }
  return ids;
}

/** 検査対象の欄。順序は評価順 (欠落 → 個人識別子の形 → 形違反)。 */
function fieldValues(writer: Record<string, unknown>): [string, unknown][] {
  const lane = isRecord(writer.lane) ? writer.lane : {};
  return [
    ["operator_id", writer.operator_id],
    ["machine_id", writer.machine_id],
    ["lane.provider", lane.provider],
    ["lane.session_id", lane.session_id],
  ];
}

function isPiiShaped(value: unknown): boolean {
  return typeof value === "string" && (/[@\\/]/.test(value) || /\s/.test(value));
}

function isWellFormed(field: string, value: unknown): boolean {
  if (field === "operator_id") return typeof value === "string" && OPERATOR_ID.test(value);
  if (field === "machine_id") return typeof value === "string" && MACHINE_ID.test(value);
  if (field === "lane.provider") return typeof value === "string" && PROVIDERS.has(value);
  return typeof value === "string" && SESSION_ID.test(value);
}

/** 1 record を評価し、最初に当たる finding を返す (なければ null)。 */
function checkOne(record: RecordProvenanceRecord): RecordProvenanceFinding | null {
  const subject = record.path;
  const raw = record.raw;
  if (!isRecord(raw) || raw.schema_id === undefined || raw.schema_revision === undefined) {
    return { rule: "record-envelope-missing", subject };
  }
  if (!isRecord(raw.writer)) return { rule: "record-writer-missing", subject };
  const values = fieldValues(raw.writer);
  const missing = values.find(([, value]) => value === undefined);
  if (missing) return { rule: "record-writer-field-missing", subject, field: missing[0] };
  const pii = values.find(([, value]) => isPiiShaped(value));
  if (pii) return { rule: "record-writer-pii-shaped", subject, field: pii[0] };
  const malformed = values.find(([field, value]) => !isWellFormed(field, value));
  if (malformed) return { rule: "record-writer-field-malformed", subject, field: malformed[0] };
  return null;
}

/** 登録簿の family に属する記録の書き手の欄を検査する。finding は (rule, subject) の code point 昇順。 */
export function checkRecordProvenance(input: RecordProvenanceInput): RecordProvenanceFinding[] {
  const families = familyIds(input.registry);
  const findings: RecordProvenanceFinding[] = [];
  for (const record of input.records) {
    if (!families.has(record.schema_id)) continue;
    const finding = checkOne(record);
    if (finding) findings.push(finding);
  }
  return findings.sort(
    (a, b) => compareCodePoints(a.rule, b.rule) || compareCodePoints(a.subject, b.subject),
  );
}
