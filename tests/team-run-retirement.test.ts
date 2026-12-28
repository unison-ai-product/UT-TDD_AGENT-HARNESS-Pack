import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildAdapterPlan } from "../src/runtime/adapter.ts";
import { resolveDelegationRouting } from "../src/team/delegation-routing.ts";
import { assertTeamRunRetired, scanRetiredUsage } from "./support/team-run-retirement.ts";

const RETIREMENT_RECORDS = [
  "dev/docs/design/harness/L6-function-design/team-run-retirement.md",
  "dev/docs/test-design/harness/L7-unit/L7-team-run-retirement-test-design.md",
];

function withTree(files: Record<string, string>, run: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "ut-tdd-teamret-"));
  try {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("CANDIDATE-U-TEAMRET-003 retired exports and references", () => {
  it("has no reference or declaration left for the retired team run surface", () => {
    expect(assertTeamRunRetired(process.cwd())).toEqual({
      unknownSubcommand: true,
      danglingRefs: 0,
      leftoverExports: [],
    });
  }, 30_000);

  it("keeps rejecting an invalid model / reasoning_effort on the delegation path", () => {
    const plan = buildAdapterPlan(
      { provider: "codex", role: "se", task: "x", model: "typo;rm" },
      "codex-only",
    );
    expect(plan.available).toBe(false);
    expect(plan.args).toEqual([]);
    expect(
      resolveDelegationRouting({ provider: "codex", role: "se", task: "x", model: "typo;rm" }),
    ).toEqual({ ok: false, message: "provider_model_invalid" });
    expect(
      resolveDelegationRouting({ provider: "codex", role: "se", task: "x", effort: "extreme" }),
    ).toEqual({ ok: false, message: "provider_effort_invalid" });
  });
});

describe("CANDIDATE-U-TEAMRET-006 retired usage in docs, skills and templates", () => {
  it("counts a leftover command only outside the two retirement records", () => {
    withTree(
      {
        [RETIREMENT_RECORDS[0]]: "旧: ut-tdd team run --definition x.yaml\n",
        [RETIREMENT_RECORDS[1]]: "旧: ut-tdd team run --execute\n",
        "dev/docs/design/harness/L4-basic-design/other.md":
          "# 手順\n\n## 退役\n\nut-tdd team run\n",
        "product/parts/skills/agent-x.md": "run `ut-tdd team run --definition a.yaml`\n",
        "docs/templates/adapter/AGENTS.md": "- Team run: `ut-tdd team run --definition y`\n",
      },
      (root) => {
        expect(scanRetiredUsage(root, RETIREMENT_RECORDS).violations).toEqual([
          "dev/docs/design/harness/L4-basic-design/other.md",
          "docs/templates/adapter/AGENTS.md",
          "product/parts/skills/agent-x.md",
        ]);
      },
    );
  });

  it("does not widen the exclusion to a prefix, a sibling path or a heading", () => {
    withTree(
      {
        "dev/docs/design/harness/L6-function-design/team-run-retirement-notes.md":
          "ut-tdd team run\n",
        "dev/docs/design/harness/L6-function-design/sub/team-run-retirement.md":
          "ut-tdd team run\n",
      },
      (root) => {
        expect(scanRetiredUsage(root, RETIREMENT_RECORDS).violations).toHaveLength(2);
      },
    );
    withTree({ [RETIREMENT_RECORDS[0]]: "ut-tdd team run\n" }, (root) => {
      expect(scanRetiredUsage(root, RETIREMENT_RECORDS).violations).toEqual([]);
    });
  });

  it("finds no leftover use in the repository outside the two retirement records", () => {
    const { violations } = scanRetiredUsage(process.cwd(), RETIREMENT_RECORDS);
    expect(violations).toEqual([]);
    expect(violations.filter((path) => path.startsWith("product/parts/skills/"))).toEqual([]);
    expect(violations.filter((path) => path.startsWith("docs/templates/"))).toEqual([]);
    expect(violations.filter((path) => /^docs\/(design|test-design)\//.test(path))).toEqual([]);
  });
});
