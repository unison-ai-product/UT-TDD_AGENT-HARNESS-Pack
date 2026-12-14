import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CODE_SIZE_LIMITS } from "../src/lint/code-size.ts";
import { DOC_SPLIT_LIMITS } from "../src/lint/doc-split.ts";
import { buildBranchProtectionPayload } from "../src/setup/branch-protection.ts";
import {
  applyDistributedFiles,
  verifyDistributedFiles,
} from "../src/setup/consumer-distributed-files.ts";
import { digestConsumerRuntimeBytes } from "../src/setup/consumer-node-runtime.ts";
import {
  DEFAULT_CONTROL_BASELINE,
  loadConsumerOverrides,
  OVERRIDES_DIR,
} from "../src/setup/consumer-overrides.ts";
import { removeTestTree } from "./support/temp-tree.ts";

const roots: string[] = [];
function fixture(files: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), "ut-overrides-"));
  roots.push(root);
  for (const [name, text] of Object.entries(files)) place(root, name, text);
  return root;
}
function place(root: string, name: string, text: string): void {
  mkdirSync(join(root, OVERRIDES_DIR), { recursive: true });
  writeFileSync(join(root, OVERRIDES_DIR, name), text);
}
const json = (value: unknown): string => JSON.stringify(value);
afterEach(() => {
  for (const r of roots.splice(0)) removeTestTree(r);
});

function reasons(root: string): string[] {
  const r = loadConsumerOverrides(root);
  return r.ok ? [] : r.rejections.map((x) => x.reason);
}

