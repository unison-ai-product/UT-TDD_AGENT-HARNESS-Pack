import { resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import baseline from "./fixtures/hook-git-derived-baseline.json" with { type: "json" };
import {
  compareHookGitBaseline,
  type DerivedHookGitExemptions,
  deriveHookGitFileExemptions,
} from "./support/hook-git-derived-exemptions.ts";
import { extractHookGitInvocations, readHookGitEntries } from "./support/hook-git-entry-closure.ts";
import {
  compareHookGitExemptions,
  type HookGitFileExemption,
  hookGitReasonedExemptions,
} from "./support/hook-git-file-exemptions.ts";
import {
  type GitSiteExemption,
  hookReadOnlyGitPath,
  inspectHookGitInventory,
} from "./support/hook-git-inventory.ts";
import {
  directExecutableCorpus,
  nativeBindingCorpus,
  runnerReferenceCorpus,
} from "./support/hook-git-inventory-corpus.ts";
import { workspaceRead } from "./support/workspace-roots.ts";

const entryPath = "src/fixture-hook.ts";
const nativeModuleReason = "native process module outside the runner import";
const nativeBindingReason = "native process binding used outside the single runner launch";
const childProcessSpecifier = "node:child_process";

const settingsFor = (entry: string) => ({
  hooks: {
    Stop: [
      {
        hooks: [
          {
            type: "command",
            command: "node",
            args: [["$CLAUDE_PROJECT_DIR", entry].join("/")],
          },
        ],
      },
    ],
  },
});

function inspectFixture(
  sources: Record<string, string>,
  exemptions: readonly GitSiteExemption[] = [],
  fileExemptions: readonly HookGitFileExemption[] = [],
) {
  const invocations = extractHookGitInvocations(settingsFor(entryPath));
  const entries = [...new Set(invocations.map(({ entry }) => entry))];
  return inspectHookGitInventory(
    resolve("hgit-fixture"),
    entries,
    new Map(Object.entries(sources)),
    exemptions,
    fileExemptions,
  );
}

const runner = [
  'import { execFileSync } from "node:child_process";',
  "export function runHookReadOnlyGit(args: string[]) {",
  '  return execFileSync("git", args);',
  "}",
].join("\n");

const runnerImport = `import { runHookReadOnlyGit } from "./git/hook-read-only-git.ts";`;

describe("hook Git launch inventory", () => {
  let entries: string[] = [];
  let inventory: ReturnType<typeof inspectHookGitInventory> = {
    findings: [],
    exemptionCount: 0,
    processExecPathCount: 0,
  };
  let derived: DerivedHookGitExemptions = {
    exemptions: [],
    directGitSites: 0,
    baseline: {},
    findings: [],
  };

  beforeAll(() => {
    const root = workspaceRead({
      id: "HGIT-004",
      mode: "head_snapshot",
      reason: "Inspect hook entries extracted from the committed Claude settings.",
    });
    entries = readHookGitEntries(root);
    derived = deriveHookGitFileExemptions(root, entries, undefined, hookGitReasonedExemptions);
    inventory = inspectHookGitInventory(root, entries, undefined, [], derived.exemptions);
  }, 60_000);

  it("derives the actual hook entry set and leaves no unused exemptions", () => {
    expect(entries.length).toBeGreaterThan(0);
    expect(inventory.exemptionCount).toBe(derived.exemptions.length);
    expect(derived.findings).toEqual([]);
    expect(compareHookGitBaseline(derived, baseline)).toEqual([]);
    expect(
      inventory.findings.filter((finding) =>
        ["unused site exemption", "unused file exemption"].includes(finding.reason),
      ),
    ).toEqual([]);
  });

  it("CANDIDATE-U-HGIT-004: hook Git reads use the common runner", () => {
    expect(inventory.findings).toEqual([]);
  });
});

describe("HGIT-004 rule 3: static deny-by-default corpus", () => {
  it("allows only the canonical unaliased named import and direct callee call", () => {
    const result = inspectFixture({
      [entryPath]: `${runnerImport}\nhook.action(() => runHookReadOnlyGit(["status"]));`,
      [hookReadOnlyGitPath]: runner,
    });
    expect(result).toEqual({ findings: [], exemptionCount: 0, processExecPathCount: 0 });
  });

  it("requires the runner's one native import to have exactly one Git launch", () => {
    const noLaunch = [
      'import { execFileSync } from "node:child_process";',
      "export function runHookReadOnlyGit(args: string[]) { return args; }",
    ].join("\n");
    const missing = inspectFixture({
      [entryPath]: `${runnerImport}\nrunHookReadOnlyGit(["status"]);`,
      [hookReadOnlyGitPath]: noLaunch,
    });
    expect(missing.findings).toContainEqual({
      path: hookReadOnlyGitPath,
      line: 1,
      symbol: "execFileSync",
      reason: "runner import has no matching Git launch",
    });

    const extraLaunch = runner.replace(
      '  return execFileSync("git", args);',
      '  execFileSync("git", args);\n  return execFileSync("git", args);',
    );
    const multiple = inspectFixture({
      [entryPath]: `${runnerImport}\nrunHookReadOnlyGit(["status"]);`,
      [hookReadOnlyGitPath]: extraLaunch,
    });
    expect(multiple.findings).toContainEqual({
      path: hookReadOnlyGitPath,
      line: 4,
      symbol: "execFileSync:git",
      reason: nativeBindingReason,
      category: "git",
    });
  });

  it("denies aliases, indirect uses, member calls, and unbound runner names", () => {
    for (const fixture of runnerReferenceCorpus()) {
      const result = inspectFixture({
        [entryPath]: fixture.source,
        [hookReadOnlyGitPath]: runner,
      });
      expect(result.findings, fixture.name).toContainEqual({
        path: entryPath,
        line: fixture.line,
        symbol: fixture.symbol,
        reason: fixture.reason,
      });
    }
  });

  it("denies every native child_process binding outside the runner module", () => {
    for (const fixture of nativeBindingCorpus()) {
      const result = inspectFixture({ [entryPath]: fixture.source });
      expect(result.findings, fixture.name).toContainEqual({
        path: entryPath,
        line: fixture.line,
        symbol: fixture.symbol,
        reason: fixture.reason,
        ...(fixture.category && { category: fixture.category }),
      });
    }
  });

  it("allows only literal non-Git non-shell named direct child-process calls", () => {
    const { allowed, rejected } = directExecutableCorpus();
    for (const source of allowed) {
      expect(inspectFixture({ [entryPath]: source }).findings, source).toEqual([]);
    }

    for (const fixture of rejected) {
      const result = inspectFixture({ [entryPath]: fixture.source });
      expect(result.findings, fixture.name).toContainEqual({
        path: entryPath,
        line: fixture.line,
        symbol: fixture.symbol,
        reason: nativeBindingReason,
        category: fixture.category,
      });
      expect(result.processExecPathCount).toBe(
        fixture.name === "process.execPath default-denial" ? 1 : 0,
      );
    }

    const aliased = inspectFixture({
      [entryPath]: [
        'import { execFileSync as run } from "node:child_process";',
        'run("gh", ["--version"]);',
      ].join("\n"),
    });
    expect(aliased.findings.some((finding) => finding.reason === nativeModuleReason)).toBe(true);
  });

  it("scans all files reachable from the hook settings entry without flow analysis", () => {
    const dependency = "src/runtime/initializer.ts";
    const result = inspectFixture({
      [entryPath]: ['import { warmup } from "./runtime/initializer.ts";', "warmup();"].join("\n"),
      [dependency]: [
        'import { execFileSync } from "node:child_process";',
        'function dormant() { execFileSync("git", ["status"]); }',
        'export function warmup() { execFileSync("git", ["add", "p"]); }',
      ].join("\n"),
    });
    expect(result.findings).toContainEqual({
      path: dependency,
      line: 1,
      symbol: childProcessSpecifier,
      reason: nativeModuleReason,
    });
    for (const line of [2, 3]) {
      expect(result.findings).toContainEqual({
        path: dependency,
        line,
        symbol: "execFileSync:git",
        reason: nativeBindingReason,
        category: "git",
      });
    }
  });

  it("denies nonliteral import and require loads in the settings-derived closure", () => {
    const sources = {
      [entryPath]: ["const path = getPath();", "import(path);", "require(path);"].join("\n"),
    };
    const result = inspectFixture(sources);
    expect(result.findings).toContainEqual({
      path: entryPath,
      line: 2,
      symbol: "import",
      reason: "nonliteral module load",
    });
    expect(result.findings).toContainEqual({
      path: entryPath,
      line: 3,
      symbol: "require",
      reason: "nonliteral module load",
    });
  });

  it("limits a file exemption to inactive literal Git sites and flags a runtime contradiction", () => {
    const file = {
      path: entryPath,
      keepActiveLines: [3],
      reason: "fixture outside hook",
      issue: 2079,
    };
    const sources = new Map([
      [
        entryPath,
        [
          'import { execFileSync } from "node:child_process";',
          'execFileSync("git", ["log"]);',
          'execFileSync("git", ["status"]);',
          'execFileSync("pwsh", []);',
        ].join("\n"),
      ],
    ]);
    const catalog = [file, { ...file, path: "src/unused.ts" }];
    const result = inspectHookGitInventory(
      resolve("hgit-fixture"),
      [entryPath],
      sources,
      [],
      catalog,
    );
    expect(result.exemptionCount).toBe(1);
    expect(result.findings.map(({ line, symbol }) => [line, symbol])).toEqual([
      [1, "node:child_process"],
      [3, "execFileSync:git"],
      [4, "execFileSync:pwsh"],
      [1, "git"],
    ]);
    const inactive = { path: entryPath, line: 2 };
    const active = { path: entryPath, line: 3 };
    expect(compareHookGitExemptions([{ site: active }], catalog)).toEqual([]);
    expect(
      compareHookGitExemptions([{ site: inactive }, { site: null }], catalog).map(
        ({ site }) => site,
      ),
    ).toEqual([inactive, null]);
  });

  it("reports unused exemptions and applies a used exemption only to its exact site", () => {
    const source = 'process.getBuiltinModule("node:child_process");';
    const matching: GitSiteExemption = {
      path: entryPath,
      line: 1,
      symbol: "getBuiltinModule",
      reason: "temporary fixture exemption",
      issue: 1909,
    };
    const used = inspectFixture({ [entryPath]: source }, [matching]);
    expect(used.exemptionCount).toBe(1);
    expect(used.findings).toEqual([
      {
        path: entryPath,
        line: 1,
        symbol: childProcessSpecifier,
        reason: nativeModuleReason,
      },
    ]);

    const unused = inspectFixture({ [entryPath]: "const allowed = true;" }, [
      { ...matching, line: 99 },
    ]);
    expect(unused.exemptionCount).toBe(0);
    expect(unused.findings).toEqual([
      {
        path: entryPath,
        line: 99,
        symbol: "getBuiltinModule",
        reason: "unused site exemption",
      },
    ]);
  });

  it("spends each off-path symbol exemption once", () => {
    const source = [
      'import { execFileSync } from "node:child_process";',
      'execFileSync("git", ["status"]);',
      'execFileSync("git", ["log"]);',
    ].join("\n");
    const result = inspectFixture(
      { [entryPath]: source },
      [],
      [
        {
          path: entryPath,
          keepActiveLines: [],
          offPathSymbols: ["binding:node:child_process", "git:execFileSync:git"],
          allowLiteralGit: false,
          reason: "fixture outside hook",
          issue: 2079,
        },
      ],
    );

    expect(result.findings).toEqual([
      {
        path: entryPath,
        line: 3,
        symbol: "execFileSync:git",
        reason: nativeBindingReason,
        category: "git",
      },
    ]);
  });

  it("reports an unused off-path symbol exemption", () => {
    const result = inspectFixture(
      { [entryPath]: "const allowed = true;" },
      [],
      [
        {
          path: entryPath,
          keepActiveLines: [],
          offPathSymbols: ["binding:node:child_process"],
          reason: "fixture outside hook",
          issue: 2079,
        },
      ],
    );

    expect(result.findings).toEqual([
      { path: entryPath, line: 1, symbol: "git", reason: "unused file exemption" },
      {
        path: entryPath,
        line: 1,
        symbol: "binding:node:child_process",
        reason: "unused file exemption symbol",
      },
    ]);
  });

  it("keeps observed Git call sites active in a file exemption", () => {
    const source = [
      'import { execFileSync } from "node:child_process";',
      'execFileSync("git", ["log"]);',
      'execFileSync("git", ["status"]);',
    ].join("\n");
    const result = inspectFixture(
      { [entryPath]: source },
      [],
      [
        {
          path: entryPath,
          keepActiveLines: [3],
          offPathSymbols: ["binding:node:child_process"],
          reason: "fixture outside hook",
          issue: 2079,
        },
      ],
    );

    expect(result.findings).toEqual([
      {
        path: entryPath,
        line: 3,
        symbol: "execFileSync:git",
        reason: nativeBindingReason,
        category: "git",
      },
    ]);
  });

  it("leaves literal Git findings when a file exemption disallows them", () => {
    const result = inspectFixture(
      {
        [entryPath]: [
          'import { execFileSync } from "node:child_process";',
          'execFileSync("git", ["status"]);',
        ].join("\n"),
      },
      [],
      [
        {
          path: entryPath,
          keepActiveLines: [],
          allowLiteralGit: false,
          offPathSymbols: ["binding:node:child_process"],
          reason: "fixture outside hook",
          issue: 2079,
        },
      ],
    );

    expect(result.findings).toEqual([
      {
        path: entryPath,
        line: 2,
        symbol: "execFileSync:git",
        reason: nativeBindingReason,
        category: "git",
      },
    ]);
  });
});
