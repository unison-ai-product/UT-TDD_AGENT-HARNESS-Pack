import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  analyzeSecretScan,
  loadSystemSecretScanArtifacts,
  SECRET_SCAN_DIRS,
  secretScanMessages,
} from "../src/lint/secret-scan.ts";
import { removeTestTree } from "./support/temp-tree.ts";

describe("docs-wide secret scan", () => {
  it("U-DOCSECRET-001: detects credential families required by PLAN-L6-62", () => {
    const ghp = `ghp_${"a".repeat(20)}`;
    const aws = `AKIA${"A".repeat(16)}`;
    const bearer = `Authorization: Bearer ${"b".repeat(20)}`;
    const password = `password=${"c".repeat(12)}`;
    const privateKey = ["-----BEGIN", "PRIVATE KEY-----"].join(" ");

    const result = analyzeSecretScan([
      {
        path: "docs/plans/leak.md",
        text: [ghp, aws, bearer, password, privateKey].join("\n"),
      },
    ]);

    expect(result.ok).toBe(false);
    expect(result.violations.map((v) => v.marker).sort()).toEqual([
      "authorization-bearer",
      "aws-access-key",
      "github-token",
      "narrow-secret-token",
      "private-key-block",
      "secret-assignment",
    ]);
  });

  it("U-DOCSECRET-002: allows explicit dummy and placeholder examples without weakening real leaks", () => {
    const dummy = `password=${"d".repeat(12)} dummy`;
    const placeholder = `Authorization: Bearer ${"e".repeat(20)} placeholder`;
    const real = `access_token=${"f".repeat(12)}`;

    const result = analyzeSecretScan([
      { path: "docs/design/security.md", text: [dummy, placeholder, real].join("\n") },
    ]);

    expect(result.violations).toEqual([
      { path: "docs/design/security.md", line: 3, marker: "secret-assignment" },
    ]);
  });

  it("U-DOCSECRET-004: loads docs and runtime memory/audit surfaces as the system scan band", () => {
    const root = mkdtempSync(join(tmpdir(), "ut-tdd-secret-scan-"));
    try {
      mkdirSync(join(root, "docs", "plans"), { recursive: true });
      mkdirSync(join(root, ".ut-tdd", "memory"), { recursive: true });
      writeFileSync(join(root, "docs", "plans", "ok.md"), "# OK\n", "utf8");
      writeFileSync(join(root, ".ut-tdd", "memory", "ok.md"), "# memory\n", "utf8");

      const paths = loadSystemSecretScanArtifacts(root).map((doc) => doc.path);

      expect(paths).toContain("docs/plans/ok.md");
      expect(paths).toContain(".ut-tdd/memory/ok.md");
    } finally {
      removeTestTree(root);
    }
  });

  it("U-DOCSECRET-003: formats actionable doctor messages", () => {
    const token = `ghp_${"g".repeat(20)}`;
    const messages = secretScanMessages(
      analyzeSecretScan([{ path: "docs/plans/x.md", text: token }]),
    );

    expect(messages[0]).toContain("secret-scan — violation credential markers");
    expect(messages[0]).toContain("docs/plans/x.md:1:narrow-secret-token");
  });
});

describe("#2876 secret scan の範囲が移動で縮まない", () => {
  it("CANDIDATE-U-DOCSECRET-DUALROOT-001: scan 対象 dir は旧 docs と dev/docs と product/parts を含む", () => {
    const rels = SECRET_SCAN_DIRS.map((entry) => entry.rel.replaceAll("\\", "/"));
    const docExt = SECRET_SCAN_DIRS.find((entry) => entry.rel === "docs")?.extensions;
    expect(docExt).toEqual([".md", ".json", ".yaml", ".yml"]);
    for (const rel of ["docs", "dev/docs", "product/parts"]) {
      expect(rels).toContain(rel);
      const entry = SECRET_SCAN_DIRS.find((e) => e.rel.replaceAll("\\", "/") === rel);
      expect(entry?.extensions).toEqual(docExt);
    }
    for (const rel of [".ut-tdd/audit", ".ut-tdd/handover", ".ut-tdd/logs", ".ut-tdd/memory"]) {
      expect(rels).toContain(rel);
    }
  });

  it("CANDIDATE-U-DOCSECRET-DUALROOT-002: 移動後の配置の漏洩も旧配置と同じ件数で検出する", () => {
    const leak = `ghp_${"h".repeat(20)}`;
    const scan = (docsSegs: string[]) => {
      const root = mkdtempSync(join(tmpdir(), "ut-tdd-secret-dualroot-"));
      try {
        mkdirSync(join(root, "docs"), { recursive: true });
        mkdirSync(join(root, ...docsSegs, "templates"), { recursive: true });
        writeFileSync(join(root, ...docsSegs, "templates", "leak.md"), leak, "utf8");
        writeFileSync(join(root, ...docsSegs, "templates", "leak.yaml"), leak, "utf8");
        return analyzeSecretScan(loadSystemSecretScanArtifacts(root));
      } finally {
        removeTestTree(root);
      }
    };
    // ghp_ の token は narrow-secret-token と github-token の両方に当たる (U-DOCSECRET-001 と同じ契約)。
    const summarize = (result: ReturnType<typeof scan>) => ({
      files: new Set(result.violations.map((v) => v.path)).size,
      markers: result.violations.map((v) => v.marker).sort(),
    });
    const before = summarize(scan(["docs"]));
    expect(before).toEqual({
      files: 2,
      markers: ["github-token", "github-token", "narrow-secret-token", "narrow-secret-token"],
    });
    for (const segs of [
      ["dev", "docs"],
      ["product", "parts"],
    ]) {
      const after = scan(segs);
      expect(after.checked).toBe(2);
      expect(summarize(after)).toEqual(before);
    }
  });
});
