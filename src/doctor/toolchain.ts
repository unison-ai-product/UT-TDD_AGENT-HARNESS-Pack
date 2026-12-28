import { statSync } from "node:fs";
import { join } from "node:path";
import { satisfies } from "semver";
import { readArtifactProfile } from "../git/harness-source-checkout.ts";
import type { LintResult } from "../lint/lint-result.ts";
import {
  analyzeToolchainPin,
  loadToolchainPinDocs,
  NODE_TOOLCHAIN_POLICY,
  toolchainPinMessages,
} from "../lint/toolchain-pin.ts";

export function checkToolchainPin(repoRoot: string): LintResult {
  const result = analyzeToolchainPin(loadToolchainPinDocs(repoRoot));
  return { ok: result.ok, messages: toolchainPinMessages(result) };
}

/** `repoRoot` 直下に `src/` も `package.json` も無い (存在だけを見て、中身は見ない)。 */
function isPreImplementation(repoRoot: string): boolean {
  const stat = (name: string) => statSync(join(repoRoot, name), { throwIfNoEntry: false });
  return !stat("src")?.isDirectory() && !stat("package.json")?.isFile();
}

/**
 * profile `consumer-toolchain` の toolchain 検査。契約: consumer-design-phase-doctor.md §4。
 * 本体と Pack の checkout は従来の固定を、導入先は動いている Node の対応範囲だけを見る。
 */
export function checkConsumerToolchain(
  repoRoot: string,
  nodeVersion: string = process.versions.node,
): LintResult {
  if (["source", "pack"].includes(String(readArtifactProfile(repoRoot))))
    return checkToolchainPin(repoRoot);
  if (isPreImplementation(repoRoot))
    return { ok: true, messages: ["toolchain-pin - not-applicable (実装前)"] };
  const range = `^${NODE_TOOLCHAIN_POLICY.nodeVersion}`;
  const ok = satisfies(nodeVersion, range);
  return {
    ok,
    messages: [
      ok
        ? `toolchain-pin - OK (node=${nodeVersion}; supported=${range})`
        : `toolchain-pin - violation: node ${nodeVersion} は対応範囲 ${range} の外です。範囲内の Node で実行してください`,
    ],
  };
}
