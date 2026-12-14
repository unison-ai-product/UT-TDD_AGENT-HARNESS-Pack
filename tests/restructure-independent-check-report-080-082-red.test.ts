import { describe } from "vitest";
import { redWithPreparationPair } from "./support/red-pair.ts";
import {
  CHECK_REPORT_RESOLUTION_PATH,
  type CheckReportFixture,
  sha256,
} from "./support/restructure-check-report-fixture.ts";
import { makeKeepLineageFixture } from "./support/restructure-independent-check-075-076-fixture.ts";
import {
  addSidecar,
  assertAdmitted,
  type CheckOptions,
  check6,
  checkReason,
  cloneReport,
  makeHead,
  makeReport,
  withScenario,
} from "./support/restructure-independent-check-red-helpers.ts";
import type { Files } from "./support/restructure-tree-hash-fixture.ts";

describe("Issue #2238 independent Check 6 report contract (Candidate Red)", () => {
  redWithPreparationPair(
    "CANDIDATE-U-RCODEMOD-080: admit a matching report including effective tree identity",
    (t) => {
      const fixture = makeKeepLineageFixture() as unknown as CheckReportFixture &
        ReturnType<typeof makeKeepLineageFixture>;
      try {
        const report = makeReport(fixture, fixture.head, [], { effectiveTree: true });
        assertAdmitted(
          t,
          check6(t, fixture, fixture.head, report, { effectiveTree: fixture.effectiveTree }),
        );
      } finally {
        fixture.repo.cleanup();
      }
    },
  );

  redWithPreparationPair(
    "CANDIDATE-U-RCODEMOD-081: compare each report identity field to explicit input independently",
    (t) => {
      const fixture = makeKeepLineageFixture() as unknown as CheckReportFixture &
        ReturnType<typeof makeKeepLineageFixture>;
      try {
        const moveAlias = `${fixture.moveTable.path}.copy`;
        const resolutionAlias = "docs/alternate-resolution.json";
        const cFiles = Object.fromEntries(
          Object.entries(fixture.repo.ls(fixture.codemodCommit)).map(([path, entry]) => [
            path,
            { mode: entry.mode as "100644" | "100755", content: fixture.repo.catBlob(entry.sha) },
          ]),
        ) as Files;
        const moveBytes = Buffer.from(`${JSON.stringify(fixture.moveTable.doc, null, 2)}\n`);
        cFiles[moveAlias] = { content: moveBytes };
        const selected = fixture.repo.ls(fixture.codemodCommit)[CHECK_REPORT_RESOLUTION_PATH];
        if (!selected) throw new Error("canonical selected resolution is missing");
        const resolutionBytes = fixture.repo.catBlob(selected.sha);
        cFiles[resolutionAlias] = { content: resolutionBytes };
        fixture.codemodCommit = fixture.repo.commit(
          fixture.repo.tree(cFiles),
          [fixture.bCommit],
          "identity alias objects",
        );
        const head = fixture.head;
        const original = makeReport(fixture, head, [], { effectiveTree: true });
        const alternateBase = fixture.repo.commit(
          fixture.repo.git(["rev-parse", `${fixture.base}^{tree}`]),
          [],
          "alternate valid base same tree",
        );
        const alternateCodemod = fixture.repo.commit(
          fixture.repo.git(["rev-parse", `${fixture.codemodCommit}^{tree}`]),
          [fixture.bCommit],
          "alternate valid codemod same tree",
        );
        const alternateTree = fixture.repo.git(["rev-parse", `${fixture.base}^{tree}`]);
        const otherSha = sha256(resolutionBytes);
        const mutations: Array<[string, (report: Record<string, unknown>) => void]> = [
          [
            "base commit",
            (report) => {
              report.base_commit = alternateBase;
            },
          ],
          [
            "move table path",
            (report) => {
              report.move_table_path = moveAlias;
            },
          ],
          [
            "move table sha",
            (report) => {
              report.move_table_sha256 = otherSha;
            },
          ],
          [
            "codemod commit",
            (report) => {
              report.codemod_commit = alternateCodemod;
            },
          ],
          [
            "resolution path",
            (report) => {
              (report.resolution_table as Record<string, unknown>).path = resolutionAlias;
            },
          ],
          [
            "resolution sha",
            (report) => {
              (report.resolution_table as Record<string, unknown>).sha256 = sha256(moveBytes);
            },
          ],
          [
            "head tree",
            (report) => {
              report.tree_oid = alternateTree;
            },
          ],
          [
            "effective tree",
            (report) => {
              report.effective_tree = alternateTree;
            },
          ],
          [
            "unexpected effective tree",
            (report) => {
              report.effective_tree = fixture.effectiveTree;
            },
          ],
          [
            "missing effective tree",
            (report) => {
              delete report.effective_tree;
            },
          ],
        ];
        for (const [name, mutate] of mutations) {
          const report = cloneReport(original);
          mutate(report);
          const options: CheckOptions = { effectiveTree: fixture.effectiveTree };
          if (name === "unexpected effective tree") delete options.effectiveTree;
          if (name === "missing effective tree") options.effectiveTree = fixture.effectiveTree;
          const result = check6(t, fixture, head, report, options);
          t.expect(result.checks?.["8"]?.status).toBe("fail");
          checkReason(t, result, "8", "report_input_identity_mismatch");
          t.expect(result.checks?.["8"]?.reasons).not.toContain("report_data_invalid");
          t.expect(result.checks?.["6"]?.status).toBe("fail");
          checkReason(t, result, "6", "report_not_admitted");
        }
      } finally {
        fixture.repo.cleanup();
      }
    },
  );

  redWithPreparationPair(
    "CANDIDATE-U-RCODEMOD-082: reject unreadable report schema before downstream identity checks",
    (t) => {
      const fixture = makeKeepLineageFixture() as unknown as CheckReportFixture &
        ReturnType<typeof makeKeepLineageFixture>;
      try {
        const head = fixture.head;
        const valid = makeReport(fixture, head, [], { effectiveTree: true });
        const cases: Array<{ report?: unknown; omit?: boolean }> = [
          { omit: true },
          { report: null },
          { report: [] },
          {
            report: (() => {
              const value = cloneReport(valid);
              delete value.base_commit;
              return value;
            })(),
          },
          {
            report: (() => {
              const value = cloneReport(valid);
              (value.resolution_table as Record<string, unknown>).sha256 = 1;
              return value;
            })(),
          },
          {
            report: (() => {
              const value = cloneReport(valid);
              value.unknown_key = true;
              return value;
            })(),
          },
        ];
        for (const item of cases) {
          const report = Object.hasOwn(item, "report") ? item.report : valid;
          const result = check6(t, fixture, head, report, {
            effectiveTree: fixture.effectiveTree,
            omitReportData: item.omit,
          });
          t.expect(result.checks?.["8"]?.status).toBe("fail");
          checkReason(t, result, "8", "report_unreadable");
          t.expect(result.checks?.["8"]?.reasons).not.toContain("report_input_identity_mismatch");
          t.expect(result.checks?.["8"]?.reasons).not.toContain("report_data_invalid");
          t.expect(result.checks?.["6"]?.status).toBe("fail");
          checkReason(t, result, "6", "report_not_admitted");
        }
      } finally {
        fixture.repo.cleanup();
      }
    },
  );

  redWithPreparationPair(
    "CANDIDATE-U-RCODEMOD-2534a: a decoded but semantically blocked success report is invalid",
    (t) => {
      withScenario(
        (fixture) => {
          addSidecar(fixture);
          const head = makeHead(fixture);
          const report = makeReport(fixture, head);
          (report.resolution_table as Record<string, unknown>).status = "blocked";
          (report.resolution_table as Record<string, unknown>).reason = "resolution_stale";
          const result = check6(t, fixture, head, report);
          t.expect(result.checks?.["8"]?.status).toBe("fail");
          checkReason(t, result, "8", "report_data_invalid");
          t.expect(result.checks?.["8"]?.reasons).not.toContain("report_unreadable");
          t.expect(result.checks?.["8"]?.reasons).not.toContain("report_input_identity_mismatch");
          t.expect(result.checks?.["6"]?.status).toBe("fail");
          checkReason(t, result, "6", "report_not_admitted");
        },
        { "docs/paths.md": { content: "fixture\n" } },
      );
    },
  );

  redWithPreparationPair(
    "CANDIDATE-U-RCODEMOD-2534b: independently verify the caller move-table SHA against C's Git blob",
    (t) => {
      withScenario(
        (fixture) => {
          const head = makeHead(fixture);
          const forgedSha = sha256("not the move table bytes\n");
          if (forgedSha === fixture.moveTable.sha256)
            throw new Error("forged digest unexpectedly matches table");
          const report = makeReport(fixture, head);
          report.move_table_sha256 = forgedSha;
          const forgedInput = { path: fixture.moveTable.path, sha256: forgedSha };
          const result = check6(t, fixture, head, report, { moveTable: forgedInput });
          t.expect(result.checks?.["8"]?.status).toBe("fail");
          checkReason(t, result, "8", "report_input_identity_mismatch");
          t.expect(result.checks?.["8"]?.reasons).not.toContain("report_data_invalid");
          t.expect(result.checks?.["6"]?.status).toBe("fail");
          checkReason(t, result, "6", "report_not_admitted");

          const canonical = makeReport(fixture, head);
          assertAdmitted(t, check6(t, fixture, head, canonical, { moveTable: fixture.moveTable }));
        },
        { "docs/paths.md": { content: "clean fixture\n" } },
      );
    },
  );
});
