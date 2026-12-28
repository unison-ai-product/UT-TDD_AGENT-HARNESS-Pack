import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { resolveHoldTargets } from "../src/feedback/merge-hold-status.ts";

// Issue #2793 / L7-merge-readiness-required-check-test-design (CANDIDATE-U-MRDY-012〜013).

describe("merge-hold targets (CANDIDATE-U-MRDY-012)", () => {
  it("CANDIDATE-U-MRDY-012 open な PR を全ページ読み、Closes / Refs の PR だけを選ぶ (検索 API は使わない)", async () => {
    const pages = [
      [
        { number: 11, body: "Closes #7" },
        { number: 12, body: "Refs #8" },
      ],
      [{ number: 13, body: "説明\n\nRefs #7" }],
    ];
    const asked: number[] = [];
    const targets = await resolveHoldTargets({
      issue: 7,
      listOpenPullRequests: (page) => {
        asked.push(page);
        return pages[page - 1] ?? [];
      },
    });
    expect(targets).toEqual([11, 13]);
    expect(asked).toEqual([1, 2, 3]);
  });
});

describe("merge-hold.yml の静的検査 (CANDIDATE-U-MRDY-013)", () => {
  const text = readFileSync(join(".github", "workflows", "merge-hold.yml"), "utf8");
  const doc = parseYaml(text) as {
    on: Record<string, unknown>;
    permissions?: Record<string, string>;
    concurrency?: unknown;
    jobs: Record<
      string,
      {
        permissions?: Record<string, string>;
        concurrency?: { group?: string; "cancel-in-progress"?: boolean };
        steps?: Array<{ uses?: string; with?: Record<string, unknown> }>;
      }
    >;
  };

  it("CANDIDATE-U-MRDY-013 trigger は pull_request・issues・workflow_dispatch・schedule だけ (pull_request_target は使わない)、fork の PR は動かさない", async () => {
    expect(Object.keys(doc.on).sort()).toEqual(["issues", "pull_request", "workflow_dispatch"]);
    expect(text).not.toMatch(/^\s*schedule:/m);
    expect(text).toContain("github.event.pull_request.head.repo.full_name == github.repository");
  });

  it("CANDIDATE-U-MRDY-013 permissions は contents/pull-requests/issues の read と statuses の write だけ", async () => {
    const blocks = [doc.permissions, ...Object.values(doc.jobs).map((job) => job.permissions)];
    const allowed: Record<string, string> = {
      contents: "read",
      "pull-requests": "read",
      issues: "read",
      statuses: "write",
    };
    for (const block of blocks) {
      for (const [scope, level] of Object.entries(block ?? {})) expect(allowed[scope]).toBe(level);
    }
    expect(doc.jobs.publish?.permissions?.statuses).toBe("write");
  });

  it("CANDIDATE-U-MRDY-013 PR の head を checkout も参照もせず、secret を使わない", async () => {
    // 参照してよいのは fork 判定の `head.repo.full_name` だけ (checkout の ref や run には使わない)。
    const withoutGuard = text.replace("github.event.pull_request.head.repo.full_name", "");
    expect(withoutGuard).not.toMatch(/github\.event\.pull_request\.head/);
    expect(withoutGuard).not.toMatch(/github\.head_ref/);
    expect(text).not.toMatch(/secrets\./);
    for (const job of Object.values(doc.jobs)) {
      for (const step of job.steps ?? []) {
        if (step.uses?.startsWith("actions/checkout@")) {
          // ref の省略を許さない (pull_request の既定は merge ref)。既定ブランチと厳密に一致させる。
          expect(step.with?.ref).toBe(`${"$"}{{ github.event.repository.default_branch }}`);
          expect(JSON.stringify(step.with ?? {})).not.toMatch(/head|refs\/pull/);
        }
      }
    }
  });

  it("CANDIDATE-U-MRDY-013 action は full SHA で pin する", async () => {
    for (const job of Object.values(doc.jobs)) {
      for (const step of job.steps ?? []) {
        if (step.uses !== undefined) expect(step.uses).toMatch(/@[0-9a-f]{40}$/);
      }
    }
  });

  it("CANDIDATE-U-MRDY-013 workflow 単位の定数 group merge-hold で cancel しない。job 単位の concurrency・max-parallel・matrix は無く、単一 job が --all-open で全件を回す", async () => {
    expect(doc.concurrency).toEqual({ group: "merge-hold", "cancel-in-progress": false });
    for (const job of Object.values(doc.jobs)) expect(job.concurrency).toBeUndefined();
    expect(text).not.toContain("max-parallel");
    expect(text).not.toContain("matrix");
    expect(Object.keys(doc.jobs)).toEqual(["publish"]);
    expect(text).toContain("pr hold-status --all-open");
    expect(text).not.toMatch(/hold-(status|targets) --(pr|issue)/);
  });
});
