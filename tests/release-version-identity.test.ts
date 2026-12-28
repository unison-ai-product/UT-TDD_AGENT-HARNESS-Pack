import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parsePackageSemver } from "../src/setup/package-semver.ts";

const packageJson = JSON.parse(readFileSync("package.json", "utf8")) as { version: string };
const packageLock = JSON.parse(readFileSync("package-lock.json", "utf8")) as {
  version: string;
  packages?: { "": { version: string } };
};

interface VersionIdentity {
  readonly packageVersion: unknown;
  readonly lockVersion: unknown;
  readonly lockRootVersion: unknown;
  readonly cliVersion: unknown;
  /** Release tag under test; undefined when the run is not bound to a tag. */
  readonly tag?: string;
}

/** U-RELVER-001: returns every violated axis, empty when the identity holds. */
function versionIdentityViolations(identity: VersionIdentity): string[] {
  const { packageVersion, tag } = identity;
  const violations: string[] = [];
  if (parsePackageSemver(packageVersion) === null) violations.push("semver");
  if (identity.lockVersion !== packageVersion) violations.push("lock");
  if (identity.lockRootVersion !== packageVersion) violations.push("lock-root");
  if (identity.cliVersion !== packageVersion) violations.push("cli");
  if (tag !== undefined && tag !== `v${String(packageVersion)}`) violations.push("tag");
  return violations;
}

const identityOf = (version: unknown): VersionIdentity => ({
  packageVersion: version,
  lockVersion: version,
  lockRootVersion: version,
  cliVersion: version,
});

describe("release version identity", () => {
  it("U-RELVER-001: package and both independent lockfile identities are exact", () => {
    const cli = spawnSync(process.execPath, ["src/cli.ts", "--version"], {
      cwd: process.cwd(),
      encoding: "utf8",
    });
    expect(cli.status, cli.stderr).toBe(0);
    const { GITHUB_REF_TYPE: refType, GITHUB_REF_NAME: refName } = process.env;
    expect(
      versionIdentityViolations({
        packageVersion: packageJson.version,
        lockVersion: packageLock.version,
        lockRootVersion: packageLock.packages?.[""].version,
        cliVersion: cli.stdout.trim(),
        tag: refType === "tag" && refName?.startsWith("v") ? refName : undefined,
      }),
    ).toEqual([]);
  });

  it.each([
    "0.2.0-canary.1",
    "0.2.0-canary.16",
    "0.3.0-canary.1",
    "0.3.0",
    "0.4.0-canary.1",
    "0.5.0-canary.1",
    "1.0.0-rc.1",
    "1.0.0",
  ])("U-RELVER-001: accepts the exact identity of %s", (version) => {
    expect(versionIdentityViolations({ ...identityOf(version), tag: `v${version}` })).toEqual([]);
  });

  it.each([
    undefined,
    16,
    "",
    "v0.3.0",
    " 0.3.0",
    "0.3.0\n",
    "0.3",
    "0.03.0",
    "0.3.0-canary.01",
    "0.3.0-canary..1",
    "9007199254740992.0.0",
  ])("U-RELVER-001: rejects invalid version %j even when every axis agrees", (version) => {
    expect(versionIdentityViolations(identityOf(version))).toEqual(["semver"]);
  });

  it.each([
    ["lockVersion", "0.3.0-canary.2", "lock"],
    ["lockRootVersion", "0.3.0-canary.2", "lock-root"],
    ["cliVersion", "0.3.0-canary.1+build", "cli"],
    ["tag", "0.3.0-canary.1", "tag"],
    ["tag", "v0.3.0-canary.2", "tag"],
  ])("U-RELVER-001: rejects a one-axis mismatch of %s=%s", (axis, value, violation) => {
    expect(versionIdentityViolations({ ...identityOf("0.3.0-canary.1"), [axis]: value })).toEqual([
      violation,
    ]);
  });
});
