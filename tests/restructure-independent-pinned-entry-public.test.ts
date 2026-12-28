import { greenOracle } from "./support/red-pair.ts";
import {
  addSidecar,
  assertAdmitted,
  assertRejected,
  check6,
  check6Batch,
  checkReason,
  cloneReport,
  makeReport,
  noOpFiles,
} from "./support/restructure-independent-check-red-helpers.ts";
import { type Files, type Scenario, scenario } from "./support/restructure-tree-hash-fixture.ts";

const PIN_FILE = "src/github/design-protection.ts";
const ENTRY = "scripts/codemod-restructure-internal.mjs";
const MOVES = [{ from: "scripts", to: "dev/scripts", kind: "dir" as const }];

type PinFixture = Scenario & { effectiveTree?: string };

function pinSource(value: string | null, comment = ""): string {
  const body = value
    ? `{
  moveTablePath: "docs/governance/candidates/v4-decision-ledger.json",
  moveTableSha256: "${"a".repeat(64)}",
  handEditsPath: "docs/governance/candidates/hand-edits.json",
  handEditsSha256: "${"b".repeat(64)}",
  codemodEntryPath: "${value}",
  resolutionsSha256: null,
}`
    : "null";
  return `export interface RestructureMovePin { moveTablePath: string; moveTableSha256: string; handEditsPath: string; handEditsSha256: string; codemodEntryPath: string; resolutionsSha256: string | null; }\nexport const RESTRUCTURE_MOVE_PIN: RestructureMovePin | null = ${body};\n${comment}`;
}

function makePinnedFixture(options: { overlay: boolean; comment?: string }): PinFixture {
  const activeSource = pinSource(ENTRY);
  const files: Files = {
    ...noOpFiles,
    "scripts/codemod-restructure-internal.mjs": { content: "export {};\n" },
    [PIN_FILE]: { content: pinSource(null, options.comment ?? "") },
  };
  const fixture = scenario({ files, moves: MOVES, rewrites: {} }) as PinFixture;
  const codemodFiles = Object.fromEntries(
    Object.entries(fixture.repo.ls(fixture.codemodCommit)).map(([path, entry]) => [
      path,
      { mode: entry.mode as Files[string]["mode"], content: fixture.repo.catBlob(entry.sha) },
    ]),
  ) as Files;
  codemodFiles[PIN_FILE] = { content: activeSource };
  fixture.codemodCommit = fixture.repo.commit(
    fixture.repo.tree(codemodFiles),
    [fixture.codemodCommit],
    "B with active restructure pin",
  );
  addSidecar(fixture);
  if (options.overlay)
    fixture.effectiveTree = fixture.repo.tree({ ...files, [PIN_FILE]: { content: activeSource } });
  return fixture;
}

function makePinHead(fixture: PinFixture, pinText: string, extraFiles: Files = {}): string {
  const files: Files = {
    ...fixture.expectedFiles,
    [PIN_FILE]: { content: pinText },
    ...extraFiles,
  };
  return fixture.repo.commit(
    fixture.repo.tree(files),
    [fixture.codemodCommit],
    "H with pin fixture",
  );
}

function withPinnedReport(fixture: PinFixture, head: string): Record<string, unknown> {
  const report = makeReport(fixture, head, [], {
    effectiveTree: fixture.effectiveTree !== undefined,
  });
  const sourceTree = fixture.effectiveTree ?? fixture.base;
  const entry = fixture.repo.ls(sourceTree)[PIN_FILE];
  if (!entry) throw new Error("pin source tree entry is absent");
  const bytes = fixture.repo.catBlob(entry.sha);
  const offset = bytes.indexOf(Buffer.from(ENTRY, "utf8"));
  if (offset < 0) throw new Error("pin source literal is absent");
  (report.excluded as Record<string, unknown>[]).push({
    file: PIN_FILE,
    blob: entry.sha,
    offset,
    end: offset + Buffer.byteLength("scripts", "utf8"),
    text: "scripts",
    replacement: "scripts",
    kind: "excluded_pinned",
    from: "scripts",
  });
  (report.counts as Record<string, number>).excluded_pinned = 1;
  return report;
}

function effectiveOption(fixture: PinFixture): { effectiveTree?: string } {
  return fixture.effectiveTree ? { effectiveTree: fixture.effectiveTree } : {};
}

greenOracle(
  "CANDIDATE-U-RCODEMOD-099: public checkPostMoveReferences admits the authorized T0' pin hit",
  (t) => {
    const fixture = makePinnedFixture({ overlay: true });
    try {
      const head = makePinHead(fixture, pinSource(ENTRY));
      const report = withPinnedReport(fixture, head);
      const result = check6(t, fixture, head, report, effectiveOption(fixture));
      assertAdmitted(t, result);
    } finally {
      fixture.repo.cleanup();
    }
  },
);

greenOracle(
  "CANDIDATE-U-RCODEMOD-100: public checker rejects pin report mutations and residual hits",
  (t) => {
    const fixture = makePinnedFixture({ overlay: true });
    try {
      const head = makePinHead(fixture, pinSource(ENTRY));
      const good = withPinnedReport(fixture, head);
      const missing = cloneReport(good);
      missing.excluded = [];
      const duplicate = cloneReport(good);
      const duplicateRows = duplicate.excluded as Record<string, unknown>[];
      duplicateRows.push({ ...duplicateRows[0] });
      const shifted = cloneReport(good);
      const shiftedRow = (shifted.excluded as Record<string, unknown>[])[0];
      shiftedRow.offset = Number(shiftedRow.offset) + 1;
      shiftedRow.end = Number(shiftedRow.end) + 1;
      const secondHead = makePinHead(fixture, pinSource(ENTRY), {
        "docs/second-pin-hit.md": { content: `${ENTRY}\n` },
      });
      const mismatchedHead = makePinHead(fixture, pinSource("scripts/another-entry.mjs"));
      const results = check6Batch(t, fixture, [
        { head, reportData: good, options: effectiveOption(fixture) },
        { head, reportData: missing, options: effectiveOption(fixture) },
        { head, reportData: duplicate, options: effectiveOption(fixture) },
        { head, reportData: shifted, options: effectiveOption(fixture) },
        {
          head: secondHead,
          reportData: withPinnedReport(fixture, secondHead),
          options: effectiveOption(fixture),
        },
        {
          head: mismatchedHead,
          reportData: withPinnedReport(fixture, mismatchedHead),
          options: effectiveOption(fixture),
        },
      ]);
      assertAdmitted(t, results[0] as Parameters<typeof assertAdmitted>[1]);
      for (const invalid of results.slice(1, 4))
        assertRejected(t, invalid as Parameters<typeof assertRejected>[1], "report_data_invalid");
      for (const residual of results.slice(4)) {
        t.expect(residual.checks?.["8"]?.status).toBe("pass");
        t.expect(residual.checks?.["6"]?.status).toBe("fail");
        checkReason(t, residual, "6", "unpermitted_old_path_occurrence");
      }
    } finally {
      fixture.repo.cleanup();
    }
  },
);

greenOracle(
  "CANDIDATE-U-RCODEMOD-100: public checker rejects excluded pin rows without an active pin",
  (t) => {
    const fixture = makePinnedFixture({
      overlay: false,
      comment: `// ordinary reference ${ENTRY}\n`,
    });
    try {
      const head = makePinHead(fixture, pinSource(null, `// ordinary reference ${ENTRY}\n`));
      const result = check6(t, fixture, head, withPinnedReport(fixture, head));
      assertRejected(t, result, "report_data_invalid");
    } finally {
      fixture.repo.cleanup();
    }
  },
);
