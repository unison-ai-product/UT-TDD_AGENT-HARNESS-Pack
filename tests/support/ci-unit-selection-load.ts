import { expect } from "vitest";
import {
  type ChangeLaneClassificationResult,
  type GitDiffNamesPort,
  runChangeLaneClassification,
} from "../../src/github/change-lane.ts";
import {
  type DeriveInput,
  HEAD_TREE,
  type Impl,
  makeGraph,
  SHA,
} from "./ci-unit-selection-fixture.ts";
import { loadIfPresent } from "./human-free-acceptance-fixtures.ts";

export const MODULE_PATH = "src/github/ci-unit-selection.ts";
const MODULE_SPEC = ["..", "..", "src", "github", "ci-unit-selection.ts"].join("/");
export const loadModule = () => import(/* @vite-ignore */ MODULE_SPEC);

export async function loadImpl(): Promise<Impl> {
  const mod = await loadIfPresent<Impl>(MODULE_PATH, loadModule);
  expect(mod.deriveUnitSelection).toBeTypeOf("function");
  expect(mod.admitUnitRun).toBeTypeOf("function");
  return mod as Impl;
}

export const derive = (impl: Impl, patch: Partial<DeriveInput>) =>
  impl.deriveUnitSelection({
    changedFiles: [],
    head_tree: HEAD_TREE,
    graph: makeGraph(),
    purpose: "pr",
    equivalence: null,
    enabled: false,
    ...patch,
  });

export function classifyWith(eventName: string, files: string[]): ChangeLaneClassificationResult {
  const git: GitDiffNamesPort = { diffNames: () => files };
  return runChangeLaneClassification({
    eventName,
    headSha: SHA,
    baseSha: "b".repeat(40),
    beforeSha: "c".repeat(40),
    git,
  });
}
