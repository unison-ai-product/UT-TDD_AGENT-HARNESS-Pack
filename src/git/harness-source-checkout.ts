import { readFileSync } from "node:fs";
import { join } from "node:path";

/** `package.json` の `utTdd.artifactProfile`。無い・読めないときは undefined。 */
export function readArtifactProfile(repoRoot: string): unknown {
  try {
    const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as {
      utTdd?: { artifactProfile?: unknown };
    };
    return pkg.utTdd?.artifactProfile;
  } catch {
    return undefined;
  }
}

/** True only for the source checkout identified by its package marker. */
export function isHarnessSourceCheckout(repoRoot: string): boolean {
  return readArtifactProfile(repoRoot) === "source";
}
