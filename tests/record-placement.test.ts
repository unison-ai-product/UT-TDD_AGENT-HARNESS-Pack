import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  projectReviewVerdict,
  type ReviewAttestation,
  type ReviewAttestationRequest,
} from "../src/feedback/review-attestation.ts";
import { checkRecordPlacement, classifyPlacementTarget } from "../src/lint/record-placement.ts";
import { checkPlacementAt, loadPlacementFiles } from "../src/lint/record-placement-inputs.ts";

const head = "a".repeat(40);
const receipt = ".ut-tdd/review/receipts";
const design = "dev/docs/design/harness/L6-function-design/x.md";

function rules(path: string, text: string): string[] {
  return checkRecordPlacement([{ path, text }]).map((finding) => finding.rule);
}

function request(): ReviewAttestationRequest {
  return {
    memoryId: "memory-recpl",
    pr: 731,
    exactHead: head,
    reviewRevision: "review-recpl-1",
    authorFamily: "claude",
    requestedAt: "2026-07-31T01:00:00.000Z",
  };
}

function attestation(completedAt: string): ReviewAttestation {
  return {
    provider: "codex",
    role: "blind-reviewer",
    model: "gpt-6.1-sol",
    pr: 731,
    head,
    reviewRevision: "review-recpl-1",
    startedAt: "2026-07-31T01:00:00.000Z",
    completedAt,
    exitCode: 0,
  };
}

