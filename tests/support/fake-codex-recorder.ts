import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { codexModelListStub } from "./codex-model-list-stub.ts";

/** 引数・stdin・環境を cwd の file に残す fake codex。 */
export function writeFakeCodex(binDir: string): string {
  mkdirSync(binDir, { recursive: true });
  const legacyEnvPrefix = ["HE", "LIX"].join("");
  const rawEnv = [legacyEnvPrefix, "ALLOW", "RAW", "CODEX"].join("_");
  const reasonEnv = [legacyEnvPrefix, "RAW", "CODEX", "REASON"].join("_");
  if (process.platform === "win32") {
    const path = join(binDir, "codex.cmd");
    writeFileSync(
      path,
      `@echo off\r\n${codexModelListStub(binDir).win}\r\necho %* > codex-called.txt\r\nfindstr "^" > codex-stdin.txt\r\n(echo raw=%${rawEnv}%)> codex-env.txt\r\n(echo reason=%${reasonEnv}%)>> codex-env.txt\r\nexit /b 0\r\n`,
    );
    return path;
  }
  const path = join(binDir, "codex");
  writeFileSync(
    path,
    `#!/bin/sh\n${codexModelListStub(binDir).sh}\necho "$@" > codex-called.txt\ncat > codex-stdin.txt\nprintf "raw=%s\\nreason=%s\\n" "$${rawEnv}" "$${reasonEnv}" > codex-env.txt\nexit 0\n`,
  );
  chmodSync(path, 0o755);
  return path;
}
