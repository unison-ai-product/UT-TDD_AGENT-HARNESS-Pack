import { createHash } from "node:crypto";

export type ContractReportClass =
  | "join_anchored"
  | "literal_anchored"
  | "suffix_stable"
  | "prose_bare";

export type SuffixExclusionReason =
  | "out_of_scope_context"
  | "e1"
  | "e3"
  | "e5"
  | "basename_changed";

export type PathDemotionReason =
  | "form_not_automatic"
  | "join_anchor_unproven"
  | "join_segment_unaligned"
  | "join_target_absent"
  | "context_undetermined"
  | "literal_other_base_exists"
  | "overlap_stop"
  | "m_set_member"
  | "unresolved";

export interface ContractReportSource {
  readonly file: string;
  readonly blob: string;
  readonly offset: number;
  readonly end: number;
  readonly text: string;
}

export interface ContractReportHead {
  readonly file: string;
  readonly blob: string;
  readonly offset: number;
  readonly end: number;
}

/** Explicit classification observation handed over from the producer adapter. */
export interface ContractClassObservation {
  readonly className: ContractReportClass;
  readonly source: ContractReportSource;
  readonly outcome: "rewritten" | "pending" | "no-op";
  /** No-op classes must carry the producer's actual HEAD coordinates. */
  readonly head?: ContractReportHead;
}

/** Candidate/exclusion counts measured from classifier evidence, not inferred from report rows. */
export interface SuffixClassificationCounts {
  readonly upperBound: number;
  readonly excludedCounts: Readonly<Record<SuffixExclusionReason, number>>;
}

export interface ContractReportOccurrence extends ContractReportSource {
  readonly head_file?: string;
  readonly head_blob?: string;
  readonly head_offset?: number;
  readonly head_end?: number;
  readonly class?: "prose_bare" | "suffix_stable";
}

export interface ContractReportClassGroup {
  count: number;
  digest: string;
  occurrences: readonly ContractReportOccurrence[];
  rewritten_count?: number;
  pending_count?: number;
  upper_bound?: number;
  kept?: number;
  excluded_counts?: Readonly<Record<SuffixExclusionReason, number>>;
}

export interface ContractReportAggregation {
  readonly contract_classes: Readonly<Record<ContractReportClass, ContractReportClassGroup>>;
  readonly path_demoted: Readonly<Partial<Record<PathDemotionReason, number>>>;
}

export interface ContractReportAggregationInput {
  readonly classObservations: readonly ContractClassObservation[];
  /** Reasons already selected by the producer where original kind was `path` and classification stopped. */
  readonly pathDemotionReasons: readonly PathDemotionReason[];
  readonly suffixCounts: SuffixClassificationCounts;
}

const CLASS_ORDER: readonly ContractReportClass[] = [
  "join_anchored",
  "literal_anchored",
  "suffix_stable",
  "prose_bare",
];
const NO_OP_CLASSES = new Set<ContractReportClass>(["suffix_stable", "prose_bare"]);
const SUFFIX_REASONS: readonly SuffixExclusionReason[] = [
  "out_of_scope_context",
  "e1",
  "e3",
  "e5",
  "basename_changed",
];

