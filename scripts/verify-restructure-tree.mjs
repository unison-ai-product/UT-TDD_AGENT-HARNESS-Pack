#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { runVerification } from "../src/restructure/tree-hash.ts";
import { stableJson } from "../src/restructure/tree-hash-support.ts";

const FLAGS = [
  "--base-commit",
  "--move-table",
  "--move-table-sha256",
  "--codemod-commit",
  "--exact-head",
  "--trusted-base",
  "--record-file",
];
const REQUIRED_FLAGS = FLAGS.filter((flag) => flag !== "--trusted-base");

function parse(args) {
  const options = {};
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (!FLAGS.includes(flag) || Object.hasOwn(options, flag))
      throw new Error(`unknown or duplicate argument: ${flag}`);
    const value = args[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`${flag} requires a value`);
    options[flag] = value;
    index += 1;
  }
  const missing = REQUIRED_FLAGS.filter((flag) => !options[flag]);
  if (missing.length) throw new Error(`required arguments: ${missing.join(", ")}`);
  return options;
}

export async function main(args = process.argv.slice(2)) {
  let options;
  try {
    options = parse(args);
  } catch (error) {
    process.stderr.write(`restructure-verify: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
    return;
  }
  const trustedExpectedTree = options["--trusted-base"]
    ? (await import("../src/github/restructure-tree-hash-adapter.ts")).trustedRestructureExpectedTree
    : undefined;
  const outcome = runVerification({
    repoDir: process.cwd(),
    baseCommit: options["--base-commit"],
    moveTable: {
      path: options["--move-table"],
      sha256: options["--move-table-sha256"],
    },
    codemodCommit: options["--codemod-commit"],
    exactHead: options["--exact-head"],
    ...(options["--trusted-base"]
      ? {
          trustedBase: options["--trusted-base"],
          trustedExpectedTree,
        }
      : {}),
  });
  const output = outcome.record ?? outcome;
  const bytes = typeof outcome.text === "string" ? outcome.text : stableJson(output);
  try {
    writeFileSync(resolve(options["--record-file"]), bytes, "utf8");
  } catch (error) {
    process.stderr.write(`restructure-verify: record_write_failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
    return;
  }
  if (typeof outcome.stderr === "string" && outcome.stderr) process.stderr.write(`${outcome.stderr}\n`);
  else if (outcome.classification) process.stderr.write(`restructure-verify: ${outcome.classification}\n`);
  process.exitCode = outcome.exit;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) await main();
