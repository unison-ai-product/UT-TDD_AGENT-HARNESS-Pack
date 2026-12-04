import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  calibrateSentinel,
  coldGitFixture,
  fixture,
  type Mutation,
  trial,
} from "./support/hosted-pack-source-preflight-trial.ts";
import {
  type PreflightResult,
  readSourcePreflightWorkflow,
} from "./support/hosted-pack-source-preflight-workflow.ts";
import { git, gitResult, initFixture } from "./support/hosted-pack-source-trailer-preflight.ts";
import { removeTestTree } from "./support/temp-tree.ts";
import { headSnapshotRoot } from "./support/workspace-roots.ts";

type Ready = Extract<PreflightResult, { kind: "ready" }>;
const snapshot = headSnapshotRoot();
const push = readSourcePreflightWorkflow(snapshot, "push");
const dispatch = readSourcePreflightWorkflow(snapshot, "workflow_dispatch");
const missing = push.kind === "missing-template";
const supported = process.platform !== "win32";

function run(step: Ready, mutation: Mutation) {
  const root = mkdtempSync(join(tmpdir(), "hpr024-step-"));
  const scratch = mkdtempSync(join(tmpdir(), "hpr024-runner-"));
  try {
    const { c1, c2, sourceSha, suppliedSha } = fixture(root, scratch, step, mutation);
    const pack = join(root, step.packCheckoutPath);
    const source = join(root, step.sourceCheckoutPath);
    git(pack, ["remote", "add", "origin", pathToFileURL(pack).href]);
    git(source, ["remote", "add", "origin", pathToFileURL(source).href]);
    const sourceExpression = step.checkoutBindings.source.ref;
    return {
      ...trial(root, scratch, step, c1, c2, {
        remotes: {
          pack: pathToFileURL(pack).href,
          source: pathToFileURL(source).href,
          directories: [root, scratch],
        },
        bindings: sourceExpression ? { [sourceExpression]: sourceSha } : {},
      }),
      c1,
      sourceSha,
      suppliedSha,
    };
  } finally {
    removeTestTree(root);
    removeTestTree(scratch);
  }
}

function syntheticReady(): Ready {
  const c1Expression = `\${{ needs.fixture.outputs.c1 }}`;
  const sourceExpression = `\${{ needs.fixture.outputs.source_sha }}`;
  return {
    kind: "ready",
    event: "push",
    shell: "bash",
    jobId: "fixture",
    stepIndex: 3,
    packCheckoutPath: "pack",
    sourceCheckoutPath: "source",
    c1Expression,
    checkoutBindings: {
      pack: { path: "pack", fetchDepth: 1, stepIndex: 0 },
      source: { path: "source", ref: sourceExpression, fetchDepth: 1, stepIndex: 1 },
    },
    acquisitionSteps: [
      {
        jobId: "fixture",
        stepIndex: 2,
        body: 'git -C "$PACK" fetch --no-tags origin "$C1"',
        shell: "bash",
        env: { C1: c1Expression, PACK: `\${{ github.workspace }}/pack` },
      },
    ],
    env: {
      C1: c1Expression,
      SOURCE_SHA: sourceExpression,
      PACK: `\${{ github.workspace }}/pack`,
      SOURCE: `\${{ github.workspace }}/source`,
    },
    body: `
trailer=$(git -C "$PACK" diff-tree --no-patch --always --root '--format=format:%(trailers:key=Source-Commit,only,separator=%x00)' "$C1")
[[ "$trailer" == "Source-Commit: $SOURCE_SHA" ]]
[[ "$(git -C "$SOURCE" cat-file -t "$SOURCE_SHA")" == commit ]]
head=$(git -C "$SOURCE" rev-parse --verify HEAD)
[[ "$head" == "$SOURCE_SHA" ]]
printf 'c1=%s\\nsource=%s\\n' "$C1" "$SOURCE_SHA" >> "$GITHUB_OUTPUT"
`,
  };
}

