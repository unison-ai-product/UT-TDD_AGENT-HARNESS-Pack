import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { reviewerAdmissionDenial } from "../src/feedback/review-admission-check.ts";
import { evaluateGateReview, REQUIRED_CHECKLIST_IDS } from "../src/gate/review-tier.ts";
import { removeTestTree } from "./support/temp-tree.ts";

// Issue #902 / UTV4-AC-034 (b): record なしの hybrid → fallback 格下げを deny する。
// L7: dev/docs/test-design/harness/L7-unit/L7-provider-stop-fallback-deny-test-design.md

const passingChecklist = () => ({
  items: REQUIRED_CHECKLIST_IDS.map((id) => ({
    id,
    status: "pass" as const,
    evidence: `${id} ok`,
  })),
});

describe("provider stop fallback deny (AC-034 (b))", () => {
  it("CANDIDATE-U-PSFD-001: hybrid 検出下の single-runtime 宣言を判断ゲートで拒否する", () => {
    for (const gate of ["G4", "G0.5"]) {
      for (const mode of ["claude-only", "codex-only"] as const) {
        const r = evaluateGateReview({
          gate,
          mode,
          detectedMode: "hybrid",
          reviewKind: "intra_runtime_subagent",
          checklist: passingChecklist(),
        });
        expect(r.passed).toBe(false);
        expect(r.deny_reason).toBe("provider_stop_record_missing");
        expect(r.detected_mode).toBe("hybrid");
        expect(r.messages[0]?.startsWith("provider_stop_record_missing: ")).toBe(true);
      }
    }
  });

  it("CANDIDATE-U-PSFD-002: 対象外の入力では既存挙動を保つ", () => {
    const a = evaluateGateReview({
      gate: "G4",
      mode: "codex-only",
      reviewKind: "intra_runtime_subagent",
      checklist: passingChecklist(),
    });
    const b = evaluateGateReview({
      gate: "G4",
      mode: "codex-only",
      detectedMode: "codex-only",
      reviewKind: "intra_runtime_subagent",
      checklist: passingChecklist(),
    });
    const c = evaluateGateReview({
      gate: "G4",
      mode: "standalone",
      detectedMode: "hybrid",
      reviewKind: "human",
      humanApproved: true,
    });
    const d = evaluateGateReview({ gate: "G3", mode: "claude-only", detectedMode: "hybrid" });
    for (const r of [a, b, c, d]) {
      expect(r.passed).toBe(true);
      expect(r.deny_reason).toBeUndefined();
    }
    expect(d.cross_agent_review).toBe("not-required");
  });

  it("CANDIDATE-U-PSFD-003: custody 入口で同族 reviewer を受理しない", () => {
    expect(
      reviewerAdmissionDenial({
        authorFamily: "codex",
        provider: "codex",
        model: "gpt-5.5",
      }),
    ).toBe("same_family_reviewer_denied");
    expect(
      reviewerAdmissionDenial({
        authorFamily: "claude",
        provider: "claude",
        model: "claude-opus-4-8",
      }),
    ).toBe("same_family_reviewer_denied");
  });

  it("CANDIDATE-U-PSFD-004: CLI が検出 mode を渡し、宣言による格下げを非 0 終了と failed evidence で拒否する", () => {
    const root = mkdtempSync(join(tmpdir(), "ut-tdd-psfd-"));
    try {
      const binDir = join(root, "bin");
      mkdirSync(binDir);
      const logFile = join(root, "provider-calls.log");
      const fake = (name: string): string => {
        if (process.platform === "win32") {
          const p = join(binDir, `${name}.cmd`);
          writeFileSync(p, ["@echo off", `echo %*>> "${logFile}"`, "exit /b 0", ""].join("\r\n"));
          return p;
        }
        const p = join(binDir, name);
        writeFileSync(p, `#!/bin/sh\necho "$@" >> "${logFile}"\nexit 0\n`, { mode: 0o755 });
        return p;
      };
      const env = {
        ...process.env,
        UT_TDD_CLAUDE_BIN: fake("claude"),
        UT_TDD_CODEX_BIN: fake("codex"),
      };
      const checklistPath = join(root, "checklist.yaml");
      writeFileSync(checklistPath, stringify(passingChecklist()));
      for (const mode of ["claude-only", "codex-only"]) {
        const run = spawnSync(
          "node",
          [
            join(process.cwd(), "src", "cli.ts"),
            "gate",
            "G4",
            "--mode",
            mode,
            "--review-kind",
            "intra_runtime_subagent",
            "--checklist",
            checklistPath,
            "--json",
          ],
          { cwd: root, encoding: "utf8", env, windowsHide: true },
        );
        expect(run.status, run.stderr).not.toBe(0);
        const out = JSON.parse(run.stdout);
        expect(out.passed).toBe(false);
        expect(out.deny_reason).toBe("provider_stop_record_missing");
        expect(out.detected_mode).toBe("hybrid");
      }
      const runsDir = join(root, ".ut-tdd", "gate_runs");
      const files = readdirSync(runsDir).filter((f) => f.endsWith(".json"));
      expect(files.length).toBe(2);
      for (const f of files) {
        expect(JSON.parse(readFileSync(join(runsDir, f), "utf8")).status).toBe("failed");
      }
      const calls = existsSync(logFile)
        ? readFileSync(logFile, "utf8")
            .split(/\r?\n/)
            .filter((l) => l.trim())
        : [];
      for (const line of calls) expect(line.trim().replace(/"/g, "")).toBe("--version");
    } finally {
      removeTestTree(root);
    }
  }, 60_000);
});
