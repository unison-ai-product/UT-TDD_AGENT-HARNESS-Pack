import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  codexModelRecordRoot,
  createCodexModelRecordStore,
} from "../../src/runtime/codex-model/record-store.ts";

/**
 * Codex の spawn は系列の最新だけを通す (#2939)。実 Codex を呼ばないよう home を分け、
 * GUI の記録に luna の最新を置く。戻り値は子 process に渡す home。
 */
export function seedLunaSpawnRecord(repo: string): { HOME: string; USERPROFILE: string } {
  const home = join(repo, ".ut-tdd", "fixture-home");
  mkdirSync(home, { recursive: true });
  const at = new Date().toISOString();
  createCodexModelRecordStore(codexModelRecordRoot(repo), "gui").write("luna", {
    model: "gpt-6-luna",
    retirementAt: null,
    fetchedAt: at,
    resolvedAt: at,
  });
  return { HOME: home, USERPROFILE: home };
}
