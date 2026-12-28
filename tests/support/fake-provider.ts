import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { codexModelListStub } from "./codex-model-list-stub.ts";

/** 起動引数と環境を file に残す fake の provider CLI。 */
export function writeFakeProvider(binDir: string, name: "codex" | "claude"): string {
  const legacyEnvPrefix = ["HE", "LIX"].join("");
  const rawEnv = [legacyEnvPrefix, "ALLOW", "RAW", name.toUpperCase()].join("_");
  const reasonEnv = [legacyEnvPrefix, "RAW", name.toUpperCase(), "REASON"].join("_");
  if (process.platform === "win32") {
    const path = join(binDir, `${name}.cmd`);
    writeFileSync(
      path,
      [
        "@echo off",
        ...(name === "codex" ? [codexModelListStub(binDir).win] : []),
        `echo noisy-${name}`,
        'set "OUTPUT_DIR=%CD%"',
        'if defined UT_TDD_TEST_PROVIDER_OUTPUT_DIR set "OUTPUT_DIR=%UT_TDD_TEST_PROVIDER_OUTPUT_DIR%"',
        `echo raw=%${rawEnv}% > "%OUTPUT_DIR%\\${name}-env.txt"`,
        `echo reason=%${reasonEnv}% >> "%OUTPUT_DIR%\\${name}-env.txt"`,
        `echo effort=%CLAUDE_CODE_EFFORT_LEVEL% >> "%OUTPUT_DIR%\\${name}-env.txt"`,
        `echo args=%* >> "%OUTPUT_DIR%\\${name}-env.txt"`,
        "exit /b 0",
        "",
      ].join("\r\n"),
    );
    return path;
  }
  const path = join(binDir, name);
  writeFileSync(
    path,
    [
      "#!/bin/sh",
      ...(name === "codex" ? [codexModelListStub(binDir).sh] : []),
      `echo noisy-${name}`,
      ['output_dir="$', '{UT_TDD_TEST_PROVIDER_OUTPUT_DIR:-$PWD}"'].join(""),
      `printf "raw=%s\\nreason=%s\\neffort=%s\\nargs=%s\\n" "$${rawEnv}" "$${reasonEnv}" "$CLAUDE_CODE_EFFORT_LEVEL" "$*" > "$output_dir/${name}-env.txt"`,
      "exit 0",
      "",
    ].join("\n"),
  );
  chmodSync(path, 0o755);
  return path;
}
