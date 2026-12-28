import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import YAML from "yaml";
import { checkL8DiscrepancyGateDoctor } from "../src/doctor/process-quality.ts";
import { FULL_DOCTOR_OUTPUT_IDS } from "../src/doctor/profiles.ts";
import { logicalName } from "../src/shared/logical-scan.ts";
import {
  DiscrepancyRegisterUnreadable,
  loadDiscrepancyRegister,
} from "../src/vmodel-contract/adapters/discrepancy-register-loader.ts";
import { checkDiscrepancyRegister } from "../src/vmodel-contract/application/discrepancy-register.ts";
import { type DsrRegister, dsrOk, dsrRow } from "./support/discrepancy-register-fixture.ts";

// L7: dev/docs/test-design/harness/L7-unit/L7-l8-discrepancy-register-test-design.md (#2481)。
// 001〜013 は純関数、014・015 は loader と doctor check。

function run(mutate: (reg: DsrRegister) => void) {
  const reg = dsrOk();
  mutate(reg);
  return checkDiscrepancyRegister(reg);
}

// 一時 repo は導入先の形なので、台帳は論理名で置く。
const REGISTER = logicalName("dev/docs/process/l8-discrepancy-register.yaml");

function repoWith(text?: string): string {
  const root = mkdtempSync(join(tmpdir(), "dsr-"));
  mkdirSync(join(root, dirname(REGISTER)), { recursive: true });
  if (text !== undefined) {
    writeFileSync(join(root, REGISTER), text);
  }
  return root;
}

describe("L8 discrepancy register (pure)", () => {
  it("CANDIDATE-U-DSR-001: dsr-ok passes", () => {
    expect(run(() => {})).toEqual({ ok: true, findings: [], count: 2 });
  });

  it("CANDIDATE-U-DSR-002: zero discrepancies passes", () => {
    expect(run((r) => (r.discrepancies = []))).toEqual({ ok: true, findings: [], count: 0 });
  });

  it("CANDIDATE-U-DSR-003: pending is unresolved and denied", () => {
    const r = run((reg) => {
      reg.discrepancies[0].disposition = "pending";
      delete reg.discrepancies[0].triager_family;
    });
    expect(r.ok).toBe(false);
    expect(r.findings).toContain("dr.unresolved:DSR-001");
  });

  it("CANDIDATE-U-DSR-004: all three destinations are accepted", () => {
    const r = run((reg) => {
      reg.discrepancies = [
        dsrRow("A", "fix_implementation", "claude", "codex"),
        dsrRow("B", "backfill_design", "claude", "codex"),
        dsrRow("C", "escalate_design_decision", "claude", "codex"),
      ];
    });
    expect(r).toEqual({ ok: true, findings: [], count: 3 });
  });

  it("CANDIDATE-U-DSR-005: array of two destinations is denied", () => {
    const r = run((reg) => {
      reg.discrepancies[0].disposition = ["fix_implementation", "backfill_design"];
    });
    expect(r.findings).toContain("dr.multiple_destinations:DSR-001");
  });

  it("CANDIDATE-U-DSR-006: composite string is multiple, not schema_invalid", () => {
    const r = run((reg) => {
      reg.discrepancies[0].disposition = "fix_implementation,backfill_design";
    });
    expect(r.findings).toEqual(["dr.multiple_destinations:DSR-001"]);
  });

  it("CANDIDATE-U-DSR-007: same family triage is denied", () => {
    const r = run((reg) => {
      reg.discrepancies[0].triager_family = "claude";
    });
    expect(r.ok).toBe(false);
    expect(r.findings).toContain("dr.same_family_triage:DSR-001");
  });

  it("CANDIDATE-U-DSR-008: missing triager, and pending hides family check", () => {
    const missing = run((reg) => {
      delete reg.discrepancies[0].triager_family;
    });
    expect(missing.findings).toContain("dr.triager_missing:DSR-001");
    const pending = run((reg) => {
      reg.discrepancies[0].disposition = "pending";
      reg.discrepancies[0].triager_family = "claude";
    });
    expect(pending.findings).toEqual(["dr.unresolved:DSR-001"]);
  });

  it("CANDIDATE-U-DSR-009: duplicate id is denied", () => {
    const r = run((reg) => {
      reg.discrepancies[1].id = "DSR-001";
    });
    expect(r.findings).toContain("dr.duplicate_id:DSR-001");
  });

  it("CANDIDATE-U-DSR-010: schema violations give only schema_invalid", () => {
    const cases: ((reg: DsrRegister) => void)[] = [
      (reg) => (reg.schema_version = "other"),
      (reg) => ((reg as unknown as { discrepancies: unknown }).discrepancies = "x"),
      (reg) => ((reg.discrepancies[0] as unknown as Record<string, unknown>).extra = 1),
      (reg) => (reg.discrepancies[0].disposition = "ignore"),
      (reg) => (reg.discrepancies[0].author_family = "gemini"),
      (reg) =>
        ((reg.discrepancies[0] as unknown as { disposition: string }).disposition =
          "ignore,backfill_design"),
      (reg) =>
        ((reg.discrepancies[0] as unknown as { disposition: string }).disposition =
          "ignore|backfill_design"),
    ];
    for (const mutate of cases) {
      const r = run(mutate);
      expect(r.ok).toBe(false);
      expect(r.findings.length).toBeGreaterThan(0);
      expect(r.findings.every((f) => f.startsWith("dr.schema_invalid:"))).toBe(true);
    }
  });

  it("CANDIDATE-U-DSR-011: collects every finding, sorted, input unchanged", () => {
    const build = (): DsrRegister => {
      const reg = dsrOk();
      reg.discrepancies = [
        dsrRow("U", "pending", "claude", "codex"),
        dsrRow("M", "backfill_design", "claude", "codex"),
        dsrRow("S", "fix_implementation", "codex", "codex"),
      ];
      delete reg.discrepancies[0].triager_family;
      reg.discrepancies[1].disposition = ["fix_implementation", "backfill_design"];
      return reg;
    };
    const reg = build();
    const before = JSON.stringify(reg);
    const r = checkDiscrepancyRegister(reg);
    expect(r.findings).toEqual([
      "dr.multiple_destinations:M",
      "dr.same_family_triage:S",
      "dr.unresolved:U",
    ]);
    expect(JSON.stringify(reg)).toBe(before);
    const reversed = build();
    reversed.discrepancies.reverse();
    expect(checkDiscrepancyRegister(reversed)).toEqual(r);
  });

  it("CANDIDATE-U-DSR-012: one pending item fails the release gate", () => {
    expect(run(() => {}).ok).toBe(true);
    const r = run((reg) => {
      reg.discrepancies[1].disposition = "pending";
      delete reg.discrepancies[1].triager_family;
    });
    expect(r.ok).toBe(false);
  });

  it("CANDIDATE-U-DSR-013: non-mapping input does not throw", () => {
    for (const input of [null, [], "text", 3, undefined]) {
      const r = checkDiscrepancyRegister(input);
      expect(r.ok).toBe(false);
      expect(r.findings.some((f) => f.startsWith("dr.schema_invalid:"))).toBe(true);
    }
  });
});

