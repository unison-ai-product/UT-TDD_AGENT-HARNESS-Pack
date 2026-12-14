/** Canonical package.json SemVer, including prerelease and build identifiers. */
export interface PackageSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly string[];
  readonly build: readonly string[];
}

const PACKAGE_SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const RELEASE_ID = /^rel-sha256:[a-f0-9]{64}$/;

/** Parse a package.json version without accepting tag prefixes or whitespace coercion. */
export function parsePackageSemver(value: unknown): PackageSemver | null {
  if (typeof value !== "string") return null;
  const match = PACKAGE_SEMVER.exec(value);
  if (!match || match[0] !== value) return null;
  const prerelease = match[4]?.split(".") ?? [];
  if (
    prerelease.some(
      (identifier) =>
        /^\d+$/.test(identifier) && identifier.length > 1 && identifier.startsWith("0"),
    )
  )
    return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (![major, minor, patch].every(Number.isSafeInteger)) return null;
  return {
    major,
    minor,
    patch,
    prerelease,
    build: match[5]?.split(".") ?? [],
  };
}

/** Release tags are a literal `v` prefix followed by a canonical package version. */
export function isConsumerRuntimeReleaseTag(value: unknown): value is string {
  if (typeof value !== "string" || !value.startsWith("v")) return false;
  return parsePackageSemver(value.slice(1)) !== null;
}

export function isConsumerRuntimeReleaseIdentity(releaseId: unknown, releaseTag: unknown): boolean {
  return (
    typeof releaseId === "string" &&
    RELEASE_ID.test(releaseId) &&
    (releaseTag === undefined || isConsumerRuntimeReleaseTag(releaseTag))
  );
}

export function matchesConsumerRuntimeReleaseTag(value: unknown, expected: unknown): boolean {
  return value === expected && isConsumerRuntimeReleaseTag(value);
}
