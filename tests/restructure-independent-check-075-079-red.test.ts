import { describe } from "vitest";
import { redWithPreparationPair } from "./support/red-pair.ts";
import {
  type CheckReportFixture,
  installResolutionTable,
  rehashContractClass,
} from "./support/restructure-check-report-fixture.ts";
import { makeKeepLineageFixture } from "./support/restructure-independent-check-075-076-fixture.ts";
import {
  addSidecar,
  assertAdmitted,
  assertRejected,
  bytesAt,
  check6,
  checkReason,
  cloneReport,
  contractRows,
  makeHead,
  makeReport,
  withScenario,
} from "./support/restructure-independent-check-red-helpers.ts";

describe("Issue #2238 independent Check 6 public contract (Candidate Red)", () => {
  redWithPreparationPair(
    "CANDIDATE-U-RCODEMOD-075: bind keep to T0′ and preserve moved exclusion lineage",
    (t) => {
      const fixture = makeKeepLineageFixture() as unknown as CheckReportFixture &
        ReturnType<typeof makeKeepLineageFixture>;
      try {
        const t0Source = String(fixture.files["docs/readers/ref.md"]?.content);
        const t0PrimeSource = fixture.repo.git([
          "show",
          `${fixture.effectiveTree}:docs/readers/ref.md`,
        ]);
        if (t0Source === t0PrimeSource) throw new Error("B must shift the keep occurrence in T0′");
        if (fixture.repo.git(["rev-parse", `${fixture.head}^`]) !== fixture.base)
          throw new Error("H parent must be T0");
        if (fixture.repo.git(["rev-parse", `${fixture.codemodCommit}^`]) !== fixture.bCommit)
          throw new Error("C must follow trusted B");
        if (fixture.repo.git(["rev-parse", `${fixture.bCommit}^{tree}`]) !== fixture.effectiveTree)
          throw new Error("T0′ must be B's tree");
        const t0Archive = fixture.repo.ls(fixture.base)["docs/archive/plans/old.md"];
        const bArchive = fixture.repo.ls(fixture.bCommit)["docs/archive/plans/old.md"];
        const headArchive = fixture.repo.ls(fixture.head)["dev/docs/archive/plans/old.md"];
        if (
          t0Archive?.mode !== bArchive?.mode ||
          t0Archive?.sha !== bArchive?.sha ||
          t0Archive?.mode !== headArchive?.mode ||
          t0Archive?.sha !== headArchive?.sha
        ) {
          throw new Error("moved excluded blob must preserve source lineage and mode");
        }
        const report = makeReport(fixture, fixture.head, [], { effectiveTree: true });
        const admitted = check6(t, fixture, fixture.head, report, {
          effectiveTree: fixture.effectiveTree,
        });
        assertAdmitted(t, admitted);
        const evidence = JSON.stringify(admitted.checks?.["6"]?.evidence);
        for (const value of [
          fixture.base,
          fixture.effectiveTree,
          fixture.codemodCommit,
          fixture.head,
          fixture.effectiveBlob,
          fixture.bCommit,
          "docs/readers/ref.md",
          "dev/docs/readers/ref.md",
          String(fixture.keepOffset),
          "dev/docs/archive/plans/old.md",
        ]) {
          t.expect(evidence).toContain(value);
        }

        const negativeFiles = {
          ...fixture.headFiles,
          "dev/docs/archive/plans/new.md": { content: "docs/archive/plans/old.md\n" },
        };
        const negativeHead = fixture.repo.commit(
          fixture.repo.tree(negativeFiles),
          [fixture.base],
          "new file is not excluded lineage",
        );
        const negativeReport = makeReport(fixture, negativeHead, [], { effectiveTree: true });
        const negative = check6(t, fixture, negativeHead, negativeReport, {
          effectiveTree: fixture.effectiveTree,
        });
        t.expect(negative.checks?.["8"]?.status).toBe("pass");
        t.expect(negative.checks?.["6"]?.status).toBe("fail");
        checkReason(t, negative, "6", "unpermitted_old_path_occurrence");
      } finally {
        fixture.repo.cleanup();
      }
    },
  );

  redWithPreparationPair(
    "CANDIDATE-U-RCODEMOD-076: apply one exact keep to one of two identical occurrences",
    (t) => {
      const fixture = makeKeepLineageFixture(true) as unknown as CheckReportFixture &
        ReturnType<typeof makeKeepLineageFixture>;
      try {
        const report = makeReport(fixture, fixture.head, [], { effectiveTree: true });
        assertAdmitted(
          t,
          check6(t, fixture, fixture.head, report, { effectiveTree: fixture.effectiveTree }),
        );
        const bothFiles = {
          ...fixture.headFiles,
          "dev/docs/readers/ref.md": {
            content: `B changed the prefix\nkeep ${fixture.keepText}; ${fixture.keepText}\n`,
          },
        };
        const bothHead = fixture.repo.commit(
          fixture.repo.tree(bothFiles),
          [fixture.base],
          "both duplicate occurrences remain",
        );
        const bothReport = makeReport(fixture, bothHead, [], { effectiveTree: true });
        const both = check6(t, fixture, bothHead, bothReport, {
          effectiveTree: fixture.effectiveTree,
        });
        t.expect(both.checks?.["8"]?.status).toBe("pass");
        t.expect(both.checks?.["6"]?.status).toBe("fail");
        checkReason(t, both, "6", "unpermitted_old_path_occurrence");
      } finally {
        fixture.repo.cleanup();
      }
    },
  );

  redWithPreparationPair(
    "CANDIDATE-U-RCODEMOD-077: reject a no-op HEAD coordinate reassigned to another file",
    (t) => {
      const original = { "tests/a.test.ts": { content: "// tests/a.test.ts\n" } };
      withScenario((fixture) => {
        addSidecar(fixture);
        const headFiles = {
          ...fixture.expectedFiles,
          "dev/tests/a.test.ts": { content: "// dev/tests/a.test.ts\n" },
          "docs/other.md": { content: "tests/a.test.ts\n" },
        };
        const head = makeHead(fixture, headFiles);
        const sourceOffset = Buffer.byteLength("// ");
        const goodHead = makeHead(fixture);
        const canonical = makeReport(fixture, goodHead, [
          { file: "tests/a.test.ts", offset: sourceOffset, text: "tests/a.test.ts" },
        ]);
        const report = cloneReport(canonical);
        report.tree_oid = fixture.repo.git(["rev-parse", `${head}^{tree}`]);
        const entry = contractRows(report)[0] as Record<string, unknown>;
        entry.head_file = "docs/other.md";
        entry.head_blob = fixture.repo.ls(head)["docs/other.md"]?.sha;
        entry.head_offset = 0;
        entry.head_end = Buffer.byteLength("tests/a.test.ts");
        rehashContractClass(report, "prose_bare");
        const rehashed = check6(t, fixture, head, report);
        t.expect(rehashed.checks?.["8"]?.status).toBe("fail");
        checkReason(t, rehashed, "8", "no_op_head_file_mismatch");
        checkReason(t, rehashed, "6", "report_not_admitted");

        const staleDigest = cloneReport(canonical);
        staleDigest.tree_oid = fixture.repo.git(["rev-parse", `${head}^{tree}`]);
        const staleEntry = contractRows(staleDigest)[0] as Record<string, unknown>;
        staleEntry.head_file = "docs/other.md";
        staleEntry.head_blob = fixture.repo.ls(head)["docs/other.md"]?.sha;
        staleEntry.head_offset = 0;
        staleEntry.head_end = Buffer.byteLength("tests/a.test.ts");
        const stale = check6(t, fixture, head, staleDigest);
        t.expect(stale.checks?.["8"]?.status).toBe("fail");
        checkReason(t, stale, "8", "no_op_head_digest_mismatch");
        t.expect(stale.checks?.["8"]?.reasons).not.toContain("no_op_head_span_bytes_mismatch");
        checkReason(t, stale, "6", "report_not_admitted");
      }, original);
    },
  );

  redWithPreparationPair(
    "CANDIDATE-U-RCODEMOD-078: reject remapping duplicate text to another or reused HEAD range",
    (t) => {
      const files = { "docs/paths.md": { content: "tests tests tests\n" } };
      withScenario((fixture) => {
        const source = bytesAt(fixture, "docs/paths.md");
        const sourceBlob = fixture.repo.ls(fixture.base)["docs/paths.md"]?.sha;
        if (!sourceBlob || source.toString("utf8") !== "tests tests tests\n")
          throw new Error("078 source fixture is malformed");
        const replace = [
          {
            file: "docs/paths.md",
            blob: sourceBlob,
            offset: 12,
            text: "tests",
            action: "replace",
            replacement: "dev/tests",
          },
        ];
        installResolutionTable(fixture, replace);
        const headFiles = {
          ...fixture.expectedFiles,
          "docs/paths.md": { content: "tests tests dev/tests\n" },
        };
        const head = makeHead(fixture, headFiles);
        const sources = [
          { file: "docs/paths.md", offset: 0, text: "tests" },
          { file: "docs/paths.md", offset: 6, text: "tests" },
        ];
        const report = makeReport(fixture, head, sources, { rewrittenFileCount: 1 });
        assertAdmitted(t, check6(t, fixture, head, report));
        const classes = report.contract_classes as Record<string, Record<string, unknown>>;
        const prose = classes.prose_bare;
        const _entries = prose?.occurrences as Record<string, unknown>[];
        const baselineCount = prose?.count;
        const baselineDigest = prose?.digest;

        const swapped = cloneReport(report);
        const swappedEntries = contractRows(swapped);
        const [firstSwapped, secondSwapped] = swappedEntries;
        if (!firstSwapped || !secondSwapped) throw new Error("078 needs two no-op rows");
        [firstSwapped.head_offset, secondSwapped.head_offset] = [
          secondSwapped.head_offset,
          firstSwapped.head_offset,
        ];
        for (const entry of swappedEntries)
          entry.head_end = Number(entry.head_offset) + Buffer.byteLength("tests");
        rehashContractClass(swapped, "prose_bare");
        t.expect(
          (swapped.contract_classes as Record<string, Record<string, unknown>>).prose_bare?.count,
        ).toBe(baselineCount);
        t.expect(
          (swapped.contract_classes as Record<string, Record<string, unknown>>).prose_bare?.digest,
        ).not.toBe(baselineDigest);
        assertRejected(t, check6(t, fixture, head, swapped), "no_op_head_mapping_not_one_to_one");

        const reused = cloneReport(report);
        const reusedEntries = contractRows(reused);
        const [firstReused, secondReused] = reusedEntries;
        if (!firstReused || !secondReused) throw new Error("078 needs two no-op rows");
        secondReused.head_offset = firstReused.head_offset;
        secondReused.head_end = Number(secondReused.head_offset) + Buffer.byteLength("tests");
        rehashContractClass(reused, "prose_bare");
        assertRejected(t, check6(t, fixture, head, reused), "no_op_head_mapping_not_one_to_one");
      }, files);
    },
  );

  redWithPreparationPair(
    "CANDIDATE-U-RCODEMOD-079: admit the correct one-to-one no-op mapping",
    (t) => {
      withScenario(
        (fixture) => {
          const sourceBlob = fixture.repo.ls(fixture.base)["docs/paths.md"]?.sha;
          if (!sourceBlob) throw new Error("079 source blob is missing");
          installResolutionTable(fixture, [
            {
              file: "docs/paths.md",
              blob: sourceBlob,
              offset: 12,
              text: "tests",
              action: "replace",
              replacement: "dev/tests",
            },
          ]);
          const head = makeHead(fixture, {
            ...fixture.expectedFiles,
            "docs/paths.md": { content: "tests tests dev/tests\n" },
          });
          const report = makeReport(
            fixture,
            head,
            [
              { file: "docs/paths.md", offset: 0, text: "tests" },
              { file: "docs/paths.md", offset: 6, text: "tests" },
            ],
            { rewrittenFileCount: 1 },
          );
          assertAdmitted(t, check6(t, fixture, head, report));
        },
        { "docs/paths.md": { content: "tests tests tests\n" } },
      );
    },
  );
});
