import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  PinnedNodeDependencyError,
  writePinnedNodeDependencyBootstrap,
} from "../src/restructure/pinned-node-dependency-bootstrap.ts";
import { headSnapshotRoot } from "./support/workspace-roots.ts";

const SNAPSHOT_ROOT = headSnapshotRoot();

describe("pinned Node dependency bootstrap", () => {
  it("CANDIDATE-U-RCODEMOD-091: rejects invalid pinned dependency inputs before writing a loader", () => {
    const sourceLock = JSON.parse(
      readFileSync(join(SNAPSHOT_ROOT, "package-lock.json"), "utf8"),
    ) as {
      packages: Record<string, { dependencies?: Record<string, unknown>; version?: unknown }>;
    };
    type InvalidCase = {
      name: string;
      skipLock?: boolean;
      lockText?: string;
      prepare?: (lock: typeof sourceLock, dependency: string) => void;
      resolve?: (root: string, dependency: string) => string;
      preparePackage?: (root: string, dependency: string, version: string) => string;
    };
    const cases: InvalidCase[] = [
      { name: "missing lock", skipLock: true },
      { name: "invalid lock JSON", lockText: "{invalid" },
      {
        name: "missing package table",
        prepare: (lock: typeof sourceLock) => Reflect.set(lock, "packages", undefined),
      },
      {
        name: "missing root package specifier",
        prepare: (lock: typeof sourceLock, dependency: string) => {
          const dependencies = lock.packages[""]?.dependencies;
          if (!dependencies) throw new Error("test lock has no root dependency table");
          delete dependencies[dependency];
        },
      },
      {
        name: "missing package entry",
        prepare: (lock: typeof sourceLock, dependency: string) =>
          delete lock.packages[`node_modules/${dependency}`],
      },
      {
        name: "missing package version",
        prepare: (lock: typeof sourceLock, dependency: string) => {
          const lockedPackage = lock.packages[`node_modules/${dependency}`];
          if (!lockedPackage) throw new Error("test lock has no package entry");
          delete lockedPackage.version;
        },
      },
      {
        name: "range instead of exact pin",
        prepare: (lock: typeof sourceLock, dependency: string) => {
          const version = lock.packages[`node_modules/${dependency}`]?.version;
          const dependencies = lock.packages[""]?.dependencies;
          if (version === undefined || !dependencies)
            throw new Error("test lock is missing the expected package pin");
          dependencies[dependency] = `^${String(version)}`;
        },
      },
      {
        name: "root pin differs from lock version",
        prepare: (lock: typeof sourceLock, dependency: string) => {
          const dependencies = lock.packages[""]?.dependencies;
          if (!dependencies) throw new Error("test lock has no root dependency table");
          dependencies[dependency] = "0.0.0";
        },
      },
      {
        name: "unresolvable dependency",
        resolve: (root: string, dependency: string) => {
          throw new Error(`ERR_MODULE_NOT_FOUND: ${dependency} from ${root}`);
        },
      },
      {
        name: "non-file URL",
        resolve: (_root: string, dependency: string) =>
          dependency === "marked" ? "node:fs" : "https://example.invalid/typescript.js",
      },
      {
        name: "resolved entry does not exist",
        resolve: (root: string, dependency: string) =>
          pathToFileURL(join(root, `${dependency}.missing.js`)).href,
      },
      {
        name: "resolved entry is not a regular file",
        resolve: (root: string, dependency: string) => {
          const directory = join(root, dependency);
          mkdirSync(directory);
          return pathToFileURL(directory).href;
        },
      },
      {
        name: "package metadata is missing",
        preparePackage: (root: string, dependency: string) => {
          const fixtureEntryPath = join(root, `${dependency}.js`);
          writeFileSync(fixtureEntryPath, "export {};\n", "utf8");
          return pathToFileURL(fixtureEntryPath).href;
        },
      },
      {
        name: "package metadata name differs",
        preparePackage: (root: string, dependency: string, version: string) => {
          const directory = join(root, dependency);
          mkdirSync(directory);
          writeFileSync(join(directory, "index.js"), "export {};\n", "utf8");
          writeFileSync(
            join(directory, "package.json"),
            JSON.stringify({ name: "other", version }),
            "utf8",
          );
          return pathToFileURL(join(directory, "index.js")).href;
        },
      },
      {
        name: "installed version differs",
        preparePackage: (root: string, dependency: string) => {
          const directory = join(root, dependency);
          mkdirSync(directory);
          writeFileSync(join(directory, "index.js"), "export {};\n", "utf8");
          writeFileSync(
            join(directory, "package.json"),
            JSON.stringify({ name: dependency, version: "0.0.0" }),
            "utf8",
          );
          return pathToFileURL(join(directory, "index.js")).href;
        },
      },
    ];

    for (const dependency of ["marked", "typescript"])
      for (const testCase of cases) {
        const root = mkdtempSync(join(tmpdir(), "ut-tdd-pinned-dependency-invalid-"));
        const bootstrapPath = join(root, "pinned-dependencies.mjs");
        try {
          const lock = structuredClone(sourceLock);
          testCase.prepare?.(lock, dependency);
          const lockfilePath = join(root, "package-lock.json");
          if (!testCase.skipLock)
            writeFileSync(lockfilePath, testCase.lockText ?? JSON.stringify(lock), "utf8");
          const validPackageUrls = new Map<string, string>();
          for (const name of ["marked", "typescript"]) {
            const directory = join(root, `valid-${name}`);
            mkdirSync(directory);
            writeFileSync(join(directory, "index.js"), "export {};\n", "utf8");
            writeFileSync(
              join(directory, "package.json"),
              JSON.stringify({
                name,
                version: String(sourceLock.packages[`node_modules/${name}`]?.version),
              }),
              "utf8",
            );
            validPackageUrls.set(name, pathToFileURL(join(directory, "index.js")).href);
          }
          const resolvedPackage = testCase.preparePackage?.(
            root,
            dependency,
            String(sourceLock.packages[`node_modules/${dependency}`]?.version ?? "0.0.0"),
          );
          expect(
            () =>
              writePinnedNodeDependencyBootstrap({
                path: bootstrapPath,
                lockfilePath,
                resolveDependency: (specifier: string) => {
                  if (specifier !== dependency) {
                    const url = validPackageUrls.get(specifier);
                    if (!url) throw new Error(`no test package URL for ${specifier}`);
                    return url;
                  }
                  const url =
                    resolvedPackage ??
                    testCase.resolve?.(root, specifier) ??
                    validPackageUrls.get(specifier);
                  if (!url) throw new Error(`no test package URL for ${specifier}`);
                  return url;
                },
              }),
            `${dependency}: ${testCase.name}`,
          ).toThrow(PinnedNodeDependencyError);
          expect(
            existsSync(bootstrapPath),
            `${dependency}: ${testCase.name} writes no loader`,
          ).toBe(false);
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      }
  });

  it("CANDIDATE-U-RCODEMOD-092: resolves both pinned imports only through the isolated bootstrap", () => {
    const root = mkdtempSync(join(tmpdir(), "ut-tdd-restructure-pinned-imports-"));
    try {
      expect(existsSync(join(root, "node_modules"))).toBe(false);
      const bootstrapArgs = writePinnedNodeDependencyBootstrap({
        path: join(root, "pinned-dependencies.mjs"),
        lockfilePath: join(SNAPSHOT_ROOT, "package-lock.json"),
      });
      const dependencyProbe = [
        "const marked = await import('marked');",
        "const typescript = await import('typescript');",
        "console.log(JSON.stringify({",
        "  markedUrl: import.meta.resolve('marked'),",
        "  typescriptUrl: import.meta.resolve('typescript'),",
        "  markedParse: typeof marked.parse,",
        "  typescriptVersion: typescript.version ?? typescript.default?.version,",
        "}));",
      ].join("\n");
      const dependencyProbeCommand = spawnSync(
        process.execPath,
        [...bootstrapArgs, "--input-type=module", "-e", dependencyProbe],
        { cwd: root, env: process.env, encoding: "utf8", windowsHide: true },
      );
      expect(
        dependencyProbeCommand.status,
        dependencyProbeCommand.error?.message ?? dependencyProbeCommand.stderr,
      ).toBe(0);
      const dependencyProbeResult = JSON.parse(dependencyProbeCommand.stdout) as {
        markedUrl: string;
        typescriptUrl: string;
        markedParse: string;
        typescriptVersion: string;
      };
      expect(dependencyProbeResult).toMatchObject({
        markedUrl: import.meta.resolve("marked"),
        typescriptUrl: import.meta.resolve("typescript"),
        markedParse: "function",
        typescriptVersion: "5.9.3",
      });

      const cleanChildEnv = { ...process.env };
      delete cleanChildEnv.NODE_OPTIONS;
      delete cleanChildEnv.NODE_PATH;
      const withoutBootstrap = spawnSync(
        process.execPath,
        ["--input-type=module", "-e", dependencyProbe],
        { cwd: root, env: cleanChildEnv, encoding: "utf8", windowsHide: true },
      );
      expect(withoutBootstrap.status).not.toBe(0);
      expect(withoutBootstrap.stderr).toContain("ERR_MODULE_NOT_FOUND");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects a dependency lock mismatch before writing a Node bootstrap", () => {
    const root = mkdtempSync(join(tmpdir(), "ut-tdd-restructure-dependency-lock-"));
    try {
      const lock = JSON.parse(readFileSync(join(SNAPSHOT_ROOT, "package-lock.json"), "utf8")) as {
        packages?: Record<string, { dependencies?: Record<string, string>; version?: string }>;
      };
      const rootPackage = lock.packages?.[""];
      const markedPackage = lock.packages?.["node_modules/marked"];
      if (!rootPackage?.dependencies || !markedPackage)
        throw new Error("snapshot lockfile has no direct marked package entry");
      rootPackage.dependencies.marked = "0.0.0";
      markedPackage.version = "0.0.0";
      const lockfilePath = join(root, "package-lock.json");
      const bootstrapPath = join(root, "pinned-dependencies.mjs");
      writeFileSync(lockfilePath, `${JSON.stringify(lock, null, 2)}\n`, "utf8");

      expect(() =>
        writePinnedNodeDependencyBootstrap({ path: bootstrapPath, lockfilePath }),
      ).toThrow(/marked.*(?:lock|version)|(?:lock|version).*marked/i);
      expect(existsSync(bootstrapPath)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
