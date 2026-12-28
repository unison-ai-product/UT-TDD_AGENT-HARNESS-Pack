import ts from "typescript";

export type RepositoryReadMode = "head_snapshot" | "isolated_fixture";
export interface RepositoryReadContract {
  mode?: RepositoryReadMode;
  calls?: number;
  mode_calls?: Partial<Record<RepositoryReadMode, number>>;
  reason: string;
}

// 台帳 (#2283): sourceから導出できない情報 (固有の理由・件数の限定・mode混在の根拠) を持つ行だけを置く。
// 単一modeの定型read (isolated_fixture / head_snapshot) は性質検査が導出するため登録しない。
const repositoryReadContracts: Record<string, RepositoryReadContract> = {};

repositoryReadContracts["dev/tests/impl-plan-trace.test.ts"] = {
  // #2876: 写した設計文書の存在確認は解決した design root で行うため、静的 path の isolated read は無い。
  mode_calls: { head_snapshot: 1 },
  reason:
    "the immutable HEAD supplies the real trace input and copied design bytes for the isolated mutation fixture",
};

repositoryReadContracts["dev/tests/doc-split-integration.test.ts"] = {
  // #2868: 実 repo の baseline は placed() が返す実在の path で読むため、静的 path の isolated read は 1 件になる。
  // 読む先は execution snapshot のまま、書き込みは temporary repository だけで変わらない。
  mode_calls: { head_snapshot: 1, isolated_fixture: 1 },
  reason:
    "doc-split candidate 020/021 inspect the execution snapshot baseline and use temporary repositories for append and CLI state checks",
};

repositoryReadContracts["dev/tests/code-size-integration.test.ts"] = {
  // #2868: 実 repo の baseline は placed() が返す実在の path で読むため、静的 path の isolated read は 1 件になる。
  // 読む先は execution snapshot のまま、書き込みは temporary repository だけで変わらない。
  mode_calls: { head_snapshot: 1, isolated_fixture: 1 },
  reason:
    "code-size candidate 016/017 inspect the execution snapshot baseline and use temporary repositories for append and CLI state checks",
};

repositoryReadContracts["dev/tests/privacy-scan-integration.test.ts"] = {
  mode_calls: { isolated_fixture: 5 },
  reason:
    "privacy-scan candidate 015/016 inspect the execution snapshot and its workflows and use temporary repositories for CLI and distribution checks",
};

repositoryReadContracts["dev/tests/restructure-upgrade-acceptance.test.ts"] = {
  mode_calls: { head_snapshot: 1 },
  reason:
    "restructure upgrade acceptance (#2421) reads the execution snapshot script only; the upgrade and rollback runs use temporary consumer roots",
};

repositoryReadContracts["dev/tests/restructure-codemod-report-aggregation-red.test.ts"] = {
  mode_calls: { head_snapshot: 1 },
  reason:
    "Issue #2237 report aggregation reads the codemod entrypoint from the detached HEAD snapshot and runs it only in isolated Git fixtures",
};

repositoryReadContracts["dev/tests/privacy-scan-distribution.test.ts"] = {
  mode_calls: { isolated_fixture: 1 },
  reason:
    "privacy-scan candidate 014/018 copy the clean Pack artifact set of the execution snapshot into temporary roots",
};

repositoryReadContracts["dev/tests/design-root.test.ts"] = {
  mode: "head_snapshot",
  calls: 3,
  reason:
    "missing consumer roots preserve the immutable HEAD gate definition fallback bytes; V-model roots and catalog rows resolve in HEAD (CANDIDATE-U-VROOT-004/009)",
};

repositoryReadContracts["dev/tests/disposition/projection.test.ts"] = {
  mode_calls: { head_snapshot: 1 },
  reason:
    "disposition projection reads canonical authoring docs from immutable HEAD and uses isolated Git fixtures",
};

// PLAN-L7-461: doctor envelope の consumer は detached HEAD snapshot の観測面を検証する。
repositoryReadContracts["dev/tests/support/doctor-envelope.ts"] = {
  mode: "head_snapshot",
  calls: 1,
  reason: "doctor envelope consumer compares the CI measurement against the detached HEAD surface",
};
repositoryReadContracts["dev/tests/doctor-result-file.test.ts"] = {
  mode: "head_snapshot",
  calls: 4,
  reason:
    "doctor envelope oracles build fixtures and measured writer inputs from the detached HEAD observation surface",
};
repositoryReadContracts["dev/tests/windows-ci-single-snapshot.test.ts"] = {
  mode_calls: { isolated_fixture: 2 },
  reason:
    "workflow oracle reads package.json scripts and .github/workflows/harness-check.yml from the writable execution fixture",
};

repositoryReadContracts["dev/tests/doctor.test.ts"] = {
  mode_calls: { head_snapshot: 18, isolated_fixture: 7 },
  reason: "doctor aggregate test exercises both detached HEAD and execution fixture",
};

