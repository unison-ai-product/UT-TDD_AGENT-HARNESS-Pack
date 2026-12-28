import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildFullDoctorCheckDefinitions } from "../src/doctor/check-registry.ts";
import {
  FULL_DOCTOR_OUTPUT_IDS,
  SOURCE_DOC_LANE_OUTPUT_IDS,
  TOOLCHAIN_DOCTOR_OUTPUT_IDS,
} from "../src/doctor/profiles.ts";
import { nodeDoctorDeps } from "../src/doctor/runtime-state.ts";
import { checkReviewDispatchOrphans } from "../src/feedback/review-dispatch-orphan.ts";
import { removeTestTree } from "./support/temp-tree.ts";

const NOW = "2026-12-17T12:00:00.000Z";
const HEAD = "a".repeat(40);

function request(pr = 301, memoryId = "m1") {
  return {
    memoryId,
    pr,
    exactHead: HEAD,
    reviewRevision: "r1",
    authorFamily: "claude",
    requestedAt: "2026-12-17T10:00:00.000Z",
  };
}

function receipt(overrides: Record<string, unknown> = {}) {
  return {
    memoryId: "m1",
    pr: 301,
    head: HEAD,
    reviewRevision: "r1",
    reviewerFamily: "codex",
    kind: "acknowledged",
    at: "2026-12-17T10:05:00.000Z",
    ...overrides,
  };
}

function fixture(
  requests: unknown[],
  receipts: unknown[],
  raw?: { requests?: string; receipts?: string },
): { root: string; done: () => void } {
  const root = mkdtempSync(join(tmpdir(), "rvorph-"));
  const base = join(root, ".ut-tdd", "review");
  mkdirSync(join(base, "requests"), { recursive: true });
  mkdirSync(join(base, "receipts"), { recursive: true });
  for (const [index, value] of requests.entries()) {
    const name = `r${String(index).padStart(3, "0")}.json`;
    writeFileSync(join(base, "requests", name), JSON.stringify(value));
  }
  for (const [index, value] of receipts.entries()) {
    const name = `c${String(index).padStart(3, "0")}.json`;
    writeFileSync(join(base, "receipts", name), JSON.stringify(value));
  }
  if (raw?.requests) writeFileSync(join(base, "requests", "bad.json"), raw.requests);
  if (raw?.receipts) writeFileSync(join(base, "receipts", "bad.json"), raw.receipts);
  return { root, done: () => removeTestTree(root) };
}

