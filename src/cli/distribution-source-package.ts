import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Reads the artifact source package.json for the producer (#2272, L6 contract 6).
 * Returns null when its version differs from the tag version; otherwise the product name.
 */
export function readTaggedSourceProductId(sourceRoot: string, tag: string): string | null {
  const parsed = JSON.parse(readFileSync(join(sourceRoot, "package.json"), "utf8")) as {
    name?: unknown;
    version?: unknown;
  };
  if (parsed.version !== tag.replace(/^v/, "")) return null;
  if (typeof parsed.name !== "string") throw new Error("consumer runtime product_id is missing");
  return parsed.name;
}
