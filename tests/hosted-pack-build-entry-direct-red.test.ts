/** U-HPR-025 direct script checks; workflow topology is covered independently. */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { heavyBeforeAll } from "./support/hook-bounds.ts";
import {
  createHostedBuildInputFixture,
  createHostedBuildPorts,
  disposeHostedBuildInputFixture,
  makeHostedBuildInput,
  observePackageEntry,
} from "./support/hosted-pack-build-input-admission.ts";
import { resolveHostedPackDirectEntry } from "./support/hosted-pack-direct-entry.ts";

const subject = resolveHostedPackDirectEntry();
type BuildResult = { ok: boolean; reason?: string; reasons?: string[] };
type Build = (
  input: ReturnType<typeof makeHostedBuildInput>,
  ports: unknown,
) => Promise<BuildResult>;

if (subject.kind === "missing") {
  it.fails("U-HPR-025 direct entry is missing from the committed subject", () => {
    expect(subject.kind).toBe("present");
  });
}
describe.skipIf(subject.kind === "missing")("U-HPR-025 direct committed build entry", () => {
  afterAll(() => {
    if (subject.kind === "present") subject.dispose();
  });
  let build: Build;
  beforeAll(async () => {
    // Loading errors and a missing export are ordinary failures, never expected failures.
    if (subject.kind !== "present") throw new Error("direct entry unavailable");
    const imported = await import(pathToFileURL(subject.entry).href);
    expect(imported.runHostedPackBuild).toBeTypeOf("function");
    build = imported.runHostedPackBuild as Build;
  });

  for (const event of ["push", "workflow_dispatch"] as const) {
    describe(event, () => {
      let fixture: ReturnType<typeof createHostedBuildInputFixture>;
      let caseNumber = 0;
      heavyBeforeAll("git", () => {
        fixture = createHostedBuildInputFixture("match");
      });
      afterAll(() => disposeHostedBuildInputFixture(fixture));
      function inputForCase() {
        const input = makeHostedBuildInput(fixture, event);
        input.evidenceDir = join(input.evidenceDir, `direct-${caseNumber++}`);
        mkdirSync(input.evidenceDir, { recursive: true });
        return input;
      }
      it("writes and reads complete matching evidence before packaging", async () => {
        const input = inputForCase();
        const observed = createHostedBuildPorts(fixture, input);
        const result = await build(input, observed.ports);
        expect(result.ok).toBe(true);
        const operations = observed.trace.map((row) => row.operation);
        const saved = operations.indexOf("write");
        const read = operations.indexOf("read", saved + 1);
        expect(saved).toBeGreaterThanOrEqual(0);
        expect(read).toBeGreaterThan(saved);
        expect(operations.indexOf("package")).toBeGreaterThan(read);
        expect(observed.trace.filter((row) => row.operation === "package")).toHaveLength(1);
        expect(observed.snapshots).toHaveLength(1);
        expect(observed.snapshots[0]?.valid).toBe(true);
        expect(observed.observeAfter().valid).toBe(true);
        expect(
          observed.trace.filter((row) => row.operation === "git").map((row) => row.args),
        ).toEqual(
          expect.arrayContaining([
            [fixture.sourceRepository, fixture.sourceSha],
            [fixture.packRepository, fixture.packC1Sha],
          ]),
        );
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
      it("CLI packages once with valid evidence for both events", () => {
        const input = inputForCase();
        const observed = createHostedBuildPorts(fixture, input);
        const evidencePath = join(input.evidenceDir, "build-input-binding.json");
        const witnessPath = join(fixture.root, `package-witness-${event}.json`);
        const cli = join(input.sourceRoot, "src", "cli.ts");
        mkdirSync(join(input.sourceRoot, "src"), { recursive: true });
        writeFileSync(
          cli,
          [
            "const fs = require('node:fs');",
            `const evidence = fs.readFileSync(${JSON.stringify(evidencePath)});`,
            `fs.appendFileSync(${JSON.stringify(witnessPath)}, JSON.stringify({`,
            "  cwd: process.cwd(),",
            "  args: process.argv.slice(2),",
            "  evidenceBase64: evidence.toString('base64'),",
            "}) + '\\n', 'utf8');",
          ].join("\n"),
          "utf8",
        );
        const inputPath = join(fixture.root, `input-${event}.json`);
        writeFileSync(inputPath, JSON.stringify(input), "utf8");
        if (subject.kind !== "present") throw new Error("direct entry unavailable");
        const outcome = spawnSync(process.execPath, [subject.entry, "--input", inputPath], {
          cwd: fixture.root,
          env: {
            PATH: process.env.PATH,
            SystemRoot: process.env.SystemRoot,
            TEMP: process.env.TEMP,
            TMP: process.env.TMP,
          },
          encoding: "utf8",
          timeout: 30000,
          windowsHide: true,
        });
        expect(outcome.error).toBeUndefined();
        expect(outcome.status, outcome.stderr).toBe(0);
        expect(existsSync(witnessPath)).toBe(true);
        const witnesses = readFileSync(witnessPath, "utf8")
          .trim()
          .split(/\r?\n/)
          .map((line) => JSON.parse(line)) as {
          cwd: string;
          args: string[];
          evidenceBase64: string;
        }[];
        expect(witnesses).toHaveLength(1);
        const witness = witnesses[0];
        if (!witness) throw new Error("package CLI witness missing");
        expect(witness.cwd).toBe(input.packRoot);
        expect(witness.args).toEqual([
          "distribution",
          "package",
          "--tag",
          input.tag,
          "--out",
          input.outDir,
          "--json",
        ]);
        const evidenceAtPackage = Buffer.from(witness.evidenceBase64, "base64");
        expect(evidenceAtPackage).toEqual(readFileSync(observed.evidencePath));
        expect(
          observePackageEntry(
            fixture,
            () => evidenceAtPackage,
            (bytes) => JSON.parse(Buffer.from(bytes).toString("utf8")),
            input,
          ).valid,
        ).toBe(true);
        expect(observed.observeAfter().valid).toBe(true);
      });
      it.each([
        "write_error",
        "write_missing",
        "read_error",
        "read_missing",
        "readback",
      ] as const)("rejects %s with a reason and no package", async (fault) => {
        const input = inputForCase();
        const observed = createHostedBuildPorts(
          fixture,
          input,
          fault === "readback"
            ? {
                mutateRead: (bytes) => {
                  const value = JSON.parse(bytes.toString("utf8"));
                  expect(value.tag).toBe(input.tag);
                  value.tag = `${input.tag}-different`;
                  return Buffer.from(JSON.stringify(value));
                },
              }
            : { fault },
        );
        const result = await build(input, observed.ports);
        expect(result.ok).toBe(false);
        expect(result.reason || result.reasons?.length).toBeTruthy();
        expect(observed.trace).toContainEqual(
          expect.objectContaining({
            operation: "fault",
            args: [fault === "readback" ? "mutate_read" : fault],
          }),
        );
        expect(observed.trace.filter((row) => row.operation === "package")).toHaveLength(0);
        if (fault === "readback") expect(observed.observeAfter().valid).toBe(true);
      });
      it("CLI reports evidence write failure without calling package", () => {
        const input = inputForCase();
        input.evidenceDir = join(fixture.root, `not-directory-${event}`);
        writeFileSync(input.evidenceDir, "ordinary file");
        const marker = join(fixture.root, `package-called-${event}`);
        const cli = join(input.sourceRoot, "src", "cli.ts");
        mkdirSync(join(input.sourceRoot, "src"), { recursive: true });
        writeFileSync(
          cli,
          `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'called');`,
        );
        const inputPath = join(fixture.root, `input-${event}.json`);
        writeFileSync(inputPath, JSON.stringify(input));
        if (subject.kind !== "present") throw new Error("direct entry unavailable");
        const outcome = spawnSync(process.execPath, [subject.entry, "--input", inputPath], {
          cwd: fixture.root,
          env: {
            PATH: process.env.PATH,
            SystemRoot: process.env.SystemRoot,
            TEMP: process.env.TEMP,
            TMP: process.env.TMP,
          },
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
    it(`${event}: rejects committed OID mismatch even when checkout bytes match`, async () => {
      const fixture = createHostedBuildInputFixture("mismatch");
      try {
        const input = makeHostedBuildInput(fixture, event);
        expect(fixture.sourceCheckoutBytes).toEqual(fixture.packCheckoutBytes);
        const observed = createHostedBuildPorts(fixture, input);
        const result = await build(input, observed.ports);
        expect(result.ok).toBe(false);
        expect(JSON.stringify(result)).toContain("oid_mismatch");
        expect(observed.trace.filter((row) => row.operation === "package")).toHaveLength(0);
      } finally {
        disposeHostedBuildInputFixture(fixture);
      }
    });
  }
});