describe("consumer overrides load", () => {
  it("CANDIDATE-U-CONOVR-001 loads absent and strengthening overrides", () => {
    const none = loadConsumerOverrides(fixture());
    expect(none.ok && none.effective.thresholds).toEqual({
      "code-size.maxFileLines": 500,
      "doc-split.maxLines": 400,
      "review.minApprovals": 1,
    });
    const root = fixture({
      "a.json": json({
        schemaVersion: 1,
        thresholds: { "code-size.maxFileLines": 400, "review.minApprovals": 2 },
        additionalChecks: ["extra-check"],
        templates: { pr: "text" },
        glossary: { UT: "unit test" },
      }),
    });
    const r = loadConsumerOverrides(root);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.effective.thresholds["code-size.maxFileLines"]).toBe(400);
      expect(r.effective.thresholds["review.minApprovals"]).toBe(2);
      expect(r.effective.additionalChecks).toEqual(["extra-check"]);
      expect(r.effective.templates).toEqual({ pr: "text" });
      expect(r.effective.glossary).toEqual({ UT: "unit test" });
    }
  });

  it("CANDIDATE-U-CONOVR-002 is deterministic and dedups checks", () => {
    const a = fixture({
      "a.json": json({ additionalChecks: ["b", "a"] }),
      "b.json": json({ additionalChecks: ["a", "c"] }),
    });
    const b = fixture({
      "b.json": json({ additionalChecks: ["a", "c"] }),
      "a.json": json({ additionalChecks: ["b", "a"] }),
    });
    const ra = loadConsumerOverrides(a);
    expect(loadConsumerOverrides(b)).toEqual(ra);
    expect(ra.ok && ra.effective.additionalChecks).toEqual(["a", "b", "c"]);
  });

  it("CANDIDATE-U-CONOVR-003 rejects a weakened max threshold (negative)", () => {
    for (const value of [501, 1000]) {
      const r = loadConsumerOverrides(
        fixture({ "w.json": json({ thresholds: { "code-size.maxFileLines": value } }) }),
      );
      expect(r.ok).toBe(false);
      expect("effective" in r).toBe(false);
      if (!r.ok) {
        expect(r.rejections).toEqual([
          { file: "w.json", key: "code-size.maxFileLines", reason: "override_threshold_weakened" },
        ]);
      }
    }
  });

  it("CANDIDATE-U-CONOVR-004 rejects a weakened min threshold (negative)", () => {
    expect(
      reasons(fixture({ "w.json": json({ thresholds: { "review.minApprovals": 0 } }) })),
    ).toEqual(["override_threshold_weakened"]);
  });

  it("CANDIDATE-U-CONOVR-005 accepts equal and one-step stricter values", () => {
    const eq = fixture({
      "a.json": json({ thresholds: { "code-size.maxFileLines": 500, "review.minApprovals": 1 } }),
    });
    expect(loadConsumerOverrides(eq).ok).toBe(true);
    const strict = fixture({
      "a.json": json({ thresholds: { "code-size.maxFileLines": 499, "review.minApprovals": 2 } }),
    });
    expect(loadConsumerOverrides(strict).ok).toBe(true);
  });

  it("CANDIDATE-U-CONOVR-006 rejects control-disabling keys by name (negative)", () => {
    for (const key of [
      "disabledChecks",
      "skipReview",
      "bypassMerge",
      "gates",
      "review",
      "merge",
      "checks",
    ]) {
      expect(reasons(fixture({ "x.json": json({ [key]: true }) }))).toEqual([
        "override_weakens_control",
      ]);
    }
  });

  it("CANDIDATE-U-CONOVR-007 rejects unknown keys and unknown thresholds", () => {
    expect(reasons(fixture({ "x.json": json({ foo: 1 }) }))).toEqual(["override_key_not_allowed"]);
    expect(reasons(fixture({ "x.json": json({ thresholds: { "no.such": 1 } }) }))).toEqual([
      "override_threshold_unknown",
    ]);
  });

  it("CANDIDATE-U-CONOVR-008 rejects invalid values and files", () => {
    const value = (doc: unknown) => reasons(fixture({ "x.json": json(doc) }));
    expect(value({ thresholds: { "code-size.maxFileLines": 1.5 } })).toEqual([
      "override_value_invalid",
    ]);
    expect(value({ thresholds: { "code-size.maxFileLines": "1" } })).toEqual([
      "override_value_invalid",
    ]);
    expect(value({ additionalChecks: "a" })).toEqual(["override_value_invalid"]);
    expect(value({ additionalChecks: ["BAD ID"] })).toEqual(["override_value_invalid"]);
    expect(value({ templates: { a: 1 } })).toEqual(["override_value_invalid"]);
    expect(value({ schemaVersion: 2 })).toEqual(["override_value_invalid"]);
    expect(reasons(fixture({ "x.json": "{not json" }))).toEqual(["override_file_invalid"]);
    expect(reasons(fixture({ "x.txt": "{}" }))).toEqual(["override_file_invalid"]);
    const sub = fixture();
    mkdirSync(join(sub, OVERRIDES_DIR, "nested"), { recursive: true });
    expect(reasons(sub)).toEqual(["override_file_invalid"]);
  });

  it("CANDIDATE-U-CONOVR-009 is fail-closed and lists every violation", () => {
    const root = fixture({
      "a.json": json({ thresholds: { "code-size.maxFileLines": 300 } }),
      "b.json": json({ additionalChecks: ["ok"] }),
      "c.json": json({
        thresholds: { "doc-split.maxLines": 999, "review.minApprovals": 0 },
      }),
    });
    const r = loadConsumerOverrides(root);
    expect(r.ok).toBe(false);
    expect("effective" in r).toBe(false);
    if (!r.ok)
      expect(r.rejections.map((x) => x.key)).toEqual(["doc-split.maxLines", "review.minApprovals"]);
  });

  it("CANDIDATE-U-CONOVR-010 rejects duplicate text keys and takes the strictest threshold", () => {
    expect(
      reasons(
        fixture({
          "a.json": json({ templates: { pr: "1" } }),
          "b.json": json({ templates: { pr: "2" } }),
        }),
      ),
    ).toEqual(["override_duplicate_key"]);
    for (const order of [
      ["a.json", "b.json"],
      ["b.json", "a.json"],
    ]) {
      const files = {
        [order[0]]: json({ thresholds: { "code-size.maxFileLines": 400 } }),
        [order[1]]: json({ thresholds: { "code-size.maxFileLines": 300 } }),
      };
      const r = loadConsumerOverrides(fixture(files));
      expect(r.ok && r.effective.thresholds["code-size.maxFileLines"]).toBe(300);
    }
  });

  it("CANDIDATE-U-CONOVR-008 fails closed when the overrides directory cannot be listed (negative)", () => {
    for (const code of ["EACCES", "EPERM", "ENOTDIR"]) {
      const r = loadConsumerOverrides("/x", {
        listDir: () => {
          throw Object.assign(new Error(code), { code });
        },
        readText: () => "",
      });
      expect(r).toEqual({
        ok: false,
        rejections: [{ file: OVERRIDES_DIR, key: "", reason: "override_file_invalid" }],
      });
    }
    const real = fixture();
    mkdirSync(join(real, ".ut-tdd"), { recursive: true });
    writeFileSync(join(real, OVERRIDES_DIR), "i am a file, not a directory");
    expect(reasons(real)).toEqual(["override_file_invalid"]);
  });

  it("baseline matches the live gate constants", () => {
    expect(DEFAULT_CONTROL_BASELINE.thresholds["code-size.maxFileLines"]).toEqual({
      value: CODE_SIZE_LIMITS.src.lines,
      direction: "max",
    });
    expect(DEFAULT_CONTROL_BASELINE.thresholds["doc-split.maxLines"]).toEqual({
      value: DOC_SPLIT_LIMITS["l6-topic"].lines,
      direction: "max",
    });
    expect(DEFAULT_CONTROL_BASELINE.thresholds["review.minApprovals"]).toEqual({
      value:
        buildBranchProtectionPayload().required_pull_request_reviews
          .required_approving_review_count,
      direction: "min",
    });
  });
});