function coldRun(
  step: Ready,
  failure:
    | "none"
    | "source-transport"
    | "source-missing"
    | "pack-transport"
    | "pack-missing" = "none",
) {
  const root = mkdtempSync(join(tmpdir(), "hpr024-cold-run-"));
  const scratch = mkdtempSync(join(tmpdir(), "hpr024-cold-runner-"));
  try {
    const cold = coldGitFixture(
      root,
      scratch,
      {
        pack: step.packCheckoutPath,
        source: step.sourceCheckoutPath,
      },
      {
        pack: step.checkoutBindings.pack.fetchDepth,
        source: step.checkoutBindings.source.fetchDepth,
      },
    );
    expect(git(cold.pack, ["rev-parse", "--is-shallow-repository"]).toString().trim()).toBe(
      String(step.checkoutBindings.pack.fetchDepth !== 0),
    );
    expect(git(cold.source, ["rev-parse", "--is-shallow-repository"]).toString().trim()).toBe(
      String(step.checkoutBindings.source.fetchDepth !== 0),
    );
    const packC1 = gitResult(cold.pack, ["cat-file", "-e", `${cold.c1}^{commit}`]).status;
    const sourceS = gitResult(cold.source, ["cat-file", "-e", `${cold.sourceSha}^{commit}`]).status;
    expect(packC1 === 0).toBe(step.checkoutBindings.pack.fetchDepth !== 1);
    expect(sourceS === 0).toBe(step.checkoutBindings.source.fetchDepth !== 1);
    if (step.checkoutBindings.pack.fetchDepth === 1)
      expect(git(cold.pack, ["rev-parse", "--verify", "HEAD"]).toString().trim()).toBe(cold.c2);
    if (step.checkoutBindings.source.fetchDepth === 1)
      expect(git(cold.source, ["rev-parse", "--verify", "HEAD"]).toString().trim()).toBe(
        cold.sourceTip,
      );
    let sourceOrigin = cold.sourceOrigin;
    let packOrigin = cold.packOrigin;
    if (failure === "source-transport")
      sourceOrigin = join(scratch, "source-transport-unavailable");
    if (failure === "source-missing") {
      sourceOrigin = join(scratch, "source-object-unavailable");
      initFixture(sourceOrigin);
    }
    if (failure === "pack-transport") packOrigin = join(scratch, "pack-transport-unavailable");
    if (failure === "pack-missing") {
      packOrigin = join(scratch, "pack-object-unavailable");
      initFixture(packOrigin);
    }
    if (failure === "source-transport" || failure === "source-missing")
      git(cold.source, ["remote", "set-url", "origin", pathToFileURL(sourceOrigin).href]);
    if (failure === "pack-transport" || failure === "pack-missing")
      git(cold.pack, ["remote", "set-url", "origin", pathToFileURL(packOrigin).href]);
    const sourceExpression = step.checkoutBindings.source.ref;
    if (!sourceExpression) throw new Error("source checkout ref is not bound");
    const checkoutDepth = step.checkoutBindings.source.fetchDepth;
    let checkoutTrace = "";
    if (sourceS !== 0) {
      const fetchArgs = [
        "-c",
        "protocol.file.allow=always",
        "fetch",
        ...(checkoutDepth === 0 ? [] : [`--depth=${checkoutDepth}`]),
        "origin",
        cold.sourceSha,
      ];
      const fetched = gitResult(cold.source, fetchArgs);
      checkoutTrace = `git ${fetchArgs.join(" ")} => ${fetched.status}\n${fetched.stderr.toString()}`;
      if (fetched.status !== 0) {
        return {
          status: fetched.status,
          stdout: fetched.stdout.toString(),
          stderr: fetched.stderr.toString(),
          trace: "",
          checkoutTrace,
          output: "",
          evidence: "",
          c1: cold.c1,
          sourceSha: cold.sourceSha,
          checkoutFailed: true,
          packC1Present: packC1 === 0,
          sourcePresent: false,
          sourceHead: git(cold.source, ["rev-parse", "--verify", "HEAD"]).toString().trim(),
        };
      }
    }
    git(cold.source, ["checkout", "--quiet", "--detach", cold.sourceSha]);
    checkoutTrace += `git checkout --detach ${cold.sourceSha}\n`;
    expect(git(cold.source, ["rev-parse", "--verify", "HEAD"]).toString().trim()).toBe(
      cold.sourceSha,
    );
    const executed = trial(root, scratch, step, cold.c1, cold.c2, {
      remotes: {
        pack: pathToFileURL(packOrigin).href,
        source: pathToFileURL(sourceOrigin).href,
        directories: [scratch],
      },
      bindings: { [sourceExpression]: cold.sourceSha },
    });
    return {
      ...executed,
      checkoutTrace,
      c1: cold.c1,
      sourceSha: cold.sourceSha,
      checkoutFailed: false,
      packC1Present: gitResult(cold.pack, ["cat-file", "-e", `${cold.c1}^{commit}`]).status === 0,
      sourcePresent:
        gitResult(cold.source, ["cat-file", "-e", `${cold.sourceSha}^{commit}`]).status === 0,
      sourceHead: git(cold.source, ["rev-parse", "--verify", "HEAD"]).toString().trim(),
    };
  } finally {
    removeTestTree(root);
    removeTestTree(scratch);
  }
}

