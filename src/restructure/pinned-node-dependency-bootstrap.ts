import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ISOLATED_CODEMOD_DEPENDENCIES = ["marked", "typescript"] as const;

interface PackageLock {
  lockfileVersion?: unknown;
  packages?: Record<
    string,
    { dependencies?: Record<string, unknown>; version?: unknown } | undefined
  >;
}

export class PinnedNodeDependencyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PinnedNodeDependencyError";
  }
}

/** Resolve only the audited dependencies from this process after matching its installed versions to the supplied lock. */
export function writePinnedNodeDependencyBootstrap(input: {
  path: string;
  lockfilePath: string;
  resolveDependency?: (specifier: string) => string;
}): string[] {
  const lock = readPackageLock(input.lockfilePath);
  const resolveDependency =
    input.resolveDependency ?? ((specifier: string) => import.meta.resolve(specifier));
  const entries = Object.fromEntries(
    ISOLATED_CODEMOD_DEPENDENCIES.map((specifier) => {
      const locked = lock.packages?.[`node_modules/${specifier}`];
      const rootSpecifier = lock.packages?.[""]?.dependencies?.[specifier];
      if (
        typeof locked?.version !== "string" ||
        typeof rootSpecifier !== "string" ||
        rootSpecifier !== locked.version
      ) {
        throw dependencyError(`pinned dependency lock entry is missing or non-exact: ${specifier}`);
      }

      let resolvedUrl: string;
      try {
        resolvedUrl = resolveDependency(specifier);
      } catch (error) {
        throw dependencyError(
          `pinned dependency is unavailable: ${specifier} (${errorMessage(error)})`,
        );
      }
      if (!resolvedUrl.startsWith("file:"))
        throw dependencyError(`pinned dependency did not resolve to a local file: ${specifier}`);
      let resolvedPath: string;
      try {
        resolvedPath = fileURLToPath(resolvedUrl);
      } catch (error) {
        throw dependencyError(
          `pinned dependency resolved URL is invalid: ${specifier} (${errorMessage(error)})`,
        );
      }
      try {
        if (!existsSync(resolvedPath) || !statSync(resolvedPath).isFile())
          throw dependencyError(`pinned dependency entry file is unavailable: ${specifier}`);
      } catch (error) {
        if (error instanceof PinnedNodeDependencyError) throw error;
        throw dependencyError(
          `pinned dependency entry file is unavailable: ${specifier} (${errorMessage(error)})`,
        );
      }
      const installed = readInstalledPackage(resolvedUrl, specifier);
      if (installed.version !== locked.version) {
        throw dependencyError(
          `pinned dependency version mismatch: ${specifier} lock=${locked.version} installed=${installed.version}`,
        );
      }
      return [specifier, resolvedUrl];
    }),
  );

  const source = [
    'import { registerHooks } from "node:module";',
    `const pinned = new Map(${JSON.stringify(Object.entries(entries))});`,
    "registerHooks({ resolve(specifier, context, nextResolve) {",
    "  const url = pinned.get(specifier);",
    "  return url ? { url, shortCircuit: true } : nextResolve(specifier, context);",
    "} });",
    "",
  ].join("\n");
  writeFileSync(input.path, source, { encoding: "utf8", flag: "wx" });
  return ["--import", pathToFileURL(input.path).href];
}

function readPackageLock(path: string): PackageLock {
  let lock: unknown;
  try {
    lock = JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch (error) {
    throw dependencyError(`pinned dependency lock is unreadable: ${path} (${errorMessage(error)})`);
  }
  if (!lock || typeof lock !== "object" || !("packages" in lock))
    throw dependencyError(`pinned dependency lock has no package table: ${path}`);
  return lock as PackageLock;
}

function readInstalledPackage(url: string, specifier: string): { version: string } {
  if (!url.startsWith("file:"))
    throw new Error(`pinned dependency did not resolve to a local file: ${specifier}`);
  let directory = dirname(fileURLToPath(url));
  while (true) {
    try {
      const metadata = JSON.parse(readFileSync(join(directory, "package.json"), "utf8")) as {
        name?: unknown;
        version?: unknown;
      };
      if (metadata.name === specifier && typeof metadata.version === "string")
        return { version: metadata.version };
    } catch {
      // Keep walking from an exported entry file to its package root.
    }
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  throw dependencyError(`pinned dependency package metadata is unavailable: ${specifier}`);
}

function dependencyError(message: string): PinnedNodeDependencyError {
  return new PinnedNodeDependencyError(message);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