describe("machine record placement lint", () => {
  it("CANDIDATE-U-RECPL-001: classifies records and design docs only", () => {
    expect(classifyPlacementTarget(`${receipt}/a.json`)).toBe("record");
    expect(classifyPlacementTarget(".ut-tdd/review/requests/a.md")).toBe("record");
    expect(classifyPlacementTarget(".ut-tdd\\review\\receipts\\a.json")).toBe("record");
    expect(classifyPlacementTarget(design)).toBe("design_doc");
    expect(classifyPlacementTarget("docs/test-design/harness/L7-x.md")).toBe("design_doc");
    expect(classifyPlacementTarget(".ut-tdd/audit/A-1.md")).toBeNull();
    expect(classifyPlacementTarget("src/a.ts")).toBeNull();
  });

  it("CANDIDATE-U-RECPL-002: a record written only as markdown is a finding", () => {
    expect(rules(`${receipt}/r.json`, "{}")).toEqual([]);
    expect(rules(".ut-tdd/review/requests/r.md", "# verdict PASS")).toEqual(["record-not-json"]);
  });

  it("CANDIDATE-U-RECPL-003: one record per file; unreadable JSON is not a success", () => {
    expect(rules(`${receipt}/a.json`, '{"verdict":"PASS"}')).toEqual([]);
    expect(rules(`${receipt}/b.json`, "[{},{}]")).toEqual(["record-multiple-per-file"]);
    expect(rules(`${receipt}/c.json`, '{"records":[{},{}]}')).toEqual(["record-multiple-per-file"]);
    expect(rules(`${receipt}/d.json`, "{broken")).toEqual(["record-unreadable"]);
  });

  it("CANDIDATE-U-RECPL-004: receipts written by the real writer are one record per file (U-RVATT-003/004)", () => {
    const root = mkdtempSync(join(tmpdir(), "ut-tdd-recpl-"));
    try {
      const verdictFile = join(root, "reviewer.verdict");
      writeFileSync(verdictFile, "VERDICT: PASS\n", "utf8");
      const project = (completedAt: string) =>
        projectReviewVerdict({
          repoRoot: root,
          request: request(),
          attestation: attestation(completedAt),
          verdictFile,
        });
      expect(project("2026-07-31T01:05:00.000Z")).toMatchObject({ ok: true });
      expect(project("2026-07-31T01:05:00.000Z")).toMatchObject({ ok: true });
      expect(project("2026-07-31T01:05:00.001Z")).toMatchObject({ ok: true });
      const loaded = loadPlacementFiles(root);
      expect(loaded.unreadable).toEqual([]);
      expect(loaded.files.filter((file) => file.path.startsWith(receipt))).toHaveLength(2);
      expect(checkRecordPlacement(loaded.files)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("CANDIDATE-U-RECPL-005: a design doc must not hold a record written in markdown", () => {
    expect(rules(design, "receipt_id: rv-1\n")).toEqual(["design-doc-evidence-body"]);
    expect(rules(design, "intro\nrecord_id: x\n")).toEqual(["design-doc-evidence-body"]);
    expect(rules(design, "receipt: rv-1 sha256:abc\n")).toEqual([]);
    expect(rules(design, "# 見出しだけ\n")).toEqual([]);
  });

  it("CANDIDATE-U-RECPL-006: a design doc must not paste an evidence body", () => {
    const fence = (body: string) => `\`\`\`json\n${body}\n\`\`\`\n`;
    expect(rules(design, fence('{"verdict":"PASS","digest":"sha256:a"}'))).toEqual([
      "design-doc-evidence-body",
    ]);
    expect(rules(design, fence('{"verdict":"PASS","headSha":"abc"}'))).toEqual([
      "design-doc-evidence-body",
    ]);
    expect(rules(design, fence('{"verdict":"PASS"}'))).toEqual([]);
    expect(rules(design, 'prose "verdict" and "digest" outside a fence\n')).toEqual([]);
    // 閉じフェンスが無く EOF で終わっても証跡本体を見逃さない
    const unclosed = '```json\n{"verdict":"PASS","digest":"sha256:a"}\n';
    expect(rules(design, unclosed)).toEqual(["design-doc-evidence-body"]);
    expect(rules(design, unclosed.replaceAll("\n", "\r\n"))).toEqual(["design-doc-evidence-body"]);
    expect(checkRecordPlacement([{ path: design, text: `intro\n${unclosed}` }])[0]?.line).toBe(2);
    expect(rules(design, '```json\n{"verdict":"PASS"}\n')).toEqual([]);
  });

  it("CANDIDATE-U-RECPL-007: findings are ordered and independent of input order", () => {
    const files = [
      { path: `${receipt}/z.json`, text: "[]" },
      { path: design, text: "receipt_id: x\n" },
      { path: `${receipt}/a.json`, text: "{broken" },
    ];
    const forward = checkRecordPlacement(files);
    expect(checkRecordPlacement([...files].reverse())).toEqual(forward);
    expect(forward.map((finding) => finding.path)).toEqual([
      `${receipt}/a.json`,
      `${receipt}/z.json`,
      design,
    ]);
  });

  it("CANDIDATE-U-RECPL-012: unreadable targets are findings, an absent root is normal", () => {
    const root = mkdtempSync(join(tmpdir(), "ut-tdd-recpl-io-"));
    try {
      mkdirSync(join(root, "docs"), { recursive: true });
      expect(loadPlacementFiles(root)).toEqual({ files: [], unreadable: [] });
      expect(checkPlacementAt(root)).toEqual([]);

      // (a) 列挙の失敗: 置き場の位置に file がある
      mkdirSync(join(root, ".ut-tdd/review"), { recursive: true });
      writeFileSync(join(root, receipt), "not a directory", "utf8");
      expect(checkPlacementAt(root)).toEqual([
        { path: receipt, rule: "placement-unreadable", line: 1 },
      ]);
      rmSync(join(root, receipt));

      // (d) 正常な receipt は読める
      mkdirSync(join(root, receipt), { recursive: true });
      writeFileSync(join(root, receipt, "r.json"), "{}", "utf8");
      expect(checkPlacementAt(root)).toEqual([]);

      // (b) 読み込みの失敗: 例外を注入しても空の成功にならない
      const failing = () => {
        throw new Error("EIO");
      };
      expect(checkPlacementAt(root, failing)).toEqual([
        { path: `${receipt}/r.json`, rule: "placement-unreadable", line: 1 },
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
