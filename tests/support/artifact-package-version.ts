import { transformCleanDistributionArtifact } from "../../src/setup/index.ts";

/** #2272: the artifact source package.json version must equal the release tag without its leading "v". */
export function alignPackageVersion(packageJsonText: string, tag: string): string {
  const parsed = JSON.parse(packageJsonText) as Record<string, unknown>;
  parsed.version = tag.replace(/^v/, "");
  return `${JSON.stringify(parsed, null, 2)}\n`;
}

/** Clean-distribution transform of one artifact; package.json also gets the tag's version. */
export function cleanArtifactForTag(path: string, text: string, tag: string): string {
  const cleaned = transformCleanDistributionArtifact(path, text);
  return path === "package.json" ? alignPackageVersion(cleaned, tag) : cleaned;
}
