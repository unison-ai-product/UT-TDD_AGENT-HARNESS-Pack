import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { FULL_DOCTOR_OUTPUT_IDS } from "../src/doctor/profiles.ts";
import {
  checkDependencyRegistry,
  DEPENDENCY_REGISTRY_PATH,
} from "../src/lint/dependency-registry-inputs.ts";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    stdio: "ignore",
  });

function fixture(opts: {
  withOrigin: boolean;
  headDeps: Record<string, string>;
  entries?: unknown[];
}): string {
  const root = mkdtempSync(join(tmpdir(), "depreg-"));
  git(root, "init", "-q");
  writeFileSync(join(root, "package.json"), JSON.stringify({ dependencies: { yaml: "2.8.1" } }));
  const registry = join(root, DEPENDENCY_REGISTRY_PATH);
  mkdirSync(dirname(registry), { recursive: true });
  writeFileSync(
    registry,
    JSON.stringify({ schema_version: "dependency-registry.v2", entries: opts.entries ?? [] }),
  );
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "base");
  if (opts.withOrigin) git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
  writeFileSync(join(root, "package.json"), JSON.stringify({ dependencies: opts.headDeps }));
  git(root, "commit", "-q", "-am", "head");
  return root;
}

describe("checkDependencyRegistry (#871)", () => {
  it("CANDIDATE-U-DEPREG-013 real repo / new dependency / unresolved origin/main", () => {
    expect(FULL_DOCTOR_OUTPUT_IDS).toContain("dependency-registry");
    expect(checkDependencyRegistry(process.cwd()).ok).toBe(true);

    const bump = fixture({ withOrigin: true, headDeps: { yaml: "2.9.0" } });
    expect(checkDependencyRegistry(bump).ok).toBe(true);

    const added = fixture({ withOrigin: true, headDeps: { yaml: "2.8.1", zod: "3.0.0" } });
    const r = checkDependencyRegistry(added);
    expect(r.ok).toBe(false);
    expect(r.messages.join("\n")).toContain("dependency-unregistered zod");

    const noOrigin = fixture({ withOrigin: false, headDeps: { yaml: "2.8.1", zod: "3.0.0" } });
    const u = checkDependencyRegistry(noOrigin);
    expect(u.ok).toBe(false);
    expect(u.messages.join("\n")).toContain("dependency-registry-input-unreadable");
  });

  it("CANDIDATE-U-DEPREG-014 adapter rejects a registered dependency without a PO ledger record", () => {
    const entries = [
      {
        name: "zod",
        version: "3.0.0",
        license: "MIT",
        purpose: "スキーマ検証",
        decision: "adopted",
        decision_record: "V4D-900",
      },
    ];
    const root = fixture({ withOrigin: true, headDeps: { yaml: "2.8.1", zod: "3.0.0" }, entries });
    const r = checkDependencyRegistry(root);
    expect(r.ok).toBe(false);
    expect(r.messages.join("\n")).toContain("dependency-decision-provenance-unverified zod");
  });
});
