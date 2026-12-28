import { describe } from "vitest";
import { greenOracle } from "./support/red-pair.ts";
import { sha256 } from "./support/restructure-check-report-fixture.ts";
import {
  addSidecar,
  assertAdmitted,
  assertRejected,
  check6,
  makeHead,
  makeReport,
  makeScenario,
  noOpFiles,
  noOpSources,
  rootedTestPath,
} from "./support/restructure-independent-check-red-helpers.ts";

const M1 = [".claude/CLAUDE.md", "AGENTS.md", "CLAUDE.md", "docs/governance/README.md"];

function setMachineList(report: Record<string, unknown>, paths: readonly string[]): void {
  const sorted = [...paths].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  report.machine_read_md = {
    paths: sorted,
    sha256: sha256(sorted.length === 0 ? Buffer.alloc(0) : `${sorted.join("\n")}\n`),
  };
}

function setMachineListRaw(
  report: Record<string, unknown>,
  paths: string[],
  digest?: string,
): void {
  const sorted = [...paths].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  const real = sha256(`${sorted.join("\n")}\n`);
  report.machine_read_md = { paths, sha256: digest ?? real };
}

function build(
  policy = `Review ${rootedTestPath} before merging.\n`,
  literal = '"docs/policy.md"',
) {
  const fixture = makeScenario({
    ...noOpFiles,
    "src/reader.ts": { content: `const file = ${literal};\n` },
    "docs/policy.md": { content: policy },
  });
  addSidecar(fixture);
  const head = makeHead(fixture);
  return { fixture, head };
}

describe("Issue #2237 check 8 derives machine-read md set M from T0 itself", () => {
  greenOracle(
    "CANDIDATE-U-RCODEMOD-2237: a doc read by path from code must be in the reported M, even when the list is short or empty",
    (t) => {
      const { fixture, head } = build();
      try {
        const sources = noOpSources(fixture, "docs/policy.md", rootedTestPath);
        t.expect(sources.length).toBe(1);

        // M2 欠落 (M1 のみ) + 再ハッシュ: docs/policy.md の裸の参照は prose_bare にできない。
        const missing = makeReport(fixture, head, sources);
        setMachineList(missing, M1);
        assertRejected(t, check6(t, fixture, head, missing), "prose_bare_member_in_M");

        // 空の一覧 + 空の digest でも通らない。
        const empty = makeReport(fixture, head, sources);
        setMachineList(empty, []);
        assertRejected(t, check6(t, fixture, head, empty), "prose_bare_member_in_M");

        // 正当 (M2 を載せた報告) で docs/policy.md を no-op に使うのは拒否。
        const honest = makeReport(fixture, head, sources);
        setMachineList(honest, [...M1, "docs/policy.md"]);
        assertRejected(t, check6(t, fixture, head, honest), "prose_bare_member_in_M");
      } finally {
        fixture.repo.cleanup();
      }
      // 対照: policy に旧 path が無い T0 では、報告の一覧が導出 (M1 + docs/policy.md) と一致すれば許可し、
      // 一覧から docs/policy.md を落とすと不正になる。
      const control = build("Review before merging.\n");
      try {
        const normal = [
          ...noOpSources(control.fixture, rootedTestPath, rootedTestPath),
          ...noOpSources(control.fixture, "docs/paths.md", rootedTestPath),
        ];
        const ok = makeReport(control.fixture, control.head, normal);
        setMachineList(ok, [...M1, "docs/policy.md"]);
        assertAdmitted(t, check6(t, control.fixture, control.head, ok));
        const dropped = makeReport(control.fixture, control.head, normal);
        setMachineList(dropped, M1);
        assertRejected(t, check6(t, control.fixture, control.head, dropped), "report_data_invalid");
        const good = [...M1, "docs/policy.md"].sort((x, y) =>
          Buffer.compare(Buffer.from(x), Buffer.from(y)),
        );
        const reversed = makeReport(control.fixture, control.head, normal);
        setMachineListRaw(reversed, [...good].reverse(), sha256(`${good.join("\n")}\n`));
        assertRejected(
          t,
          check6(t, control.fixture, control.head, reversed),
          "report_data_invalid",
        );
        const dup = makeReport(control.fixture, control.head, normal);
        setMachineListRaw(dup, [...good, good[0] as string]);
        assertRejected(t, check6(t, control.fixture, control.head, dup), "report_data_invalid");
        const zero = makeReport(control.fixture, control.head, normal);
        setMachineListRaw(zero, good, "0".repeat(64));
        assertRejected(t, check6(t, control.fixture, control.head, zero), "report_data_invalid");
      } finally {
        control.fixture.repo.cleanup();
      }
    },
  );
});
