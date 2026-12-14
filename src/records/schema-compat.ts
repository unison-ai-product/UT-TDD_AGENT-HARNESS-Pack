interface SchemaFamily {
  schema_id: string;
  readable_versions: number[];
  writable_version: number;
  migration_ref: string | null;
}

export interface SchemaRegistry {
  registry_revision: 1;
  families: SchemaFamily[];
}

export interface Finding {
  rule: string;
  subject: string;
  reason?: string;
  schema_id?: string;
  found?: number;
  readable?: number[];
  requested?: unknown;
  writable?: number;
}

type Denied = { ok: false; finding: Finding };
type ReadOutcome = Denied | { ok: true; revision: number; record: Record<string, unknown> };
type WriteOutcome = Denied | { ok: true; revision: number; text: string };

export interface InstalledRecord {
  path: string;
  schema_id: string;
  schema_revision: number | null;
}

export interface Inventory {
  records: InstalledRecord[];
  allRecordPaths: string[];
}

export interface UpgradeDecision {
  allowStart: boolean;
  findings: Finding[];
}

export interface Backup {
  record_path: string;
  schema_id: string;
  schema_revision: number;
  backup_path: string;
  intact: boolean;
}

interface BlockedRecord {
  path: string;
  schema_id: string;
  found: number | null;
  reason: string;
}

