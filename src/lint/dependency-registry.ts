/**
 * 依存の登録簿と lint の純粋関数 (issue #871、UTV4-AC-087)。
 * 契約: dev/docs/design/harness/L6-function-design/dependency-registry.md
 * 承認の検証・署名・allowlist は持たない (PO 決定 2026-12-11)。
 */

export interface RegistryEntry {
  name: string;
  version: string;
  license: string;
  purpose: string;
  decision: "adopted" | "rejected";
  /** その決定を表す PO の指示 record (V4 決定台帳の decision_id)。 */
  decision_record: string;
}

export interface DependencyRegistry {
  schema_version: "dependency-registry.v2";
  entries: RegistryEntry[];
}

export interface NewDependency {
  name: string;
  spec: string;
}

export interface DependencyRegistryInput {
  newDependencies: readonly NewDependency[];
  registry: DependencyRegistry;
  lockfileLicenses: Readonly<Record<string, string | null>>;
  /** name → 既存の出どころ検査 (UTV4-FR-001) の結果。無い名前は未検証 (false) とみなす。 */
  decisionProvenance: Readonly<Record<string, boolean>>;
}

export type DependencyRegistryRule =
  | "dependency-unregistered"
  | "dependency-rejected"
  | "dependency-registry-version-mismatch"
  | "dependency-registry-duplicate"
  | "dependency-license-mismatch"
  | "dependency-license-unverifiable"
  | "dependency-reinforcement-only"
  | "dependency-decision-provenance-unverified"
  | "dependency-registry-schema-invalid"
  | "dependency-registry-unsorted"
  | "dependency-registry-input-unreadable";

export interface DependencyRegistryFinding {
  rule: DependencyRegistryRule;
  name: string;
  message: string;
}

export interface DependencyRegistryResult {
  ok: boolean;
  findings: DependencyRegistryFinding[];
  summary: string;
}

export const DEPENDENCY_REGISTRY_SCHEMA = "dependency-registry.v2";
/** v4 の補強だけを理由とする語 (正規化後の部分一致)。追加は設計書の改訂で行う。 */
export const REINFORCEMENT_MARKERS: readonly string[] = [
  "v4の補強",
  "reinforce",
  "benchmarkonly",
  "参考",
];

const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const LOCAL_SPEC = /^(?:workspace|file|link):/;
/** SPDX の license-id。末尾の `+` (or-later) は 1 つだけ許す。 */
const LICENSE_ID = /^[A-Za-z0-9.-]+\+?$/;
/** SPDX の WITH に続く exception-id。`+` は付かない。 */
const EXCEPTION_ID = /^[A-Za-z0-9.-]+$/;

export function cmpCodePoint(a: string, b: string): number {
  const x = Array.from(a);
  const y = Array.from(b);
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) {
    const d = ((x[i] as string).codePointAt(0) ?? 0) - ((y[i] as string).codePointAt(0) ?? 0);
    if (d !== 0) return d;
  }
  return x.length - y.length;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** `package.json` の dependencies / devDependencies の name → 値。解釈できなければ null。 */
export function collectDirectDependencies(packageJsonText: string): Record<string, string> | null {
  let raw: unknown;
  try {
    raw = JSON.parse(packageJsonText);
  } catch {
    return null;
  }
  if (!isRecord(raw)) return null;
  const out: Record<string, string> = {};
  for (const key of ["dependencies", "devDependencies"] as const) {
    const section = raw[key];
    if (section === undefined) continue;
    if (!isRecord(section)) return null;
    for (const [name, spec] of Object.entries(section)) {
      if (typeof spec !== "string") return null;
      if (LOCAL_SPEC.test(spec)) continue;
      out[name] = spec;
    }
  }
  return out;
}

/** head にあって base に無い名前。名前の code point 昇順。 */
export function computeNewDependencies(
  base: Record<string, string>,
  head: Record<string, string>,
): NewDependency[] {
  return Object.keys(head)
    .filter((name) => !Object.hasOwn(base, name))
    .sort(cmpCodePoint)
    .map((name) => ({ name, spec: head[name] as string }));
}

export function normalizeLicense(license: string): string {
  return license.trim().replace(/\s+/g, " ");
}