describe("bounded Git step trial calibration (POSIX Bash)", () => {
  it("calibrates local shallow transport independently of workflow acceptance", () => {
    const root = mkdtempSync(join(tmpdir(), "hpr024-cold-"));
    const scratch = mkdtempSync(join(tmpdir(), "hpr024-origin-"));
    try {
      const cold = coldGitFixture(root, scratch);
      expect(git(cold.pack, ["rev-parse", "--is-shallow-repository"]).toString().trim()).toBe(
        "true",
      );
      expect(git(cold.source, ["rev-parse", "--is-shallow-repository"]).toString().trim()).toBe(
        "true",
      );
      expect(gitResult(cold.pack, ["cat-file", "-e", `${cold.c1}^{commit}`]).status).not.toBe(0);
      expect(
        gitResult(cold.source, ["cat-file", "-e", `${cold.sourceSha}^{commit}`]).status,
      ).not.toBe(0);
      const absent = gitResult(cold.source, [
        "-c",
        "protocol.file.allow=always",
        "fetch",
        "origin",
        "0".repeat(40),
      ]);
      expect(absent.status).not.toBe(0);
      expect(absent.stderr.toString()).toContain("0".repeat(40));
      const unavailable = pathToFileURL(join(scratch, "unavailable")).href;
      for (const [repo, object] of [
        [cold.pack, cold.c1],
        [cold.source, cold.sourceSha],
      ]) {
        const failure = gitResult(repo, [
          "-c",
          "protocol.file.allow=always",
          "fetch",
          unavailable,
          object,
        ]);
        expect(failure.status).not.toBe(0);
        expect(failure.stderr.toString()).toContain("unavailable");
      }
      expect(
        gitResult(cold.pack, ["-c", "protocol.file.allow=always", "fetch", "origin", cold.c1])
          .status,
      ).toBe(0);
      expect(
        gitResult(cold.source, [
          "-c",
          "protocol.file.allow=always",
          "fetch",
          "origin",
          cold.sourceSha,
        ]).status,
      ).toBe(0);
      expect(git(cold.pack, ["cat-file", "-t", cold.c1]).toString().trim()).toBe("commit");
      expect(git(cold.source, ["cat-file", "-t", cold.sourceSha]).toString().trim()).toBe("commit");

      const full = coldGitFixture(
        join(root, "full"),
        join(scratch, "full-origin"),
        { pack: "pack", source: "source" },
        { pack: 0, source: 0 },
      );
      expect(git(full.pack, ["rev-parse", "--is-shallow-repository"]).toString().trim()).toBe(
        "false",
      );
      expect(git(full.source, ["rev-parse", "--is-shallow-repository"]).toString().trim()).toBe(
        "false",
      );
      expect(gitResult(full.pack, ["cat-file", "-e", `${full.c1}^{commit}`]).status).toBe(0);
      expect(gitResult(full.source, ["cat-file", "-e", `${full.sourceSha}^{commit}`]).status).toBe(
        0,
      );
    } finally {
      removeTestTree(root);
      removeTestTree(scratch);
    }
  });
  it.skipIf(!supported)(
    "calibrates cold acquisition and comparison through the trial entry",
    () => {
      const step = syntheticReady();
      const positive = coldRun(step);
      expect(positive.status, positive.stderr).toBe(0);
      expect(positive.packC1Present).toBe(true);
      expect(positive.sourcePresent).toBe(true);
      expect(positive.sourceHead).toBe(positive.sourceSha);
      expect(
        positive.trace
          .split("\n")
          .some((line) => line.includes(`fetch --no-tags origin ${positive.c1}`)),
      ).toBe(true);
      expect(positive.trace).toContain("diff-tree");
      expect(positive.evidence).toContain(positive.c1);
      expect(positive.evidence).toContain(positive.sourceSha);

      const missingFetch = coldRun({ ...step, acquisitionSteps: [] });
      expect(missingFetch.status).not.toBe(0);
      expect(missingFetch.packC1Present).toBe(false);

      for (const failure of ["pack-transport", "pack-missing"] as const) {
        const rejected = coldRun(step, failure);
        expect(rejected.status).not.toBe(0);
        expect(rejected.trace).toContain(`origin ${rejected.c1}`);
        expect(rejected.trace).not.toContain("diff-tree");
        expect(rejected.packC1Present).toBe(false);
        if (failure === "pack-transport")
          expect(rejected.stderr).toContain("pack-transport-unavailable");
        else expect(rejected.stderr).toContain(rejected.c1);
      }
    },
  );
  it.skipIf(!supported)(
    "executes a real Git read and propagates positive and negative exits",
    () => {
      const step: Ready = {
        kind: "ready",
        event: "push",
        shell: "bash",
        jobId: "fixture",
        stepIndex: 0,
        packCheckoutPath: "pack",
        sourceCheckoutPath: "source",
        c1Expression: `\${{ needs.fixture.outputs.c1 }}`,
        checkoutBindings: {
          pack: { path: "pack", fetchDepth: 1, stepIndex: 0 },
          source: {
            path: "source",
            ref: `\${{ needs.fixture.outputs.source_sha }}`,
            fetchDepth: 1,
            stepIndex: 1,
          },
        },
        acquisitionSteps: [],
        env: {
          C1: `\${{ needs.fixture.outputs.c1 }}`,
          PACK: `\${{ github.workspace }}/pack`,
        },
        body: `value=$(git -C "$PACK" diff-tree --no-patch --always --root '--format=format:%(trailers:key=Source-Commit,only,separator=%x00)' "$C1")\n[[ "$value" == 'Source-Commit: '* ]] || { printf 'missing trailer\\n' >&2; exit 1; }\nprintf 'receipt=ok\\n' >> "$GITHUB_OUTPUT"`,
      };
      const positive = run(step, "valid");
      expect(positive.status).toBe(0);
      expect(positive.trace).toContain("diff-tree");
      expect(positive.output).toBe("receipt=ok\n");
      const negative = run(step, "missing");
      expect(negative.status).not.toBe(0);
      expect(negative.trace).toContain("diff-tree");
      expect(negative.stderr).toContain("missing trailer");
      expect(negative.output).toBe("");
      expect(() => run({ ...step, body: "node forbidden.js" }, "valid")).toThrow(
        /forbidden process invoked/,
      );
      expect(() => run({ ...step, body: "node forbidden.js || true" }, "valid")).toThrow(
        /forbidden process invoked/,
      );
      expect(() => run({ ...step, body: 'git -C "$PACK" status || true' }, "valid")).toThrow(
        /Git wrapper rejected/,
      );
      expect(() => run({ ...step, body: "source ./forbidden.sh" }, "valid")).toThrow(
        /unsupported shell construct/,
      );
      const root = mkdtempSync(join(tmpdir(), "hpr024-sentinel-"));
      const scratch = mkdtempSync(join(tmpdir(), "hpr024-sentinel-runner-"));
      try {
        const { sentinel } = fixture(root, scratch, step, "valid");
        calibrateSentinel(sentinel, scratch);
      } finally {
        removeTestTree(root);
        removeTestTree(scratch);
      }
    },
  );
});

