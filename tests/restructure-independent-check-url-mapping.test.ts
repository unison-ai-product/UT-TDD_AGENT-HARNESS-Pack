import { describe } from "vitest";
import { FAIL_CLOSED_URLS, scanOldPaths } from "../src/restructure/independent-raw-scan.ts";
import { greenOracle } from "./support/red-pair.ts";
import {
  addSidecar,
  assertAdmitted,
  assertRejected,
  check6,
  checkReason,
  makeHead,
  makeReport,
  noOpSources,
  withScenario,
} from "./support/restructure-independent-check-red-helpers.ts";

const THIS_REPO = "https://github.com/unison-ai-product/UT-TDD_AGENT-HARNESS";
// 入力 bytes は従来と同一。path 断片は実行時に組み立て、検査 6 が出現元 (この test の source) を
// 解決不能な絶対 path / 不完全 URL の literal と誤読しないようにする (#2237)。
const OLD = ["tests", "a.ts"].join("/");
const DOCS = ["do", "cs"].join("");

describe("Issue #2238 independent Check 6 fail-closed review findings (PR #2546 r1)", () => {
  greenOracle(
    "CANDIDATE-U-RCODEMOD-2546a: only a full SHA pins same-repo URL references",
    (t) => {
      const pinnedOrForeign = [
        `${THIS_REPO}/blob/${"a".repeat(40)}/${OLD}`,
        `${THIS_REPO}/tree/${"A".repeat(40)}/${OLD}`,
        `https://raw.githubusercontent.com/unison-ai-product/UT-TDD_AGENT-HARNESS/${"b".repeat(40)}/${OLD}`,
        "https://github.com/other-owner/other-repo/blob/main/tests/a.ts",
        "https://github.com/other-owner/other-repo/unknown/branch/tests/a.ts",
        `${THIS_REPO}/blob/main/README.md?target=tests/a.ts`,
        `${THIS_REPO}/blob/main/README.md#tests/a.ts`,
      ];
      const mutable = [
        `${THIS_REPO}/blob/main/${OLD}`,
        `${THIS_REPO}/blob/feature-x/${OLD}`,
        `${THIS_REPO}/tree/main/${OLD}`,
        `${THIS_REPO}/blob/main/${DOCS}/${OLD}`,
        `${THIS_REPO}/raw/v1.2/${OLD}`,
        `${THIS_REPO}/blame/abcdef0/${OLD}`,
        `${THIS_REPO}/commits/release-branch/${OLD}`,
        `https://raw.githubusercontent.com/unison-ai-product/UT-TDD_AGENT-HARNESS/main/${OLD}`,
        `https://raw.githubusercontent.com/unison-ai-product/UT-TDD_AGENT-HARNESS/abcdef0/${OLD}`,
      ];
      const unresolved = [
        `${THIS_REPO}/edit/main/${OLD}`,
        `${THIS_REPO}/blob/${OLD}`,
        `${THIS_REPO.replace("github.com", "github.com:443")}/blob/main/${OLD}`,
        `${THIS_REPO.replace("https://", "https://user@")}/blob/main/${OLD}`,
        `https://raw.githubusercontent.com/unison-ai-product/UT-TDD_AGENT-HARNESS/${OLD}`,
        `${THIS_REPO}/blob-extra/main/${OLD}`,
      ];
      const move = { from: OLD, to: "tests/b.ts", kind: "file" as const };

      for (const text of pinnedOrForeign) {
        t.expect(scanOldPaths(Buffer.from(text), [move], FAIL_CLOSED_URLS)).toEqual([]);
      }
      for (const text of mutable) {
        const hits = scanOldPaths(Buffer.from(text), [move], FAIL_CLOSED_URLS);
        t.expect(hits).toHaveLength(1);
        t.expect(hits[0]?.urlUnresolved).toBeUndefined();
      }
      for (const text of unresolved) {
        const hits = scanOldPaths(Buffer.from(text), [move], FAIL_CLOSED_URLS);
        t.expect(hits).toHaveLength(1);
        t.expect(hits[0]?.urlUnresolved).toBe(true);
      }

      withScenario(
        (fixture) => {
          addSidecar(fixture);
          const head = makeHead(fixture);
          const report = makeReport(fixture, head);
          const result = check6(t, fixture, head, report);
          t.expect(result.checks?.["8"]?.status).toBe("pass");
          t.expect(result.checks?.["6"]?.status).toBe("fail");
          checkReason(t, result, "6", "unpermitted_old_path_occurrence");
          checkReason(t, result, "6", "url_occurrence_unresolved");
        },
        {
          "docs/links.md": {
            content: [...pinnedOrForeign, ...mutable, ...unresolved].join("\n"),
          },
        },
      );
    },
    120_000,
  );

  greenOracle(
    "CANDIDATE-U-RCODEMOD-2546b: a no-op remapped to another occurrence's HEAD offset is rejected",
    (t) => {
      withScenario(
        (fixture) => {
          addSidecar(fixture);
          const head = makeHead(fixture, {
            ...fixture.expectedFiles,
            "docs/paths.md": { content: "dev/tests tests\n" },
          });
          const forged = noOpSources(fixture, "docs/paths.md", "tests")
            .slice(0, 1)
            .map((source) => ({ ...source, headOffset: 10 }));
          const attack = makeReport(fixture, head, forged, { rewrittenFileCount: 1 });
          assertRejected(t, check6(t, fixture, head, attack), "no_op_head_mapping_not_one_to_one");

          const genuine = noOpSources(fixture, "docs/paths.md", "tests")
            .slice(1)
            .map((source) => ({ ...source, headOffset: 10 }));
          const control = makeReport(fixture, head, genuine, { rewrittenFileCount: 1 });
          assertAdmitted(t, check6(t, fixture, head, control));
        },
        { "docs/paths.md": { content: "tests tests\n" } },
      );
    },
    120_000,
  );
});