/** SPDX の式 (ID、`+`、`WITH`、`AND` / `OR`、括弧) として解釈できるか。最小の再帰下降。 */
export function isSpdxExpression(expression: string): boolean {
  const tokens = expression.match(/\(|\)|[^\s()]+/g);
  if (tokens === null) return false;
  let pos = 0;
  const isOp = (t: string | undefined): boolean => t === "AND" || t === "OR" || t === "WITH";
  const simple = (): boolean => {
    const t = tokens[pos];
    if (t === undefined || isOp(t) || !LICENSE_ID.test(t)) return false;
    pos++;
    if (tokens[pos] === "WITH") {
      pos++;
      const e = tokens[pos];
      if (e === undefined || isOp(e) || !EXCEPTION_ID.test(e)) return false;
      pos++;
    }
    return true;
  };
  const term = (): boolean => {
    if (tokens[pos] === "(") {
      pos++;
      if (!compound()) return false;
      if (tokens[pos] !== ")") return false;
      pos++;
      return true;
    }
    return simple();
  };
  const compound = (): boolean => {
    if (!term()) return false;
    while (tokens[pos] === "AND" || tokens[pos] === "OR") {
      pos++;
      if (!term()) return false;
    }
    return true;
  };
  return compound() && pos === tokens.length;
}

export type RegistryInspection =
  | { kind: "ok"; registry: DependencyRegistry }
  | { kind: "unreadable"; detail: string }
  | { kind: "schema-invalid"; detail: string };

function inspectEntry(raw: unknown, index: number): RegistryEntry | string {
  if (!isRecord(raw)) return `entries[${index}] is not an object`;
  const { name, version, license, purpose, decision, decision_record } = raw;
  if (typeof name !== "string" || name === "") return `entries[${index}].name is required`;
  if (typeof version !== "string" || !EXACT_VERSION.test(version))
    return `${name}: version must be exact (x.y.z)`;
  if (typeof license !== "string" || !isSpdxExpression(license))
    return `${name}: license is not a valid SPDX expression`;
  if (typeof purpose !== "string" || purpose.trim() === "") return `${name}: purpose is empty`;
  if (decision !== "adopted" && decision !== "rejected")
    return `${name}: decision must be adopted or rejected`;
  if (typeof decision_record !== "string") return `${name}: decision_record is required`;
  return {
    name,
    version,
    license: normalizeLicense(license),
    purpose,
    decision,
    decision_record,
  };
}

export function inspectDependencyRegistry(sourceText: string): RegistryInspection {
  let raw: unknown;
  try {
    raw = JSON.parse(sourceText);
  } catch {
    return { kind: "unreadable", detail: "registry is not valid JSON" };
  }
  if (!isRecord(raw) || raw.schema_version !== DEPENDENCY_REGISTRY_SCHEMA)
    return { kind: "schema-invalid", detail: "schema_version must be dependency-registry.v2" };
  if (!Array.isArray(raw.entries))
    return { kind: "schema-invalid", detail: "entries must be an array" };
  const entries: RegistryEntry[] = [];
  for (const [i, e] of raw.entries.entries()) {
    const r = inspectEntry(e, i);
    if (typeof r === "string") return { kind: "schema-invalid", detail: r };
    entries.push(r);
  }
  return {
    kind: "ok",
    registry: { schema_version: DEPENDENCY_REGISTRY_SCHEMA, entries },
  };
}

/** §2 の形でなければ null。壊れた入力を空の登録簿とみなさない。 */
export function parseDependencyRegistry(sourceText: string): DependencyRegistry | null {
  const r = inspectDependencyRegistry(sourceText);
  return r.kind === "ok" ? r.registry : null;
}

function isReinforcementOnly(purpose: string): boolean {
  const n = purpose.normalize("NFKC").toLowerCase().replace(/\s+/g, "");
  return REINFORCEMENT_MARKERS.some((m) => n.includes(m));
}

const f = (
  rule: DependencyRegistryRule,
  name: string,
  message: string,
): DependencyRegistryFinding => ({ rule, name, message });

/** 新規 dependency の照合に使う lockfile license と decision provenance (coding-rule max-source-params のため object にまとめる)。 */
interface NewDependencyEvidence {
  readonly lock: Readonly<Record<string, string | null>>;
  readonly provenance: Readonly<Record<string, boolean>>;
}

