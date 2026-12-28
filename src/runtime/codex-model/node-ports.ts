/**
 * Codex の一覧の取得 (Issue #2939)。
 * 契約: dev/docs/design/harness/L6-function-design/codex-model-series-resolution.md §4.2、
 *       dev/docs/design/harness/L6-function-design/codex-gui-lane-model-currency.md §5.3
 */
import { buildProviderInvocation, type ProviderInvocation } from "../adapter.ts";
import {
  CODEX_LIST_ARGS,
  codexHomeOf,
  fetchCodexModelListWith,
  guiListInvocation,
  resolveGuiCodexCommand,
} from "./gui-engine.ts";
import {
  type CodexModelRoute,
  codexModelRecordRoot,
  createCodexModelRecordStore,
} from "./record-store.ts";
import type { CodexModelListOutput, CodexModelPorts } from "./resolution.ts";

export { codexHomeOf, resolveGuiCodexCommand };

export const CODEX_CLI_LIST_TIMEOUT_MS = 30_000;
export interface FetchCodexModelListInput {
  readonly route: CodexModelRoute;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
}

function listInvocation(input: FetchCodexModelListInput): ProviderInvocation | undefined {
  if (input.route === "gui") return guiListInvocation(input.env);
  return buildProviderInvocation({
    provider: "codex",
    command: "codex",
    args: [...CODEX_LIST_ARGS],
    opts: { env: input.env },
  });
}

/** その経路の engine で一覧を 1 回取得する。取れなければ undefined (例外を出さない)。 */
export function fetchCodexModelList(
  input: FetchCodexModelListInput,
): CodexModelListOutput | undefined {
  return fetchCodexModelListWith(() => listInvocation(input), input);
}

/** CLI の経路の本番 port。 */
export function nodeCodexCliModelPorts(repoRoot: string): CodexModelPorts {
  const store = createCodexModelRecordStore(codexModelRecordRoot(repoRoot), "cli");
  return {
    fetchList: () =>
      fetchCodexModelList({
        route: "cli",
        env: process.env,
        timeoutMs: CODEX_CLI_LIST_TIMEOUT_MS,
      }),
    readRecord: store.read,
    writeRecord: store.write,
    now: () => new Date(),
  };
}
