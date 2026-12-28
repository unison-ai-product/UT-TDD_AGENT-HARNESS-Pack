import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  aggregateContractReport,
  type ContractClassObservation,
  type ContractReportAggregationInput,
  type ContractReportSource,
  type PathDemotionReason,
  type SuffixClassificationCounts,
} from "../src/restructure/contract-report-aggregation.ts";

function expectedDigest(rows: readonly (readonly (string | number)[])[]): string {
  const content = rows.map((row) => row.join("\t")).join("\n");
  return createHash("sha256")
    .update(rows.length === 0 ? Buffer.alloc(0) : `${content}\n`)
    .digest("hex");
}

function source(file: string, offset: number, text: string): ContractReportSource {
  return {
    file,
    blob: "a".repeat(40),
    offset,
    end: offset + Buffer.byteLength(text),
    text,
  };
}

function noOp(
  file: string,
  offset: number,
  text: string,
  className: "prose_bare" | "suffix_stable",
): ContractClassObservation {
  return {
    className,
    source: source(file, offset, text),
    outcome: "no-op",
    head: {
      file: `dev/${file}`,
      blob: "b".repeat(40),
      offset: offset + 3,
      end: offset + 3 + Buffer.byteLength(text),
    },
  };
}

function emptySuffixCounts(): SuffixClassificationCounts {
  return {
    upperBound: 0,
    excludedCounts: {
      out_of_scope_context: 0,
      e1: 0,
      e3: 0,
      e5: 0,
      basename_changed: 0,
    },
  };
}

function input(
  classObservations: readonly ContractClassObservation[],
  pathDemotionReasons: readonly PathDemotionReason[] = [],
  suffixCounts: SuffixClassificationCounts = emptySuffixCounts(),
): ContractReportAggregationInput {
  return { classObservations, pathDemotionReasons, suffixCounts };
}

describe("aggregateContractReport", () => {
  it("groups explicit class observations and digests source and no-op HEAD spans deterministically", () => {
    const observations: ContractClassObservation[] = [
      {
        className: "join_anchored",
        source: source("z.ts", 8, "join(root, 'tests')"),
        outcome: "rewritten",
      },
      {
        className: "join_anchored",
        source: source("a.ts", 2, "join(temp, 'tests')"),
        outcome: "pending",
      },
      {
        className: "literal_anchored",
        source: source("b.ts", 4, '"dev/tests/a.test.ts"'),
        outcome: "rewritten",
      },
      noOp("notes.md", 10, "tests", "prose_bare"),
      noOp("guide.md", 5, "vitest.config.ts", "suffix_stable"),
    ];
    const suffixCounts: SuffixClassificationCounts = {
      upperBound: 2,
      excludedCounts: {
        out_of_scope_context: 0,
        e1: 0,
        e3: 1,
        e5: 0,
        basename_changed: 0,
      },
    };

    const actual = aggregateContractReport(
      input(observations, ["form_not_automatic", "join_anchor_unproven"], suffixCounts),
    );
    const reversed = aggregateContractReport(
      input(
        [...observations].reverse(),
        ["join_anchor_unproven", "form_not_automatic"],
        suffixCounts,
      ),
    );
    expect(reversed).toEqual(actual);
    expect(Object.keys(actual.contract_classes)).toEqual([
      "join_anchored",
      "literal_anchored",
      "suffix_stable",
      "prose_bare",
    ]);
    expect(actual.contract_classes.join_anchored).toMatchObject({
      count: 2,
      rewritten_count: 1,
      pending_count: 1,
    });
    expect(actual.contract_classes.literal_anchored).toMatchObject({
      count: 1,
      rewritten_count: 1,
    });
    expect(actual.contract_classes.suffix_stable).toMatchObject({
      count: 1,
      upper_bound: 2,
      kept: 1,
      excluded_counts: {
        out_of_scope_context: 0,
        e1: 0,
        e3: 1,
        e5: 0,
        basename_changed: 0,
      },
    });
    expect(actual.contract_classes.prose_bare.count).toBe(1);

    const joinRows = actual.contract_classes.join_anchored.occurrences;
    expect(joinRows.map((row) => row.file)).toEqual(["a.ts", "z.ts"]);
    expect(actual.contract_classes.join_anchored.digest).toBe(
      expectedDigest(
        joinRows.map(({ file, blob, offset, end, text }) => [file, blob, offset, end, text]),
      ),
    );
    const suffixRow = actual.contract_classes.suffix_stable.occurrences[0];
    expect(suffixRow).toMatchObject({
      file: "guide.md",
      head_file: "dev/guide.md",
      head_blob: "b".repeat(40),
      class: "suffix_stable",
    });
    expect(actual.contract_classes.suffix_stable.digest).toBe(
      expectedDigest([
        [
          suffixRow.file,
          suffixRow.blob,
          suffixRow.offset,
          suffixRow.end,
          suffixRow.text,
          suffixRow.head_file ?? "",
          suffixRow.head_blob ?? "",
          suffixRow.head_offset ?? 0,
          suffixRow.head_end ?? 0,
        ],
      ]),
    );
    expect(actual.path_demoted).toEqual({ form_not_automatic: 1, join_anchor_unproven: 1 });
  });

  it("emits empty groups with empty digests and zero suffix counts", () => {
    const report = aggregateContractReport(input([]));
    expect(Object.values(report.contract_classes).every((group) => group.count === 0)).toBe(true);
    expect(
      Object.values(report.contract_classes).every((group) => group.digest === expectedDigest([])),
    ).toBe(true);
    expect(report.contract_classes.suffix_stable).toMatchObject({
      upper_bound: 0,
      kept: 0,
      excluded_counts: emptySuffixCounts().excludedCounts,
    });
    expect(report.path_demoted).toEqual({});
  });

  it("rejects no-op observations without producer-provided HEAD coordinates", () => {
    expect(() =>
      aggregateContractReport(
        input([
          {
            className: "prose_bare",
            source: source("notes.md", 0, "tests"),
            outcome: "no-op",
          },
        ]),
      ),
    ).toThrow("prose_bare observation requires no-op outcome and HEAD coordinates");
  });

  it("rejects suffix metrics that do not account for kept and excluded candidates", () => {
    expect(() =>
      aggregateContractReport(
        input([noOp("guide.md", 0, "tests", "suffix_stable")], [], emptySuffixCounts()),
      ),
    ).toThrow("suffix upperBound must equal kept plus exclusion counts");
  });
});
