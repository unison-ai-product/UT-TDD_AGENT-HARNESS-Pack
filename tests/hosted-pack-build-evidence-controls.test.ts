/** Independent controls for the U-HPR-025 Git fixture and evidence observer. */
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkPackBuildInputBinding } from "../src/setup/pack-build-inputs.ts";
import { gitTextTrimmed } from "./support/git.ts";
import {
  createHostedBuildInputFixture,
  createHostedBuildPorts,
  disposeHostedBuildInputFixture,
  makeHostedBuildInput,
} from "./support/hosted-pack-build-input-admission.ts";

describe("U-HPR-025 fixture and independent evidence controls", () => {
  let fixture: ReturnType<typeof createHostedBuildInputFixture>;
  beforeAll(() => {
    fixture = createHostedBuildInputFixture("match");
  });
  afterAll(() => disposeHostedBuildInputFixture(fixture));

  it("uses real C1/C2 and verifies every selected committed blob with the production checker", async () => {
    expect(gitTextTrimmed(fixture.packRepository, ["rev-parse", `${fixture.packC2Sha}^`])).toBe(
      fixture.packC1Sha,
    );
    expect(fixture.expected).toHaveLength(fixture.mappings.length);
    for (const row of fixture.expected) {
      const mapping = fixture.mappings.find(({ c1Name }) => c1Name === row.path);
      if (!mapping) throw new Error(`fixture mapping missing for ${row.path}`);
      expect(
        gitTextTrimmed(fixture.sourceRepository, [
          "rev-parse",
          `${fixture.sourceSha}:${mapping.sourcePath}`,
        ]),
      ).toBe(row.sourceOid);
      expect(
        gitTextTrimmed(fixture.packRepository, ["rev-parse", `${fixture.packC1Sha}:${row.path}`]),
      ).toBe(row.packC1Oid);
    }
    const input = makeHostedBuildInput(fixture, "push");
    const { ports } = createHostedBuildPorts(fixture, input);
    const result = await checkPackBuildInputBinding(
      fixture.sourceSha,
      fixture.packC1Sha,
      ports.git,
    );
    expect(result).toEqual({
      ok: true,
      sourceSha: fixture.sourceSha,
      packC1Sha: fixture.packC1Sha,
      count: fixture.expected.length,
      paths: fixture.expected,
    });
  });

  it("observes the real persisted leaf at package entry and afterwards", () => {
    const input = makeHostedBuildInput(fixture, "workflow_dispatch");
    const observed = createHostedBuildPorts(fixture, input);
    const call = { cwd: input.packRoot, command: process.execPath, args: [] };
    observed.ports.runPackage(call);
    expect(observed.snapshots[0]).toMatchObject({ valid: false, reason: "missing" });
    const record = {
      ok: true,
      paths: [...fixture.expected].reverse(),
      count: fixture.expected.length,
      packC2Sha: input.packC2Sha,
      packC1Sha: input.packC1Sha,
      sourceSha: input.sourceSha,
      tag: input.tag,
      runAttempt: input.runAttempt,
      runId: input.runId,
      eventName: input.eventName,
      schema_version: "ut-tdd.hosted-build-input-binding/v1",
    };
    writeFileSync(observed.evidencePath, JSON.stringify(record), { flag: "wx" });
    observed.ports.runPackage(call);
    expect(observed.snapshots[1]?.valid).toBe(true);
    expect(observed.observeAfter().valid).toBe(true);
    const bytes = readFileSync(observed.evidencePath);
    writeFileSync(observed.evidencePath, JSON.stringify({ ...record, runId: "other" }));
    expect(observed.observeAfter()).toMatchObject({ valid: false, reason: "mismatch" });
    writeFileSync(
      observed.evidencePath,
      JSON.stringify({
        ...record,
        paths: record.paths.map((row, index) =>
          index === 0 ? { ...row, packC1Oid: "f".repeat(40) } : row,
        ),
      }),
    );
    expect(observed.observeAfter()).toMatchObject({ valid: false, reason: "mismatch" });
    writeFileSync(observed.evidencePath, bytes);
    unlinkSync(observed.evidencePath);
    expect(observed.observeAfter()).toMatchObject({ valid: false, reason: "missing" });
  });
});
