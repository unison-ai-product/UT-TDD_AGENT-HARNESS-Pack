import type { GitCommandPort, GitDiffAdapterError } from "../../src/github/git-diff.ts";

export const GIT_BASE = "a".repeat(40);

export const GIT_HEAD = "b".repeat(40);

const encoder = new TextEncoder();

export interface GitPort extends GitCommandPort {
  calls: string[][];
}

export class FakeGit implements GitPort {
  calls: string[][] = [];
  private readonly diff: Uint8Array;
  private readonly diffError?: GitDiffAdapterError;

  constructor(diff: Uint8Array, diffError?: GitDiffAdapterError) {
    this.diff = diff;
    this.diffError = diffError;
  }

  run(args: readonly string[]): Uint8Array {
    this.calls.push([...args]);
    if (args[0] === "rev-parse") {
      return encoder.encode(args.at(-1)?.includes("base") ? `${GIT_BASE}\n` : `${GIT_HEAD}\n`);
    }
    if (args[0] === "merge-base") {
      return encoder.encode(`${GIT_BASE}\n`);
    }
    if (args[0] === "diff") {
      if (this.diffError) throw this.diffError;
      return this.diff;
    }
    throw new Error(`unexpected git command: ${args.join(" ")}`);
  }
}