describe("CANDIDATE-U-HPR-024 actual workflow step", () => {
  it("has valid topology whenever the workflow and step exist", () => {
    expect(push.kind, push.kind === "ready" ? "" : push.detail).not.toBe("invalid-workflow");
    expect(dispatch.kind, dispatch.kind === "ready" ? "" : dispatch.detail).not.toBe(
      "invalid-workflow",
    );
    expect(push.kind, "preflight step missing from existing template").not.toBe("missing-step");
    expect(dispatch.kind, "preflight step missing from existing template").not.toBe("missing-step");
    expect(dispatch.kind).toBe(push.kind);
    if (push.kind === "ready" && dispatch.kind === "ready") expect(dispatch.body).toBe(push.body);
  });

  for (const [event, result] of [
    ["push", push],
    ["workflow_dispatch", dispatch],
  ] as const) {
    describe.skipIf(missing || !supported)(event, () => {
      it("uses declared fetch depth or fetches missing C1 and source SHA", () => {
        if (result.kind !== "ready") throw new Error(`unexpected topology: ${result.kind}`);
        const actual = coldRun(result);
        expect(actual.status, actual.stderr).toBe(0);
        expect(actual.packC1Present).toBe(true);
        expect(actual.sourcePresent).toBe(true);
        expect(actual.sourceHead).toBe(actual.sourceSha);
        if (result.checkoutBindings.pack.fetchDepth === 1)
          expect(actual.trace).toContain(actual.c1);
        if (result.checkoutBindings.source.fetchDepth === 1)
          expect(actual.trace).toContain(actual.sourceSha);
        expect(actual.evidence).toContain(actual.c1);
        expect(actual.evidence).toContain(actual.sourceSha);
        if (result.checkoutBindings.source.fetchDepth === 1)
          expect(actual.checkoutTrace).toContain(`fetch --depth=1 origin ${actual.sourceSha}`);
        expect(actual.checkoutTrace).toContain(`git checkout --detach ${actual.sourceSha}`);
      });

      it
        .skipIf(result.kind !== "ready" || result.checkoutBindings.source.fetchDepth !== 1)
        .each(["source-transport", "source-missing"] as const)(
        "fails closed for source fetch %s",
        (failure) => {
          if (result.kind !== "ready") throw new Error(`unexpected topology: ${result.kind}`);
          const actual = coldRun(result, failure);
          expect(actual.status, actual.stdout).not.toBe(0);
          expect(actual.checkoutFailed).toBe(true);
          expect(actual.trace).toBe("");
          expect(actual.checkoutTrace).toContain(actual.sourceSha);
          expect(actual.c1).toMatch(/^[0-9a-f]{40}$/);
          if (failure === "source-transport")
            expect(actual.stderr).toContain("source-transport-unavailable");
          else expect(actual.stderr).toContain(actual.sourceSha);
        },
      );

      it
        .skipIf(result.kind !== "ready" || result.checkoutBindings.pack.fetchDepth !== 1)
        .each(["pack-transport", "pack-missing"] as const)(
        "fails closed for Pack C1 fetch %s",
        (failure) => {
          if (result.kind !== "ready") throw new Error(`unexpected topology: ${result.kind}`);
          const actual = coldRun(result, failure);
          expect(actual.status, actual.stdout).not.toBe(0);
          expect(actual.trace).toContain("fetch");
          expect(actual.trace).toContain(actual.c1);
          if (failure === "pack-transport")
            expect(actual.stderr).toContain("pack-transport-unavailable");
          else expect(actual.stderr).toContain(actual.c1);
        },
      );

      it.each([
        "valid",
        "missing",
        "duplicate",
        "duplicate-empty",
        "empty",
        "nonhex",
        "uppercase",
        "short",
        "missing-object",
        "wrong-object",
        "other-head",
      ] satisfies Mutation[])("handles %s", (mutation) => {
        if (result.kind !== "ready") throw new Error(`unexpected topology: ${result.kind}`);
        const actual = run(result, mutation);
        expect(actual.trace).toContain("diff-tree");
        expect(actual.trace).toContain(actual.c1);
        if (mutation === "valid") {
          expect(actual.status, actual.stderr).toBe(0);
          expect(actual.trace).toContain("cat-file");
          expect(actual.trace).toContain("rev-parse");
          expect(actual.trace).toContain(actual.sourceSha);
          expect(actual.evidence).toContain(actual.c1);
          expect(actual.evidence).toContain(actual.sourceSha);
        } else {
          expect(actual.status, `accepted ${mutation}: ${actual.stdout}`).not.toBe(0);
          expect(
            (actual.stdout + actual.stderr).trim(),
            "denial must include a diagnostic",
          ).not.toBe("");
          expect(actual.evidence).toContain(actual.c1);
          expect(actual.evidence).toMatch(/reason|error|fail|invalid|reject|missing|mismatch/i);
          if (["missing-object", "wrong-object", "other-head"].includes(mutation)) {
            expect(actual.evidence).toContain(actual.suppliedSha);
          }
        }
      });
    });
  }
});