repositoryReadContracts["dev/tests/resource-kernel-pair-mapping.test.ts"] = {
  mode_calls: { head_snapshot: 1 },
  reason:
    "Resource Kernel pair mapping reads immutable L5/L8 source docs from headSnapshotRoot; planless fixture access uses the shared workspace-roots wrapper",
};
repositoryReadContracts["dev/tests/resource-kernel-fixture-manifest.test.ts"] = {
  mode_calls: { head_snapshot: 1 },
  reason:
    "Resource Kernel fixture manifest reads immutable source docs from headSnapshotRoot; planless fixture access uses the shared workspace-roots wrapper",
};

repositoryReadContracts["dev/tests/workspace-roots.test.ts"] = {
  mode_calls: { isolated_fixture: 1 },
  reason: "root capability test exercises the writable execution fixture",
};
repositoryReadContracts["dev/tests/claude-wake-generation-upgrade.test.ts"] = {
  mode_calls: { isolated_fixture: 2 },
  reason: "rolling-upgrade oracles read immutable captures from the detached execution fixture",
};
repositoryReadContracts["dev/tests/setup-bun-readiness.test.ts"] = {
  mode_calls: { isolated_fixture: 1 },
  reason:
    "Pack readiness runs against a copied clean-consumer fixture rather than the source worktree",
};
repositoryReadContracts["dev/tests/support/workspace-roots.ts"] = {
  mode_calls: { head_snapshot: 1, isolated_fixture: 1 },
  reason: "root capability implementation validates both provenance modes",
};
repositoryReadContracts["dev/tests/support/restructure-independent-check-red-helpers.ts"] = {
  mode_calls: { head_snapshot: 1 },
  reason:
    "Candidate Red loads checker source from immutable HEAD while the child reads Git objects from its isolated fixture cwd",
};
repositoryReadContracts["dev/tests/support/pack-consumer-runtime.ts"] = {
  mode_calls: { head_snapshot: 1, isolated_fixture: 1 },
  reason:
    "clean Pack/provider parity fixture materializes and seals inputs only from the detached execution snapshot before deleting the Pack checkout",
};
repositoryReadContracts["dev/tests/pack-consumer-runtime-release.test.ts"] = {
  mode: "isolated_fixture",
  calls: 1,
  reason:
    "clean Pack producer fixture copies tracked assets into a temporary Git repository and installer CLI runs only from the detached execution snapshot",
};
repositoryReadContracts["dev/tests/release-consumer-vmodel-template.test.ts"] = {
  mode: "isolated_fixture",
  calls: 1,
  reason:
    "consumer template bundle oracle compares emitted bytes to the source template assets while the CLI writes only into a temporary consumer root",
};
repositoryReadContracts["dev/tests/design-protection.test.ts"] = {
  mode: "isolated_fixture",
  calls: 1,
  reason:
    "design-protection unit oracles resolve subject and CLI paths from the writable execution snapshot",
};
repositoryReadContracts["dev/tests/design-protection-repository-contract.test.ts"] = {
  mode: "isolated_fixture",
  calls: 1,
  reason:
    "design-protection repository-contract oracles resolve subject and repository paths from the writable execution snapshot",
};
repositoryReadContracts["dev/tests/design-protection-restructure-041-red.test.ts"] = {
  mode_calls: { head_snapshot: 1 },
  reason: "restructure pin oracle compares the detached HEAD L6 pin table and production literal",
};
repositoryReadContracts["dev/tests/upstream-schedule-reader.test.ts"] = {
  mode: "head_snapshot",
  calls: 1,
  reason:
    "upstream-schedule reader oracles seed isolated filesystem fixtures from the immutable L3 topic",
};
repositoryReadContracts["dev/tests/state-channel-consolidation.test.ts"] = {
  mode_calls: { isolated_fixture: 1 },
  reason:
    "state-channel migration oracles read the exact execution snapshot and write only to isolated repositories",
};
repositoryReadContracts["dev/tests/windows-hide-default.test.ts"] = {
  mode_calls: { isolated_fixture: 1 },
  reason:
    "windows-hide doctor and Pack checks inspect the writable execution snapshot and isolated fixture roots",
};

repositoryReadContracts["dev/tests/bun-debt-registry.test.ts"] = {
  mode_calls: { head_snapshot: 1 },
  reason:
    "the bun debt registry oracle reads the real allowlist from the HEAD snapshot and builds the single bundle in the inherited execution root that carries node_modules",
};

export const REPOSITORY_READ_CONTRACTS: Readonly<Record<string, RepositoryReadContract>> =
  repositoryReadContracts;

export function isProcessReference(node: ts.Expression): boolean {
  if (ts.isIdentifier(node) && node.text === "process") return true;
  if (
    ts.isPropertyAccessExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === "globalThis" &&
    node.name.text === "process"
  )
    return true;
  return (
    ts.isCallExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === "require" &&
    node.arguments.length === 1 &&
    ts.isStringLiteralLike(node.arguments[0]) &&
    ["process", "node:process"].includes(node.arguments[0].text)
  );
}

