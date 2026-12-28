import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { canonicalJson } from "../src/forward/domain/evidence-canonical.ts";
import { openHarnessDb } from "../src/state-db/index.ts";
import { rebuildHarnessDb } from "../src/state-db/projection-writer.ts";
import {
  analyzeRefactorCandidates,
  refactorCandidateKey,
} from "../src/state-db/refactor-candidates.ts";
import { gitChecked, gitTextTrimmed } from "./support/git.ts";
import { ensureTrackedProjectIdentity } from "./support/project-identity-fixture.ts";
import { redWithPreparationPair } from "./support/red-pair.ts";

type RejectedReceipt = {
  schema_version: string;
  candidate_key: string;
  kind: string;
  subject: string;
  decision: "rejected";
  linked_plan_id: null;
  decided_at: string;
  supersedes: string[];
  decision_digest: string;
};

type Fixture = {
  repoRoot: string;
  receiptPath: string;
  receiptRelativePath: string;
  receipt: RejectedReceipt;
  candidateKey: string;
  rebuildOk: boolean;
  projectedState: string | undefined;
  headBeforeRebuild: string;
  headAfterRebuild: string;
  indexedPathsBeforeRebuild: string[];
  indexedPathsAfterRebuild: string[];
  statusBeforeRebuild: string;
  statusAfterRebuild: string;
};

let fixture: Fixture | undefined;

function makeRejectedReceipt(
  candidate: Parameters<typeof refactorCandidateKey>[0],
): RejectedReceipt {
  const unsignedReceipt = {
    schema_version: "ut-tdd.refactor-candidate-decision/v1",
    candidate_key: refactorCandidateKey(candidate),
    kind: candidate.kind,
    subject: candidate.subject,
    decision: "rejected" as const,
    linked_plan_id: null,
    decided_at: "2026-12-16T00:00:00.000Z",
    supersedes: [] as string[],
  };
  const digest = createHash("sha256").update(canonicalJson(unsignedReceipt), "utf8").digest("hex");
  return { ...unsignedReceipt, decision_digest: `sha256:${digest}` };
}

function requiredFixture(): Fixture {
  if (!fixture) throw new Error("rejected-receipt fixture was not prepared");
  return fixture;
}

