/** U-HPR-025: canonical workflow build admission after U-HPR-024. */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createHostedBuildInputFixture,
  createHostedBuildPorts,
  disposeHostedBuildInputFixture,
  HOSTED_BUILD_INPUT_PATHS,
  makeHostedBuildInput,
} from "./support/hosted-pack-build-input-admission.ts";
import { readHostedBuildWorkflow } from "./support/hosted-pack-build-workflow.ts";
import { workspaceRead } from "./support/workspace-roots.ts";

const root = workspaceRead({
  id: "hosted-pack-build-input-admission-template",
  mode: "head_snapshot",
  reason: "resolve the canonical workflow and build entry from the immutable exact HEAD",
});
const workflow = readHostedBuildWorkflow(root);
type BuildResult = { ok: boolean; reason?: string; reasons?: string[] };
type Build = (
  input: ReturnType<typeof makeHostedBuildInput>,
  ports: unknown,
) => Promise<BuildResult>;
let build: Build;

it("reports only the two expected missing implementation states as Red", () => {
  expect(["ready", "missing-template", "missing-entry"]).toContain(workflow.kind);
});
it.fails(`U-HPR-025 implementation unavailable: ${workflow.kind}`, () => {
  expect(workflow.kind).toBe("ready");
});

describe.skipIf(workflow.kind !== "ready")("U-HPR-025 actual build entry", () => {
  beforeAll(async () => {
    if (workflow.kind !== "ready") throw new Error(`unexpected workflow setup: ${workflow.kind}`);
    const imported = await import(pathToFileURL(workflow.entryPath).href);
    expect(imported.runHostedPackBuild).toBeTypeOf("function");
    build = imported.runHostedPackBuild as Build;
  });

  for (const event of ["push", "workflow_dispatch"] as const) {
    describe(event, () => {
      let fixture: ReturnType<typeof createHostedBuildInputFixture>;
      beforeAll(() => {
        fixture = createHostedBuildInputFixture("match");
      });
      afterAll(() => disposeHostedBuildInputFixture(fixture));

      it("persists independently verified evidence before one package call", async () => {
        const input = makeHostedBuildInput(fixture, event);
        const observed = createHostedBuildPorts(fixture, input);
        const result = await build(input, observed.ports);
        expect(result.ok).toBe(true);
        const operations = observed.trace.map((row) => row.operation);
        const saved = operations.indexOf("write");
        const readback = operations.indexOf("read", saved + 1);
        expect(saved).toBeGreaterThanOrEqual(0);
        expect(readback).toBeGreaterThan(saved);
        expect(operations.indexOf("package")).toBeGreaterThan(readback);
        expect(
          observed.trace.filter((row) => row.operation === "git").map((row) => row.args),
        ).toEqual(
          expect.arrayContaining([
            [fixture.sourceRepository, fixture.sourceSha],
            [fixture.packRepository, fixture.packC1Sha],
          ]),
        );
        expect(observed.snapshots).toHaveLength(1);
        expect(observed.snapshots[0]?.valid).toBe(true);
        expect(observed.observeAfter().valid).toBe(true);
        expect(observed.trace.find((row) => row.operation === "package")?.args).toEqual([
          {
            cwd: input.packRoot,
            command: process.execPath,
            args: [
              join(input.sourceRoot, "src/cli.ts"),
              "distribution",
              "package",
              "--tag",
              input.tag,
              "--out",
              input.outDir,
              "--json",
            ],
          },
        ]);
      });
    });

    describe.each([
      ["oid mismatch", "mismatch", "none"],
      ["write failure", "match", "write_error"],
      ["missing write", "match", "write_missing"],
      ["read failure", "match", "read_error"],
      ["missing read", "match", "read_missing"],
    ] as const)(`${event}: %s`, (_label, variant, fault) => {
      let fixture: ReturnType<typeof createHostedBuildInputFixture>;
      beforeAll(() => {
        fixture = createHostedBuildInputFixture(variant);
      });
      afterAll(() => disposeHostedBuildInputFixture(fixture));
      it("rejects with a reason before package", async () => {
        const input = makeHostedBuildInput(fixture, event);
        if (variant === "mismatch")
          expect(fixture.sourceCheckoutBytes).toEqual(fixture.packCheckoutBytes);
        const observed = createHostedBuildPorts(fixture, input, { fault });
        const result = await build(input, observed.ports);
        expect(result.ok).toBe(false);
        expect(result.reason || result.reasons?.length).toBeTruthy();
        expect(
          observed.trace.filter((row) => row.operation === "git").map((row) => row.args),
        ).toEqual(
          expect.arrayContaining([
            [fixture.sourceRepository, fixture.sourceSha],
            [fixture.packRepository, fixture.packC1Sha],
          ]),
        );
        if (variant === "mismatch") expect(JSON.stringify(result)).toContain("oid_mismatch");
        else
          expect(observed.trace).toContainEqual(
            expect.objectContaining({ operation: "fault", args: [fault] }),
          );
        expect(observed.trace.filter((row) => row.operation === "package")).toHaveLength(0);
      });
    });

    describe(`${event}: readback mutations`, () => {
      let fixture: ReturnType<typeof createHostedBuildInputFixture>;
      let caseNumber = 0;
      beforeAll(() => {
        fixture = createHostedBuildInputFixture("match");
      });
      afterAll(() => disposeHostedBuildInputFixture(fixture));
      it.each([
        "stale",
        "attempt",
        "packC2",
        "schema",
        "count",
        "oid",
        "decision",
        "partial",
        "corrupt",
        "duplicate",
        "eventName",
        "tag",
        "sourceSha",
        "packC1Sha",
        "ok",
        ...HOSTED_BUILD_INPUT_PATHS.map((path) => `sourceOid:${path}`),
      ])("rejects %s before package", async (mutation) => {
        const input = makeHostedBuildInput(fixture, event);
        input.evidenceDir = join(input.evidenceDir, `case-${caseNumber++}`);
        mkdirSync(input.evidenceDir, { recursive: true });
        const observed = createHostedBuildPorts(fixture, input, {
          mutateRead: (bytes) => {
            if (mutation === "corrupt") return Buffer.from("{");
            const value = JSON.parse(bytes.toString("utf8"));
            if (mutation === "stale") value.runId = "another-run";
            if (mutation === "attempt") value.runAttempt += 1;
            if (mutation === "packC2") value.packC2Sha = "f".repeat(40);
            if (mutation === "schema") value.schema_version = "wrong";
            if (mutation === "count") value.count += 1;
            if (mutation === "oid") value.paths[0].packC1Oid = "f".repeat(40);
            if (mutation === "decision") value.paths[0].matches = false;
            if (mutation === "partial") value.paths.pop();
            if (mutation === "duplicate") value.paths[1] = value.paths[0];
            if (mutation === "eventName")
              value.eventName = event === "push" ? "workflow_dispatch" : "push";
            if (mutation === "tag") value.tag = `${input.tag}-changed`;
            if (mutation === "sourceSha" || mutation === "packC1Sha") {
              expect(value[mutation]).toBe(input[mutation]);
              value[mutation] =
                value[mutation] === "f".repeat(40) ? "e".repeat(40) : "f".repeat(40);
            }
            if (mutation === "ok") value.ok = false;
            if (mutation.startsWith("sourceOid:")) {
              const path = mutation.slice("sourceOid:".length);
              const row = value.paths.find((entry: { path: string }) => entry.path === path);
              const expected = fixture.expected.find((entry) => entry.path === path);
              expect(row?.sourceOid).toBe(expected?.sourceOid);
              expect(row?.sourceOid).toBeTruthy();
              row.sourceOid = row.sourceOid === "f".repeat(40) ? "e".repeat(40) : "f".repeat(40);
            }
            return Buffer.from(JSON.stringify(value));
          },
        });
        const result = await build(input, observed.ports);
        expect(observed.trace).toContainEqual(
          expect.objectContaining({ operation: "fault", args: ["mutate_read"] }),
        );
        expect(observed.observeAfter().valid).toBe(true);
        expect(result.ok).toBe(false);
        expect(result.reason || result.reasons?.length).toBeTruthy();
        expect(observed.trace.filter((row) => row.operation === "package")).toHaveLength(0);
      });
    });

    describe(`${event}: semantic readback order`, () => {
      let fixture: ReturnType<typeof createHostedBuildInputFixture>;
      beforeAll(() => {
        fixture = createHostedBuildInputFixture("match");
      });
      afterAll(() => disposeHostedBuildInputFixture(fixture));
      it("accepts equivalent key and row order", async () => {
        const input = makeHostedBuildInput(fixture, event);
        const observed = createHostedBuildPorts(fixture, input, {
          mutateRead: (bytes) => {
            const value = JSON.parse(bytes.toString("utf8"));
            value.paths.reverse();
            return Buffer.from(JSON.stringify(Object.fromEntries(Object.entries(value).reverse())));
          },
        });
        const result = await build(input, observed.ports);
        expect(result.ok).toBe(true);
        expect(observed.snapshots[0]?.valid).toBe(true);
        expect(observed.observeAfter().valid).toBe(true);
      });
    });

    describe(`${event}: package failure`, () => {
      let fixture: ReturnType<typeof createHostedBuildInputFixture>;
      beforeAll(() => {
        fixture = createHostedBuildInputFixture("match");
      });
      afterAll(() => disposeHostedBuildInputFixture(fixture));
      it("propagates package failure after valid evidence", async () => {
        const input = makeHostedBuildInput(fixture, event);
        const observed = createHostedBuildPorts(fixture, input, { fault: "package_failure" });
        const result = await build(input, observed.ports);
        expect(result.ok).toBe(false);
        expect(result.reason || result.reasons?.length).toBeTruthy();
        expect(observed.trace).toContainEqual(
          expect.objectContaining({ operation: "fault", args: ["package_failure"] }),
        );
        expect(observed.snapshots).toHaveLength(1);
        expect(observed.snapshots[0]?.valid).toBe(true);
      });
    });

    describe(`${event}: delayed persistence`, () => {
      let fixture: ReturnType<typeof createHostedBuildInputFixture>;
      beforeAll(() => {
        fixture = createHostedBuildInputFixture("match");
      });
      afterAll(() => disposeHostedBuildInputFixture(fixture));
      it("rejects when the write has not happened at readback", async () => {
        const input = makeHostedBuildInput(fixture, event);
        const observed = createHostedBuildPorts(fixture, input);
        const write = observed.ports.writeEvidence;
        let delayed: (() => void) | undefined;
        observed.ports.writeEvidence = (path, bytes) => {
          delayed = () => write(path, bytes);
        };
        const result = await build(input, observed.ports);
        expect(delayed).toBeTypeOf("function");
        expect(result.ok).toBe(false);
        expect(result.reason || result.reasons?.length).toBeTruthy();
        expect(observed.trace.filter((row) => row.operation === "package")).toHaveLength(0);
        delayed?.();
      });
    });

    describe(`${event}: CLI evidence write failure`, () => {
      let fixture: ReturnType<typeof createHostedBuildInputFixture>;
      beforeAll(() => {
        fixture = createHostedBuildInputFixture("match");
      });
      afterAll(() => disposeHostedBuildInputFixture(fixture));
      it("reports the write failure to stderr without executing package", () => {
        if (workflow.kind !== "ready") throw new Error("workflow setup unavailable");
        const input = makeHostedBuildInput(fixture, event);
        input.evidenceDir = join(fixture.root, "not-a-directory");
        writeFileSync(input.evidenceDir, "ordinary file");
        const marker = join(fixture.root, "package-called");
        const cli = join(input.sourceRoot, "src", "cli.ts");
        mkdirSync(join(input.sourceRoot, "src"), { recursive: true });
        writeFileSync(
          cli,
          `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'called');`,
        );
        const inputPath = join(fixture.root, "input.json");
        writeFileSync(inputPath, JSON.stringify(input));
        const env = {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          TEMP: process.env.TEMP,
          TMP: process.env.TMP,
        };
        const outcome = spawnSync(process.execPath, [workflow.entryPath, "--input", inputPath], {
          cwd: fixture.root,
          env,
          encoding: "utf8",
          timeout: 30000,
          windowsHide: true,
        });
        expect(outcome.error).toBeUndefined();
        expect(outcome.status).not.toBe(0);
        expect(outcome.stderr).toMatch(/evidence|証跡/i);
        expect(outcome.stderr).not.toMatch(/ERR_MODULE_NOT_FOUND|Cannot find module/i);
        expect(existsSync(marker)).toBe(false);
      });
    });

    describe(`${event}: existing evidence`, () => {
      let fixture: ReturnType<typeof createHostedBuildInputFixture>;
      beforeAll(() => {
        fixture = createHostedBuildInputFixture("match");
      });
      afterAll(() => disposeHostedBuildInputFixture(fixture));
      it("does not reuse or overwrite an existing leaf", async () => {
        const input = makeHostedBuildInput(fixture, event);
        const observed = createHostedBuildPorts(fixture, input);
        const sentinel = Buffer.from("old evidence");
        writeFileSync(observed.evidencePath, sentinel);
        const result = await build(input, observed.ports);
        expect(result.ok).toBe(false);
        expect(result.reason || result.reasons?.length).toBeTruthy();
        expect(readFileSync(observed.evidencePath)).toEqual(sentinel);
        expect(observed.trace.filter((row) => row.operation === "package")).toHaveLength(0);
      });
    });
  }
});