describe("review-dispatch-orphan doctor check", () => {
  it("CANDIDATE-U-RVORPH-001 受領の無い依頼を warning で出し ok を保つ", () => {
    const f = fixture([request()], []);
    try {
      const result = checkReviewDispatchOrphans(f.root, NOW);
      expect(result.ok).toBe(true);
      expect(result.messages.join("\n")).toContain("受領の無い依頼 1 件");
      expect(result.messages.join("\n")).toContain(`PR #301 m1@r1#${HEAD}`);
    } finally {
      f.done();
    }
  });

  it("CANDIDATE-U-RVORPH-002 依頼に対応しない受領を orphan_receipt として出す", () => {
    const f = fixture([], [receipt({ memoryId: "m9" })]);
    try {
      const result = checkReviewDispatchOrphans(f.root, NOW);
      expect(result.ok).toBe(true);
      const text = result.messages.join("\n");
      expect(text).toContain("依頼に対応しない受領 1 件");
      expect(text).toContain(`orphan_receipt:unmatched_identity:m9@301@${HEAD}@r1`);
    } finally {
      f.done();
    }
  });

  it("CANDIDATE-U-RVORPH-003 受理できる受領のある依頼には出さず、受理されない受領は受領とみなさない", () => {
    const ok = fixture([request()], [receipt()]);
    const inReview = fixture([request()], [receipt({ kind: "in_review" })]);
    const verdict = fixture([request()], [receipt({ kind: "verdict", verdict: "PASS" })]);
    const sameFamily = fixture([request()], [receipt({ reviewerFamily: "claude" })]);
    const before = fixture([request()], [receipt({ at: "2026-12-17T09:00:00.000Z" })]);
    try {
      for (const accepted of [ok, inReview, verdict]) {
        expect(checkReviewDispatchOrphans(accepted.root, NOW).messages).toEqual([
          "review-dispatch-orphan — OK",
        ]);
      }
      expect(checkReviewDispatchOrphans(sameFamily.root, NOW).messages.join("\n")).toContain(
        "受領の無い依頼 1 件",
      );
      expect(checkReviewDispatchOrphans(before.root, NOW).messages.join("\n")).toContain(
        "受領の無い依頼 1 件",
      );
    } finally {
      ok.done();
      inReview.done();
      verdict.done();
      sameFamily.done();
      before.done();
    }
  });

  it("CANDIDATE-U-RVORPH-004 入力が無ければ OK、壊れていれば OK と言わず例外にしない", () => {
    const empty = mkdtempSync(join(tmpdir(), "rvorph-empty-"));
    const broken = fixture([], [], { requests: "{" });
    const nullRequest = fixture([], [], { requests: "null" });
    const nullReceipt = fixture([request()], [], { receipts: "null" });
    try {
      const result = checkReviewDispatchOrphans(empty, NOW);
      expect(result).toEqual({ ok: true, messages: ["review-dispatch-orphan — OK"] });
      for (const unreadable of [broken, nullRequest, nullReceipt]) {
        const bad = checkReviewDispatchOrphans(unreadable.root, NOW);
        expect(bad.ok).toBe(true);
        expect(bad.messages).toHaveLength(1);
        expect(bad.messages[0]).toContain("入力を読めない");
      }
    } finally {
      removeTestTree(empty);
      broken.done();
      nullRequest.done();
      nullReceipt.done();
    }
  });

  it("CANDIDATE-U-RVORPH-005 個別行は種別ごとに 10 件までで、入力の順に依存しない", () => {
    const prs = Array.from({ length: 12 }, (_, index) => 301 + index);
    const requests = prs.map((pr) => request(pr, `m${pr}`));
    const receipts = prs.map((pr) => receipt({ pr, memoryId: `x${pr}` }));
    const forward = fixture(requests, receipts);
    const reversed = fixture([...requests].reverse(), [...receipts].reverse());
    try {
      const a = checkReviewDispatchOrphans(forward.root, NOW);
      const b = checkReviewDispatchOrphans(reversed.root, NOW);
      expect(a.messages).toEqual(b.messages);
      expect(a.messages.filter((line) => line.includes("ほか 2 件"))).toHaveLength(2);
      expect(a.messages.filter((line) => line.includes("受領の無い依頼: PR"))).toHaveLength(10);
      expect(a.messages.filter((line) => line.includes("依頼に対応しない受領: "))).toHaveLength(10);
    } finally {
      forward.done();
      reversed.done();
    }
  });

  it("CANDIDATE-U-RVORPH-006 full profile にだけ 1 件登録され run が adapter と一致する", () => {
    const f = fixture([request()], []);
    try {
      const definitions = buildFullDoctorCheckDefinitions(nodeDoctorDeps(f.root)).filter(
        (definition) => definition.id === "review-dispatch-orphan",
      );
      expect(definitions).toHaveLength(1);
      expect(definitions[0]?.profiles).toEqual(["full"]);
      expect(FULL_DOCTOR_OUTPUT_IDS).toContain("review-dispatch-orphan");
      expect(TOOLCHAIN_DOCTOR_OUTPUT_IDS).not.toContain("review-dispatch-orphan");
      expect(SOURCE_DOC_LANE_OUTPUT_IDS).not.toContain("review-dispatch-orphan");
      const ran = definitions[0]?.run();
      expect(ran?.ok).toBe(true);
      expect(ran?.messages.join("\n")).toContain("受領の無い依頼 1 件");
    } finally {
      f.done();
    }
  });
});