describe("L8 discrepancy register (loader and doctor)", () => {
  it("CANDIDATE-U-DSR-014: loader reads the register or throws", () => {
    const good = YAML.stringify(dsrOk());
    expect(loadDiscrepancyRegister(repoWith(good))).toEqual(dsrOk());
    // 他の file (dev/docs/process 配下の別名) だけがある repo では読めない扱いになる (path 固定)。
    const other = repoWith();
    writeFileSync(join(other, dirname(REGISTER), "other.yaml"), good);
    expect(() => loadDiscrepancyRegister(other)).toThrow(DiscrepancyRegisterUnreadable);
    expect(() => loadDiscrepancyRegister(repoWith())).toThrow(DiscrepancyRegisterUnreadable);
    expect(() => loadDiscrepancyRegister(repoWith(": : [unclosed"))).toThrow(
      DiscrepancyRegisterUnreadable,
    );
  });

  it("CANDIDATE-U-DSR-015: doctor check reports ok, violation and unreadable", () => {
    const good = checkL8DiscrepancyGateDoctor(repoWith(YAML.stringify(dsrOk())));
    expect(good.ok).toBe(true);
    expect(good.messages).toHaveLength(1);
    expect(good.messages[0].startsWith("l8-discrepancy-gate - ok:")).toBe(true);

    const bad = dsrOk();
    bad.discrepancies[0].disposition = "pending";
    delete bad.discrepancies[0].triager_family;
    const violation = checkL8DiscrepancyGateDoctor(repoWith(YAML.stringify(bad)));
    expect(violation.ok).toBe(false);
    expect(violation.messages).toContain("l8-discrepancy-gate - violation: dr.unresolved:DSR-001");

    const missing = checkL8DiscrepancyGateDoctor(repoWith());
    expect(missing).toEqual({
      messages: ["l8-discrepancy-gate - violation: register could not be read"],
      ok: false,
    });

    expect(FULL_DOCTOR_OUTPUT_IDS).toContain("l8-discrepancy-gate");
    const real = checkL8DiscrepancyGateDoctor(process.cwd());
    expect(real.ok).toBe(true);
  });
});