function checkNewDependency(
  dep: NewDependency,
  entry: RegistryEntry,
  evidence: NewDependencyEvidence,
): DependencyRegistryFinding[] {
  const { lock, provenance } = evidence;
  const out: DependencyRegistryFinding[] = [];
  if (entry.decision === "rejected") {
    out.push(
      f(
        "dependency-rejected",
        dep.name,
        `${dep.name} は不採用と記録されている。入れない。採用へ変えるなら PO の新しい決定を受けて entry を書き換える`,
      ),
    );
    return out;
  }
  if (dep.spec !== entry.version)
    out.push(
      f(
        "dependency-registry-version-mismatch",
        dep.name,
        `${dep.name} の package.json の値 "${dep.spec}" が登録簿の version "${entry.version}" と一致しない。exact の版で固定する`,
      ),
    );
  if (provenance[dep.name] !== true)
    out.push(
      f(
        "dependency-decision-provenance-unverified",
        dep.name,
        `${dep.name} の decision_record "${entry.decision_record}" が、PO の指示 record として ${dep.name}@${entry.version} と revision に束縛されていると確認できない。PO の指示を台帳へ記録してから参照する`,
      ),
    );
  const actual = Object.hasOwn(lock, dep.name) ? lock[dep.name] : null;
  if (actual === null || actual === undefined || actual.trim() === "")
    out.push(
      f(
        "dependency-license-unverifiable",
        dep.name,
        `${dep.name} の license を package-lock.json から確認できない。lockfile を更新する`,
      ),
    );
  else if (normalizeLicense(actual) !== entry.license)
    out.push(
      f(
        "dependency-license-mismatch",
        dep.name,
        `${dep.name} の license は lockfile では "${normalizeLicense(actual)}"、登録簿では "${entry.license}"。実際の式に直す`,
      ),
    );
  return out;
}

function checkEntries(entries: readonly RegistryEntry[]): DependencyRegistryFinding[] {
  const out: DependencyRegistryFinding[] = [];
  const counts = new Map<string, number>();
  for (const e of entries) counts.set(e.name, (counts.get(e.name) ?? 0) + 1);
  for (const [name, n] of counts)
    if (n > 1)
      out.push(
        f("dependency-registry-duplicate", name, `${name} の entry が ${n} 件ある。1 件にする`),
      );
  for (let i = 1; i < entries.length; i++)
    if (
      cmpCodePoint((entries[i - 1] as RegistryEntry).name, (entries[i] as RegistryEntry).name) > 0
    ) {
      out.push(
        f(
          "dependency-registry-unsorted",
          (entries[i] as RegistryEntry).name,
          "entry を name の昇順に並べる",
        ),
      );
      break;
    }
  for (const e of entries)
    if (e.decision === "adopted" && isReinforcementOnly(e.purpose))
      out.push(
        f(
          "dependency-reinforcement-only",
          e.name,
          `${e.name} の purpose が v4 の補強だけを理由にしている。依存にせず、参考にした点だけを記録する`,
        ),
      );
  return out;
}

function unregisteredMessage(dep: NewDependency): string {
  const stub = JSON.stringify({
    name: dep.name,
    version: dep.spec,
    license: "<SPDX>",
    purpose: "<採用の理由>",
    decision: "adopted",
    decision_record: "<V4D-nnn>",
  });
  return `${dep.name} は登録簿に無い新しい依存。採否は PO にその場で確認し、結果を dev/docs/governance/dependency-registry.json に書く。雛形: ${stub}`;
}

export function analyzeDependencyRegistry(
  input: DependencyRegistryInput,
): DependencyRegistryResult {
  const { newDependencies, registry, lockfileLicenses, decisionProvenance } = input;
  const findings = checkEntries(registry.entries);
  const duplicated = new Set(
    findings.filter((x) => x.rule === "dependency-registry-duplicate").map((x) => x.name),
  );
  for (const dep of newDependencies) {
    const matches = registry.entries.filter((e) => e.name === dep.name);
    if (matches.length === 0)
      findings.push(f("dependency-unregistered", dep.name, unregisteredMessage(dep)));
    else if (!duplicated.has(dep.name))
      findings.push(
        ...checkNewDependency(dep, matches[0] as RegistryEntry, {
          lock: lockfileLicenses,
          provenance: decisionProvenance,
        }),
      );
  }
  const seen = new Set<string>();
  const unique = findings
    .filter((x) => {
      const k = `${x.rule}\u0000${x.name}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .sort((a, b) => cmpCodePoint(a.rule, b.rule) || cmpCodePoint(a.name, b.name));
  return {
    ok: unique.length === 0,
    findings: unique,
    summary: `new=${newDependencies.length} registered=${registry.entries.length} findings=${unique.length}`,
  };
}