function compareBytes(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

function digestRows(rows: readonly (readonly (string | number)[])[]): string {
  const body = rows.map((row) => row.join("\t")).join("\n");
  return createHash("sha256")
    .update(rows.length === 0 ? Buffer.alloc(0) : `${body}\n`)
    .digest("hex");
}

function sourceOrder(left: ContractReportOccurrence, right: ContractReportOccurrence): number {
  return compareBytes(left.file, right.file) || left.offset - right.offset;
}

function noOpOrder(left: ContractReportOccurrence, right: ContractReportOccurrence): number {
  return (
    sourceOrder(left, right) ||
    compareBytes(left.head_file ?? "", right.head_file ?? "") ||
    (left.head_offset ?? 0) - (right.head_offset ?? 0)
  );
}

function rowForDigest(
  name: ContractReportClass,
  occurrence: ContractReportOccurrence,
): readonly (string | number)[] {
  const source = [
    occurrence.file,
    occurrence.blob,
    occurrence.offset,
    occurrence.end,
    occurrence.text,
  ] as const;
  if (!NO_OP_CLASSES.has(name)) return source;
  return [
    ...source,
    occurrence.head_file ?? "",
    occurrence.head_blob ?? "",
    occurrence.head_offset ?? 0,
    occurrence.head_end ?? 0,
  ];
}

function toReportOccurrence(observation: ContractClassObservation): ContractReportOccurrence {
  const { className, source, outcome, head } = observation;
  const { file, blob, offset, end, text } = source;
  if (className !== "prose_bare" && className !== "suffix_stable") {
    return { file, blob, offset, end, text };
  }
  if (outcome !== "no-op" || !head) {
    throw new TypeError(`${className} observation requires no-op outcome and HEAD coordinates`);
  }
  return {
    file,
    blob,
    offset,
    end,
    text,
    head_file: head.file,
    head_blob: head.blob,
    head_offset: head.offset,
    head_end: head.end,
    class: className,
  };
}

function validateObservation(observation: ContractClassObservation): void {
  const { className, outcome, head } = observation;
  if (NO_OP_CLASSES.has(className)) {
    if (outcome !== "no-op" || !head) {
      throw new TypeError(`${className} observation requires no-op outcome and HEAD coordinates`);
    }
    return;
  }
  if (head) throw new TypeError(`${className} observation cannot carry no-op HEAD coordinates`);
  if (className === "literal_anchored" && outcome !== "rewritten") {
    throw new TypeError("literal_anchored observation must be rewritten");
  }
  if (className === "join_anchored" && outcome === "no-op") {
    throw new TypeError("join_anchored observation cannot be a no-op");
  }
}

function validateSuffixCounts(input: SuffixClassificationCounts, kept: number): void {
  if (!Number.isSafeInteger(input.upperBound) || input.upperBound < 0) {
    throw new TypeError("suffix upperBound must be a non-negative safe integer");
  }
  for (const reason of SUFFIX_REASONS) {
    const count = input.excludedCounts[reason];
    if (!Number.isSafeInteger(count) || count < 0) {
      throw new TypeError(`suffix exclusion count ${reason} must be a non-negative safe integer`);
    }
  }
  const excludedTotal = SUFFIX_REASONS.reduce(
    (sum, reason) => sum + input.excludedCounts[reason],
    0,
  );
  if (input.upperBound !== kept + excludedTotal) {
    throw new TypeError("suffix upperBound must equal kept plus exclusion counts");
  }
}

/** Aggregate explicit classifier observations into deterministic report class rows. */
export function aggregateContractReport(
  input: ContractReportAggregationInput,
): ContractReportAggregation {
  const grouped = new Map<ContractReportClass, ContractClassObservation[]>(
    CLASS_ORDER.map((name) => [name, []]),
  );
  for (const observation of input.classObservations) {
    validateObservation(observation);
    grouped.get(observation.className)?.push(observation);
  }
  validateSuffixCounts(input.suffixCounts, grouped.get("suffix_stable")?.length ?? 0);

  const contractClasses = {} as Record<ContractReportClass, ContractReportClassGroup>;
  for (const name of CLASS_ORDER) {
    const observations = grouped.get(name) ?? [];
    const occurrences = observations
      .map(toReportOccurrence)
      .sort(NO_OP_CLASSES.has(name) ? noOpOrder : sourceOrder);
    const group: ContractReportClassGroup = {
      count: occurrences.length,
      digest: digestRows(occurrences.map((occurrence) => rowForDigest(name, occurrence))),
      occurrences,
    };
    if (name === "join_anchored") {
      group.rewritten_count = observations.filter((row) => row.outcome === "rewritten").length;
      group.pending_count = observations.filter((row) => row.outcome === "pending").length;
    } else if (name === "literal_anchored") {
      group.rewritten_count = observations.filter((row) => row.outcome === "rewritten").length;
    } else if (name === "suffix_stable") {
      group.upper_bound = input.suffixCounts.upperBound;
      group.kept = occurrences.length;
      group.excluded_counts = Object.fromEntries(
        SUFFIX_REASONS.map((reason) => [reason, input.suffixCounts.excludedCounts[reason]]),
      ) as Record<SuffixExclusionReason, number>;
    }
    contractClasses[name] = group;
  }

  const pathDemoted = new Map<string, number>();
  for (const reason of input.pathDemotionReasons) {
    pathDemoted.set(reason, (pathDemoted.get(reason) ?? 0) + 1);
  }

  return {
    contract_classes: contractClasses,
    path_demoted: Object.fromEntries([...pathDemoted].sort(([a], [b]) => compareBytes(a, b))),
  };
}