// 部分カバー (#2766): L7-ac012-refactor-candidate-decisions-test-design.md が求める
// CANDIDATE-U-REFACTOR-DECISION-004 のうち「rejected receipt を空 DB の rebuild で再投影する」
// 1 ケースのみを扱う。「検出集合に無い決定済み候補の receipt 投影保持」等は未カバー。
describe("#1128 AC-012 rejected receipt reprojection Red (CANDIDATE-U-REFACTOR-DECISION-004 の部分カバー)", () => {
  beforeAll(() => {
    const repoRoot = mkdtempSync(join(tmpdir(), "ut-tdd-refactor-receipt-rebuild-"));
    try {
      ensureTrackedProjectIdentity(repoRoot);
      mkdirSync(join(repoRoot, "src"), { recursive: true });
      const source = Array.from(
        { length: 950 },
        (_, index) => `function check${index}() {\n  return ${index};\n}`,
      ).join("\n");
      writeFileSync(join(repoRoot, "src", "fixture.ts"), source, "utf8");

      const candidate = analyzeRefactorCandidates([
        { path: "src/fixture.ts", content: source },
      ]).find((entry) => entry.kind === "split-module");
      if (!candidate) throw new Error("split-module candidate was not detected");

      const receipt = makeRejectedReceipt(candidate);
      const receiptName = receipt.decision_digest.slice("sha256:".length);
      const candidateSuffix = receipt.candidate_key.slice("refactor-candidate:".length);
      const receiptPath = join(
        repoRoot,
        "docs",
        "governance",
        "refactor-candidate-decisions",
        candidateSuffix,
        `${receiptName}.json`,
      );
      const receiptRelativePath = [
        "docs/governance/refactor-candidate-decisions",
        candidateSuffix,
        `${receiptName}.json`,
      ].join("/");
      mkdirSync(
        join(repoRoot, "docs", "governance", "refactor-candidate-decisions", candidateSuffix),
        { recursive: true },
      );
      writeFileSync(receiptPath, `${canonicalJson(receipt)}\n`, "utf8");
      gitChecked(repoRoot, ["add", "--", "src/fixture.ts", receiptRelativePath]);
      gitChecked(repoRoot, ["commit", "--quiet", "-m", "fixture: add rejected decision receipt"]);
      gitChecked(repoRoot, ["cat-file", "-e", `HEAD:${receiptRelativePath}`]);

      const indexedPaths = ["src/fixture.ts", receiptRelativePath];
      const headBeforeRebuild = gitTextTrimmed(repoRoot, ["rev-parse", "HEAD"]);
      const indexedPathsBeforeRebuild = indexedPaths.map((path) =>
        gitTextTrimmed(repoRoot, ["rev-parse", `:0:${path}`]),
      );
      const statusBeforeRebuild = gitTextTrimmed(repoRoot, [
        "status",
        "--porcelain=v1",
        "--untracked-files=all",
      ]);
      if (statusBeforeRebuild !== "") {
        throw new Error(`fixture repository was not clean before rebuild: ${statusBeforeRebuild}`);
      }

      const db = openHarnessDb(":memory:", { repoRoot });
      try {
        const result = rebuildHarnessDb({
          repoRoot,
          db,
          relationGraph: { nodes: [], edges: [], verificationProfiles: [], findings: [] },
          documentExports: {
            document_export_runs: [],
            document_export_datasets: [],
            document_export_artifacts: [],
            findings: [],
            actionsTaken: [],
            ok: true,
          },
          verificationEvidence: {
            verification_profiles: [],
            verification_recommendations: [],
            mcp_server_runs: [],
            external_tool_findings: [],
            findings: [],
            ok: true,
          },
        });
        const projected = db
          .prepare("SELECT state FROM refactor_candidates WHERE candidate_key = ?")
          .get(receipt.candidate_key) as { state?: string } | undefined;
        const headAfterRebuild = gitTextTrimmed(repoRoot, ["rev-parse", "HEAD"]);
        const indexedPathsAfterRebuild = indexedPaths.map((path) =>
          gitTextTrimmed(repoRoot, ["rev-parse", `:0:${path}`]),
        );
        const statusAfterRebuild = gitTextTrimmed(repoRoot, [
          "status",
          "--porcelain=v1",
          "--untracked-files=all",
        ]);
        fixture = {
          repoRoot,
          receiptPath,
          receiptRelativePath,
          receipt,
          candidateKey: receipt.candidate_key,
          rebuildOk: result.ok,
          projectedState: projected?.state,
          headBeforeRebuild,
          headAfterRebuild,
          indexedPathsBeforeRebuild,
          indexedPathsAfterRebuild,
          statusBeforeRebuild,
          statusAfterRebuild,
        };
      } finally {
        db.close();
      }
    } catch (error) {
      rmSync(repoRoot, { recursive: true, force: true });
      throw error;
    }
  });

  afterAll(() => {
    if (fixture) rmSync(fixture.repoRoot, { recursive: true, force: true });
  });

  it("prepares a valid receipt and completes the isolated rebuild", () => {
    const prepared = requiredFixture();
    const onDisk = JSON.parse(readFileSync(prepared.receiptPath, "utf8")) as RejectedReceipt;
    const { decision_digest: _digest, ...unsignedReceipt } = onDisk;
    const expectedDigest = createHash("sha256")
      .update(canonicalJson(unsignedReceipt), "utf8")
      .digest("hex");

    expect(prepared.candidateKey).toMatch(/^refactor-candidate:[0-9a-f]{16}$/);
    expect(
      gitTextTrimmed(prepared.repoRoot, [
        "ls-files",
        "--error-unmatch",
        prepared.receiptRelativePath,
      ]),
    ).toBe(prepared.receiptRelativePath);
    expect(onDisk).toEqual(prepared.receipt);
    expect(onDisk.decision).toBe("rejected");
    expect(onDisk.decision_digest).toBe(`sha256:${expectedDigest}`);
    expect(prepared.rebuildOk).toBe(true);
    // 現行実測値 open を固定する。Red の理由が「open のまま rejected にならない」ことを保証する。
    expect(prepared.projectedState).toBe("open");
    expect(prepared.statusBeforeRebuild).toBe("");
    expect(prepared.headAfterRebuild).toBe(prepared.headBeforeRebuild);
    expect(prepared.indexedPathsAfterRebuild).toEqual(prepared.indexedPathsBeforeRebuild);
    expect(prepared.statusAfterRebuild).toBe("?? .ut-tdd/logs/feedback-lifecycle.jsonl");
    gitChecked(prepared.repoRoot, ["diff", "--exit-code", "HEAD", "--"]);
    gitChecked(prepared.repoRoot, ["diff", "--cached", "--exit-code", "HEAD", "--"]);
  });

  redWithPreparationPair("reprojects a tracked rejected decision into an empty database", (t) => {
    const prepared = requiredFixture();
    t.expect(prepared.projectedState).toBe("rejected");
  });
});
