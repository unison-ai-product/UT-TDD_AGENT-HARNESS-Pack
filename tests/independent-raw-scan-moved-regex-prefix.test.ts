import { describe, expect, it } from "vitest";
import { scanOldPaths } from "../src/restructure/independent-raw-scan.ts";

describe("scanOldPaths moved regex prefix", () => {
  it("ignores only an exact regex-form prefix derived from the move table", () => {
    const moves = [
      { from: "sampleTests", to: "dev/sampleTests", kind: "dir" },
      { from: "sampleScripts", to: "dev/sampleScripts", kind: "dir" },
    ] as const;
    const cases = [
      { move: moves[0], value: String.raw`dev[\\/]sampleTests/a.test.ts` },
      { move: moves[1], value: String.raw`dev[\\/]sampleScripts/run.ts` },
      { move: moves[1], value: String.raw`dev[\\/]sampleScripts/build.ts` },
    ] as const;

    for (const { move, value } of cases) {
      expect(scanOldPaths(Buffer.from(value), [move])).toEqual([]);
    }
    expect(scanOldPaths(Buffer.from("sampleTests/a.test.ts"), [moves[0]])).toHaveLength(1);
    expect(scanOldPaths(Buffer.from("sampleScripts/run.ts"), [moves[1]])).toHaveLength(1);
    expect(
      scanOldPaths(Buffer.from(String.raw`xdev[\\/]sampleScripts/run.ts`), [moves[1]]),
    ).toHaveLength(1);
    expect(scanOldPaths(Buffer.from(String.raw`dev[\\/]other/run.ts`), moves)).toHaveLength(0);
    expect(
      scanOldPaths(Buffer.from(String.raw`dev[\\/]sampleScripts/run.ts`), [
        { from: "sampleScripts", to: "elsewhere/sampleScripts", kind: "dir" },
      ]),
    ).toHaveLength(1);
  });
});
