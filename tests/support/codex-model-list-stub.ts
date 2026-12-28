import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cacheJson, LIST_A, listJson } from "./codex-model-fixture.ts";

/**
 * 実 CLI を起動する test の fake `codex` に、`debug models` への応答を足す (Issue #2939)。
 * `win` / `sh` を script の先頭に置き、`env` を子 process に渡す。解決結果は `gpt-6.2-sol` などになる。
 */
export function codexModelListStub(dir: string): {
  readonly env: { readonly CODEX_HOME: string };
  readonly win: string;
  readonly sh: string;
} {
  const codexHome = join(dir, "codex-home");
  const listPath = join(codexHome, "list.json");
  mkdirSync(codexHome, { recursive: true });
  writeFileSync(join(codexHome, "models_cache.json"), cacheJson(LIST_A, new Date()), "utf8");
  writeFileSync(listPath, listJson(LIST_A), "utf8");
  return {
    env: { CODEX_HOME: codexHome },
    win: `if "%~1"=="debug" (type "${listPath}" & exit /b 0)`,
    sh: `if [ "$1" = "debug" ]; then cat '${listPath}'; exit 0; fi`,
  };
}