export const REPOSITORY_READ_APIS = new Set([
  "access",
  "accessSync",
  "existsSync",
  "file",
  "lstat",
  "lstatSync",
  "readFile",
  "readFileSync",
  "readdir",
  "readdirSync",
  "stat",
  "statSync",
]);
export const REPOSITORY_WRITE_APIS = new Set([
  "appendFile",
  "appendFileSync",
  "chmod",
  "chmodSync",
  "chown",
  "chownSync",
  "createWriteStream",
  "cp",
  "cpSync",
  "copyFile",
  "copyFileSync",
  "lchmod",
  "lchmodSync",
  "lchown",
  "lchownSync",
  "link",
  "linkSync",
  "lutimes",
  "lutimesSync",
  "mkdir",
  "mkdirSync",
  "mkdtemp",
  "mkdtempSync",
  "open",
  "openSync",
  "rename",
  "renameSync",
  "rm",
  "rmSync",
  "symlink",
  "symlinkSync",
  "truncate",
  "truncateSync",
  "unlink",
  "unlinkSync",
  "utimes",
  "utimesSync",
  "writeFile",
  "writeFileSync",
]);
export const MUTATION_TARGET_ARGS: Readonly<Record<string, readonly number[]>> = {
  "Bun.write": [0],
  appendFile: [0],
  appendFileSync: [0],
  chmod: [0],
  chmodSync: [0],
  chown: [0],
  chownSync: [0],
  createWriteStream: [0],
  cp: [1],
  cpSync: [1],
  copyFile: [1],
  copyFileSync: [1],
  lchmod: [0],
  lchmodSync: [0],
  lchown: [0],
  lchownSync: [0],
  link: [1],
  linkSync: [1],
  lutimes: [0],
  lutimesSync: [0],
  mkdir: [0],
  mkdirSync: [0],
  mkdtemp: [0],
  mkdtempSync: [0],
  rename: [0, 1],
  renameSync: [0, 1],
  rm: [0],
  rmSync: [0],
  truncate: [0],
  truncateSync: [0],
  symlink: [1],
  symlinkSync: [1],
  unlink: [0],
  unlinkSync: [0],
  utimes: [0],
  utimesSync: [0],
  writeFile: [0],
  writeFileSync: [0],
};
// #2237: 移動後の新配置 (dev/・product/) も repository read として数える。
const REPOSITORY_PATH =
  /^(?:\.?(?:\/|\\))?(?:\.claude|\.codex|\.github|\.ut-tdd|dev|docs|product|scripts|skills|src|tests)(?:\/|\\)|^(?:AGENTS\.md|CLAUDE\.md|package\.json|tsconfig\.json|vitest\.config\.ts)$/;

export function staticPath(
  node: ts.Expression,
  paths: ReadonlyMap<string, string> = new Map(),
): string | null {
  if (ts.isStringLiteralLike(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isIdentifier(node)) return paths.get(node.text) ?? null;
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = staticPath(node.left, paths);
    const right = staticPath(node.right, paths);
    return left !== null && right !== null ? left + right : null;
  }
  if (
    ts.isCallExpression(node) &&
    ((ts.isIdentifier(node.expression) && ["join", "resolve"].includes(node.expression.text)) ||
      (ts.isPropertyAccessExpression(node.expression) &&
        ["join", "resolve"].includes(node.expression.name.text)))
  ) {
    const parts = node.arguments.map((argument) => staticPath(argument, paths));
    return parts.every((part): part is string => part !== null) ? parts.join("/") : null;
  }
  return null;
}

export function memberName(node: ts.Expression): string | null {
  if (ts.isIdentifier(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression))
    return node.argumentExpression.text;
  return null;
}

export function writeApiName(
  node: ts.CallExpression,
  aliases: ReadonlyMap<string, string>,
): string | null {
  const rawName = memberName(node.expression);
  const alias = rawName ? (aliases.get(rawName) ?? rawName) : null;
  if (alias && REPOSITORY_WRITE_APIS.has(alias)) return alias;
  if (
    ts.isPropertyAccessExpression(node.expression) &&
    ts.isIdentifier(node.expression.expression) &&
    node.expression.expression.text === "Bun" &&
    node.expression.name.text === "write"
  )
    return "Bun.write";
  return null;
}

export function isWriteCapableOpen(node: ts.CallExpression, name: string): boolean {
  if (name === "createWriteStream") return true;
  if (name !== "open" && name !== "openSync") return false;
  const flag = node.arguments[1];
  if (!flag || !ts.isStringLiteralLike(flag)) return true;
  return /[wa+]/.test(flag.text);
}

export function isDirectRepositoryRead(
  node: ts.CallExpression,
  aliases: ReadonlyMap<string, string>,
  paths: ReadonlyMap<string, string>,
): boolean {
  const rawName = memberName(node.expression);
  const name = rawName ? (aliases.get(rawName) ?? rawName) : null;
  const target = node.arguments[0] ? staticPath(node.arguments[0], paths) : null;
  return Boolean(name && REPOSITORY_READ_APIS.has(name) && target && REPOSITORY_PATH.test(target));
}
