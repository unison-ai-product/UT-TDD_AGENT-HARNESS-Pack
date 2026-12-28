// L7: dev/docs/test-design/harness/L7-unit/L7-l8-discrepancy-register-test-design.md (#2481) の fixture `dsr-ok`。
export interface DsrRow {
  id: string;
  summary: string;
  design_ref: string;
  as_built_ref: string;
  author_family: string;
  disposition: unknown;
  triager_family?: string;
}
export interface DsrRegister {
  schema_version: string;
  discrepancies: DsrRow[];
}

function row(id: string, disposition: string, author: string, triager: string): DsrRow {
  return {
    id,
    summary: `${id} の食い違い`,
    design_ref: "dev/docs/design/harness/L6-function-design/foo.md",
    as_built_ref: "src/foo.ts",
    author_family: author,
    disposition,
    triager_family: triager,
  };
}

export function dsrOk(): DsrRegister {
  return {
    schema_version: "ut-tdd.l8-discrepancy-register/v1",
    discrepancies: [
      row("DSR-001", "fix_implementation", "claude", "codex"),
      row("DSR-002", "backfill_design", "codex", "claude"),
    ],
  };
}

export { row as dsrRow };