describe("consumer distributed files", () => {
  const bytes = (s: string) => new TextEncoder().encode(s);
  const snapshot = (root: string) =>
    readdirSync(join(root, OVERRIDES_DIR)).map((n) => [
      n,
      readFileSync(join(root, OVERRIDES_DIR, n), "utf8"),
    ]);

  it("CANDIDATE-U-CONOVR-011 keeps overrides byte-identical across an upgrade", () => {
    const root = fixture({ "a.json": json({ thresholds: { "code-size.maxFileLines": 400 } }) });
    const before = snapshot(root);
    const effectiveBefore = loadConsumerOverrides(root);
    const r = applyDistributedFiles(root, [
      { path: "AGENTS.md", content: bytes("v2") },
      { path: ".claude/settings.json", content: bytes("{}") },
    ]);
    expect(r).toEqual({ ok: true, written: ["AGENTS.md", ".claude/settings.json"] });
    expect(readFileSync(join(root, "AGENTS.md"), "utf8")).toBe("v2");
    expect(snapshot(root)).toEqual(before);
    expect(loadConsumerOverrides(root)).toEqual(effectiveBefore);
  });

  it("CANDIDATE-U-CONOVR-012 refuses writes into overrides or outside root (negative)", () => {
    const root = fixture({ "a.json": json({}) });
    const bad: [string, string][] = [
      [".ut-tdd/overrides/x.json", "distributed_path_in_overrides"],
      [".ut-tdd\\overrides\\x.json", "distributed_path_in_overrides"],
      ["./.ut-tdd/overrides/../overrides/x.json", "distributed_path_in_overrides"],
      [".UT-TDD/Overrides/x.json", "distributed_path_in_overrides"],
      ["../outside", "distributed_path_invalid"],
      ["/abs/path", "distributed_path_invalid"],
    ];
    for (const [path, reason] of bad) {
      const r = applyDistributedFiles(root, [
        { path: "first.txt", content: bytes("1") },
        { path, content: bytes("x") },
      ]);
      expect(r).toEqual({ ok: false, reason, path });
    }
    expect(readdirSync(root).sort()).toEqual([".ut-tdd"]);
    expect(snapshot(root)).toEqual([["a.json", "{}"]]);
  });

  const expectedFor = (files: Record<string, string>) =>
    Object.entries(files).map(([path, text]) => ({
      path,
      digest: digestConsumerRuntimeBytes(bytes(text)),
    }));

  it("CANDIDATE-U-CONOVR-013 verifies matching digests", () => {
    const root = fixture();
    const files = { "a.txt": "A", "b.txt": "B" };
    applyDistributedFiles(
      root,
      Object.entries(files).map(([path, t]) => ({ path, content: bytes(t) })),
    );
    expect(verifyDistributedFiles(root, expectedFor(files))).toEqual({ ok: true, findings: [] });
  });

  it("CANDIDATE-U-CONOVR-014 detects a direct edit (negative)", () => {
    const root = fixture();
    const files = { "a.txt": "A", "b.txt": "B" };
    applyDistributedFiles(
      root,
      Object.entries(files).map(([path, t]) => ({ path, content: bytes(t) })),
    );
    writeFileSync(join(root, "a.txt"), "A!");
    const r = verifyDistributedFiles(root, expectedFor(files));
    expect(r.ok).toBe(false);
    expect(r.findings).toEqual([
      {
        path: "a.txt",
        reason: "digest_mismatch",
        expected: digestConsumerRuntimeBytes(bytes("A")),
        actual: digestConsumerRuntimeBytes(bytes("A!")),
      },
    ]);
  });

  it("CANDIDATE-U-CONOVR-015 reports missing files and override paths as findings", () => {
    const root = fixture({ "a.json": "{}" });
    const digest = digestConsumerRuntimeBytes(bytes("x"));
    const r = verifyDistributedFiles(root, [
      { path: "gone.txt", digest },
      { path: ".ut-tdd/overrides/a.json", digest },
    ]);
    expect(r.ok).toBe(false);
    expect(r.findings.map((f) => [f.path, f.reason])).toEqual([
      ["gone.txt", "missing"],
      [".ut-tdd/overrides/a.json", "distributed_path_in_overrides"],
    ]);
  });

  it("CANDIDATE-U-CONOVR-017 checks the managed block only (negative)", () => {
    const block = "<!-- UT-TDD:managed:start -->\nrules\n<!-- UT-TDD:managed:end -->";
    const root = fixture();
    const expected = [
      { path: "AGENTS.md", digest: digestConsumerRuntimeBytes(bytes(block)), block: true as const },
    ];
    const write = (text: string) => writeFileSync(join(root, "AGENTS.md"), text);
    write(`mine\n${block}\n`);
    expect(verifyDistributedFiles(root, expected).ok).toBe(true);
    write(`changed outside\n${block}\nmore\n`);
    expect(verifyDistributedFiles(root, expected).ok).toBe(true);
    write(`mine\n${block.replace("rules", "weaker")}\n`);
    expect(verifyDistributedFiles(root, expected).findings.map((f) => f.reason)).toEqual([
      "digest_mismatch",
    ]);
    for (const text of ["no block", "<!-- UT-TDD:managed:start -->\nrules", `${block}\n${block}`]) {
      write(text);
      expect(verifyDistributedFiles(root, expected).findings.map((f) => f.reason)).toEqual([
        "managed_block_missing",
      ]);
    }
  });

  it("CANDIDATE-U-CONOVR-018 scans every path, not only the first mismatch (negative)", () => {
    const root = fixture();
    const files = { "a.txt": "A", "b.txt": "B", "c.txt": "C" };
    applyDistributedFiles(
      root,
      Object.entries(files).map(([path, t]) => ({ path, content: bytes(t) })),
    );
    writeFileSync(join(root, "a.txt"), "A!");
    writeFileSync(join(root, "c.txt"), "C!");
    const r = verifyDistributedFiles(root, expectedFor(files));
    expect(r.findings.map((f) => [f.path, f.reason])).toEqual([
      ["a.txt", "digest_mismatch"],
      ["c.txt", "digest_mismatch"],
    ]);
  });
});