export interface RollbackDecision {
  allow: boolean;
  readable: string[];
  restorable: string[];
  blocked: BlockedRecord[];
  unrollbackable: { schema_id: string; revisions: (number | null)[] }[];
  findings: Finding[];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function compareCodePoints(left: string, right: string): number {
  const other = right[Symbol.iterator]();
  for (const character of left) {
    const next = other.next();
    if (next.done) return 1;
    const difference = (character.codePointAt(0) ?? 0) - (next.value.codePointAt(0) ?? 0);
    if (difference !== 0) return difference;
  }
  return other.next().done ? 0 : -1;
}

function sortFindings(findings: Finding[]): Finding[] {
  return findings.sort(
    (left, right) =>
      compareCodePoints(left.rule, right.rule) ||
      compareCodePoints(left.subject, right.subject) ||
      compareCodePoints(left.reason ?? "", right.reason ?? ""),
  );
}

function invalidRegistry(subject: string, reason?: string): Finding {
  return { rule: "record-schema-registry-invalid", subject, ...(reason ? { reason } : {}) };
}

function validateFamily(family: unknown, seen: Set<string>): Finding[] {
  if (!isObject(family)) return [invalidRegistry("registry", "schema-id-format")];
  const { schema_id: id, readable_versions: versions, writable_version: writable } = family;
  const subject = typeof id === "string" ? id : "registry";
  const findings: Finding[] = [];
  if (typeof id !== "string" || !/^[a-z][a-z0-9-]*$/.test(id)) {
    findings.push(invalidRegistry(subject, "schema-id-format"));
  }
  if (typeof id === "string") {
    if (seen.has(id)) findings.push(invalidRegistry(subject, "duplicate-schema-id"));
    seen.add(id);
  }
  if (!Array.isArray(versions) || versions.length === 0) {
    findings.push(invalidRegistry(subject, "readable-empty"));
  } else if (
    !Array.from(versions).every(
      (version, index) =>
        positiveInteger(version) && (index === 0 || version > versions[index - 1]),
    )
  ) {
    findings.push(invalidRegistry(subject, "readable-not-ascending-integers"));
  }
  if (!positiveInteger(writable) || !Array.isArray(versions) || !versions.includes(writable)) {
    findings.push(invalidRegistry(subject, "writable-not-readable"));
  }
  if (family.migration_ref !== null && typeof family.migration_ref !== "string") {
    findings.push(invalidRegistry(subject, "migration-ref-type"));
  }
  return findings;
}

export function validateSchemaRegistry(registry: unknown): Finding[] {
  if (
    !isObject(registry) ||
    registry.registry_revision !== 1 ||
    !Array.isArray(registry.families)
  ) {
    return [invalidRegistry("registry")];
  }
  const seen = new Set<string>();
  return sortFindings(
    Array.from(registry.families).flatMap((family) => validateFamily(family, seen)),
  );
}

function findFamily(registry: SchemaRegistry, schemaId: string): SchemaFamily | undefined {
  return registry.families.find((family) => family.schema_id === schemaId);
}

function deny(rule: string, subject: string): Denied {
  return { ok: false, finding: { rule, subject } };
}

export function readRecord({
  registry,
  expectedSchemaId,
  raw,
  subject,
}: {
  registry: unknown;
  expectedSchemaId: string;
  raw: unknown;
  subject: string;
}): ReadOutcome {
  const [finding] = validateSchemaRegistry(registry);
  if (finding) return { ok: false, finding };
  const family = findFamily(registry as SchemaRegistry, expectedSchemaId);
  if (!family) return deny("record-schema-unknown-family", subject);
  if (
    !isObject(raw) ||
    !Object.hasOwn(raw, "schema_id") ||
    !Object.hasOwn(raw, "schema_revision")
  ) {
    return deny("record-schema-missing", subject);
  }
  if (raw.schema_id !== expectedSchemaId) return deny("record-schema-id-mismatch", subject);
  const revision = raw.schema_revision;
  if (!positiveInteger(revision)) return deny("record-schema-revision-invalid", subject);
  if (!family.readable_versions.includes(revision)) {
    return {
      ok: false,
      finding: {
        rule: "record-schema-unreadable-version",
        subject,
        found: revision,
        readable: [...family.readable_versions],
      },
    };
  }
  return { ok: true, revision, record: raw };
}

function orderedEntries(value: Record<string, unknown>): [string, unknown][] {
  return Object.entries(value).sort(([left], [right]) => compareCodePoints(left, right));
}

function collection(
  [open, close]: readonly [string, string],
  entries: string[],
  depth: number,
): string {
  if (entries.length === 0) return open + close;
  const current = "  ".repeat(depth);
  const indent = `${current}  `;
  return `${open}\n${indent}${entries.join(`,\n${indent}`)}\n${current}${close}`;
}

function encodeObject(entries: [string, unknown][], depth: number): string {
  const lines = [];
  for (const [key, value] of entries) {
    const encoded = encodeJson(value, depth + 1);
    if (encoded !== undefined) lines.push(`${JSON.stringify(key)}: ${encoded}`);
  }
  return collection(["{", "}"], lines, depth);
}

function encodeJson(value: unknown, depth: number): string | undefined {
  if (Array.isArray(value)) {
    return collection(
      ["[", "]"],
      Array.from(value, (item) => encodeJson(item, depth + 1) ?? "null"),
      depth,
    );
  }
  if (isObject(value)) return encodeObject(orderedEntries(value), depth);
  return JSON.stringify(value);
}

export function writeRecord(
  input: {
    registry: unknown;
    schemaId: string;
    subject: string;
    requestedRevision?: unknown;
    body: Record<string, unknown>;
  },
  io: { writeFile: (path: string, text: string) => void },
): WriteOutcome {
  const { registry, schemaId, subject, requestedRevision, body } = input;
  const [finding] = validateSchemaRegistry(registry);
  if (finding) return { ok: false, finding };
  const family = findFamily(registry as SchemaRegistry, schemaId);
  if (!family) return deny("record-schema-unknown-family", subject);

  const revision = family.writable_version;
  const wrongRevision = requestedRevision !== undefined && requestedRevision !== revision;
  if (wrongRevision || Object.hasOwn(body, "schema_id") || Object.hasOwn(body, "schema_revision")) {
    return {
      ok: false,
      finding: {
        rule: "record-write-version-denied",
        subject,
        reason: wrongRevision ? "not-writable-version" : "envelope-in-body",
        requested: requestedRevision,
        writable: revision,
      },
    };
  }

  // Emit the entries directly so numeric-looking keys follow the same ordering.
  const text = `${encodeObject(
    [["schema_id", schemaId], ["schema_revision", revision], ...orderedEntries(body)],
    0,
  )}\n`;
  io.writeFile(subject, text);
  return { ok: true, revision, text };
}

function writableBumpViolation(
  previous: SchemaFamily,
  next: SchemaFamily,
  exists: (path: string) => boolean,
): string | undefined {
  if (next.writable_version === previous.writable_version) return undefined;
  if (next.writable_version < previous.writable_version) return "writable-lowered";
  if (!next.migration_ref) return "migration-ref-absent";
  const match = /^([^#\s]+)#(\d+)-to-(\d+)$/.exec(next.migration_ref);
  const path = match?.[1];
  if (
    !path ||
    /^[A-Za-z]:/.test(path) ||
    path.includes("\\") ||
    path.split("/").some((segment) => segment === "" || segment === "..")
  ) {
    return "migration-ref-format";
  }
  if (
    Number(match?.[2]) !== previous.writable_version ||
    Number(match?.[3]) !== next.writable_version
  ) {
    return "migration-ref-range";
  }
  return exists(path) ? undefined : "migration-ref-not-found";
}

export function checkWritableBump(
  prev: unknown,
  next: unknown,
  deps: { exists: (path: string) => boolean },
): Finding[] {
  const invalid = [
    ...validateSchemaRegistry(next),
    ...(prev === null ? [] : validateSchemaRegistry(prev)),
  ];
  if (invalid.length > 0 || prev === null) return sortFindings(invalid);
  const findings: Finding[] = [];
  for (const family of (next as SchemaRegistry).families) {
    const previous = findFamily(prev as SchemaRegistry, family.schema_id);
    if (!previous) continue;
    const reason = writableBumpViolation(previous, family, deps.exists);
    if (reason)
      findings.push({ rule: "record-schema-bump-denied", subject: family.schema_id, reason });
  }
  return sortFindings(findings);
}

function checkInventory(inventory: Inventory, rule: string): Finding[] {
  const recorded = new Set(inventory.records.map((record) => record.path));
  return [...new Set(inventory.allRecordPaths)]
    .filter((path) => !recorded.has(path))
    .map((subject) => ({ rule, subject }));
}

function upgradeFinding(record: InstalledRecord, next: SchemaRegistry): Finding | undefined {
  const subject = record.path;
  const rule = "upgrade-record-unreadable";
  if (record.schema_revision === null) return { rule, subject, reason: "envelope-missing" };
  const family = findFamily(next, record.schema_id);
  if (!family) return { rule, subject, reason: "family-removed" };
  if (!family.readable_versions.includes(record.schema_revision)) {
    return {
      rule,
      subject,
      reason: "version-not-readable",
      found: record.schema_revision,
      readable: [...family.readable_versions],
    };
  }
  return undefined;
}

export function startUpgrade(
  { next, installed }: { next: SchemaRegistry; installed: Inventory },
  gate: { proceed: (decision: UpgradeDecision) => void },
): UpgradeDecision {
  const findings = validateSchemaRegistry(next);
  if (findings.length > 0) return { allowStart: false, findings };
  findings.push(...checkInventory(installed, "upgrade-inventory-incomplete"));
  for (const record of installed.records) {
    const finding = upgradeFinding(record, next);
    if (finding) findings.push(finding);
  }
  const decision = { allowStart: findings.length === 0, findings: sortFindings(findings) };
  if (decision.allowStart) gate.proceed(decision);
  return decision;
}

function getRollbackDisposition(
  record: InstalledRecord,
  family: SchemaFamily | undefined,
  backups: readonly Backup[],
): string {
  const revision = record.schema_revision;
  if (revision !== null && family?.readable_versions.includes(revision)) return "readable";
  const matching = backups.filter(
    (backup) => backup.record_path === record.path && backup.schema_id === record.schema_id,
  );
  const intact = matching.filter((backup) => backup.intact === true);
  if (
    family &&
    intact.some((backup) => family.readable_versions.includes(backup.schema_revision))
  ) {
    return "restorable";
  }
  if (revision === null) return "envelope-missing";
  if (!family) return "family-absent-in-target";
  if (matching.length === 0) {
    return revision > (family.readable_versions.at(-1) ?? 0)
      ? "newer-writable-record"
      : "backup-missing";
  }
  return intact.length > 0 ? "backup-version-unreadable" : "backup-not-intact";
}

function blockedScope(blocked: readonly BlockedRecord[]): RollbackDecision["unrollbackable"] {
  const byFamily = new Map<string, Set<number | null>>();
  for (const entry of blocked) {
    const revisions = byFamily.get(entry.schema_id) ?? new Set<number | null>();
    revisions.add(entry.found);
    byFamily.set(entry.schema_id, revisions);
  }
  return [...byFamily.entries()]
    .sort(([left], [right]) => compareCodePoints(left, right))
    .map(([schema_id, revisions]) => ({
      schema_id,
      revisions: [...revisions].sort((left, right) => (left ?? Infinity) - (right ?? Infinity)),
    }));
}

export function startRollback(
  input: { target: SchemaRegistry; installed: Inventory; backups: Backup[] },
  gate: { proceed: (decision: RollbackDecision) => void },
): RollbackDecision {
  const { target, installed, backups } = input;
  const findings = validateSchemaRegistry(target);
  const readable: string[] = [];
  const restorable: string[] = [];
  const blocked: BlockedRecord[] = [];
  if (findings.length === 0) {
    findings.push(...checkInventory(installed, "rollback-inventory-incomplete"));
    for (const record of installed.records) {
      const reason = getRollbackDisposition(record, findFamily(target, record.schema_id), backups);
      if (reason === "readable") readable.push(record.path);
      else if (reason === "restorable") restorable.push(record.path);
      else {
        blocked.push({
          path: record.path,
          schema_id: record.schema_id,
          found: record.schema_revision,
          reason,
        });
        findings.push({ rule: "rollback-unreadable-records-remain", subject: record.path, reason });
      }
    }
  }
  const decision = {
    allow: findings.length === 0,
    readable: readable.sort(compareCodePoints),
    restorable: restorable.sort(compareCodePoints),
    blocked: blocked.sort((left, right) => compareCodePoints(left.path, right.path)),
    unrollbackable: blockedScope(blocked),
    findings: sortFindings(findings),
  };
  if (decision.allow) gate.proceed(decision);
  return decision;
}
