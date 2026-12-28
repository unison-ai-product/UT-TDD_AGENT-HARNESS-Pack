/**
 * issue #2319 (UTV4-AC-111 (d)) Red: `ut-tdd.product.json` の存在・形・home の検査。
 * 契約: dev/docs/design/harness/L6-function-design/forward-compat-reservation.md §7
 * test-design: dev/docs/test-design/harness/L7-unit/L7-forward-compat-reservation-test-design.md の
 * CANDIDATE-U-FCR-015 / 016 (d)。
 *
 * 実装 (Green) の PR で `it.fails` を `it` に戻す。実装が無い間は、各 oracle の最初の assertion
 * (関数が存在すること) で赤になる。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { headSnapshotRoot } from "./support/workspace-roots.ts";

type ProductManifestFinding = { rule: string; subject: string };
type ProductManifestInput = {
  files: { paths: readonly string[]; manifestText: string | null };
  projectIdentity: string;
};
type Lint = {
  checkProductManifest?: (input: ProductManifestInput) => ProductManifestFinding[];
};

const MANIFEST_PATH = "ut-tdd.product.json";
const REPO_ROOT = headSnapshotRoot();
const IDENTITY = "unison-ai-product/UT-TDD_AGENT-HARNESS";

// 合成の最小の正しい形 (L6 §7)。実在の個人名・メールアドレスは含めない。
const OK_TEXT = JSON.stringify(
  {
    schema_version: "ut-tdd.product/v1",
    home: IDENTITY,
    product_name: "UT-TDD Agent Harness",
    members: [IDENTITY],
    contracts: {},
    pins: {},
  },
  null,
  2,
);

async function check(input: ProductManifestInput): Promise<ProductManifestFinding[]> {
  const lint = (await import("../src/lint/forward-compat-product-manifest.ts")) as Lint;
  expect(lint.checkProductManifest).toBeTypeOf("function");
  return (lint.checkProductManifest as (i: ProductManifestInput) => ProductManifestFinding[])(
    input,
  );
}

function rulesOf(findings: ProductManifestFinding[]): string[] {
  return findings.map((f) => f.rule);
}

describe("CANDIDATE-U-FCR-015 product manifest の検査 (AC-111 (d))", () => {
  it("CANDIDATE-U-FCR-015 (a): tracked に ut-tdd.product.json が無ければ product-manifest-missing", async () => {
    const findings = await check({
      files: { paths: ["src/a.ts"], manifestText: null },
      projectIdentity: IDENTITY,
    });
    expect(rulesOf(findings)).toEqual(["product-manifest-missing"]);
  });

  it("CANDIDATE-U-FCR-015 (b): JSON が壊れていれば product-manifest-invalid (例外を投げない)", async () => {
    const findings = await check({
      files: { paths: [MANIFEST_PATH], manifestText: "{" },
      projectIdentity: IDENTITY,
    });
    expect(rulesOf(findings)).toEqual(["product-manifest-invalid"]);
  });

  it("CANDIDATE-U-FCR-015 (c): schema_version が ut-tdd.product/v1 でなければ product-manifest-invalid", async () => {
    const wrong = JSON.stringify({ ...JSON.parse(OK_TEXT), schema_version: "ut-tdd.product/v0" });
    const findings = await check({
      files: { paths: [MANIFEST_PATH], manifestText: wrong },
      projectIdentity: IDENTITY,
    });
    expect(rulesOf(findings)).toEqual(["product-manifest-invalid"]);
  });

  it("CANDIDATE-U-FCR-015 (d): home が自分の repository_identity と違えば product-manifest-home-mismatch", async () => {
    const other = JSON.stringify({ ...JSON.parse(OK_TEXT), home: "other-owner/other-repo" });
    const findings = await check({
      files: { paths: [MANIFEST_PATH], manifestText: other },
      projectIdentity: IDENTITY,
    });
    expect(rulesOf(findings)).toEqual(["product-manifest-home-mismatch"]);
  });

  it("CANDIDATE-U-FCR-015 (e): 最小の正しい形は finding なし", async () => {
    const findings = await check({
      files: { paths: [MANIFEST_PATH], manifestText: OK_TEXT },
      projectIdentity: IDENTITY,
    });
    expect(findings).toEqual([]);
  });
});

describe("CANDIDATE-U-FCR-016 (d) 実 repo の存在検査", () => {
  it("CANDIDATE-U-FCR-016 (d): 実 repo に ut-tdd.product.json が tracked で、検査が finding なし", async () => {
    // HEAD snapshot は git HEAD の tracked ファイルだけを含むので、存在 = tracked とみなす。
    const paths = existsSync(join(REPO_ROOT, MANIFEST_PATH)) ? [MANIFEST_PATH] : [];
    const manifestText = existsSync(join(REPO_ROOT, MANIFEST_PATH))
      ? readFileSync(join(REPO_ROOT, MANIFEST_PATH), "utf8")
      : null;
    const identity = (
      JSON.parse(readFileSync(join(REPO_ROOT, "ut-tdd.project.json"), "utf8")) as {
        repository_identity: string;
      }
    ).repository_identity;
    const findings = await check({
      files: { paths, manifestText },
      projectIdentity: identity,
    });
    expect(findings).toEqual([]);
  });
});
