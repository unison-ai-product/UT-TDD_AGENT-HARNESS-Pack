/**
 * `memory retire` の GitHub 照会 (memory.md §4.2)。照会に失敗したら、すべて `unknown` として返す。
 * memory から `src/github/` を import すると module が循環するので、CLI が作って注入する。
 */
import { execFileSync } from "node:child_process";
import { GH_COMMAND_TIMEOUT_MS, ghCommandEnv } from "../github/gh-command.ts";
import type { GitHubStatusResolver, MemoryEpisodeState } from "../memory/episode-classification.ts";
import { parseBoundGitHubUrl } from "../memory/parse-bound-git-hub-url.ts";

/** PR と issue は番号を共有し、REST の issues 一覧は両方を返す。 */
function listStatesWithGh(repositoryIdentity: string): string {
  return execFileSync(
    "gh",
    [
      "api",
      "--paginate",
      `repos/${repositoryIdentity}/issues?state=all&per_page=100`,
      "--jq",
      '.[] | "\\(.number) \\(.state)"',
    ],
    {
      encoding: "utf8",
      windowsHide: true,
      timeout: GH_COMMAND_TIMEOUT_MS,
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
      env: ghCommandEnv(process.env),
    },
  );
}

/** 対象が数千件でも照会を 1 回で済ませるため、最初の呼び出しで全番号の状態を取る。 */
export function createGitHubStatusResolver(
  repositoryIdentity: string,
  listStates: (repositoryIdentity: string) => string = listStatesWithGh,
): GitHubStatusResolver {
  let states: Map<number, MemoryEpisodeState> | null = null;
  const load = (): Map<number, MemoryEpisodeState> => {
    const loaded = new Map<number, MemoryEpisodeState>();
    try {
      for (const line of listStates(repositoryIdentity).split(/\r?\n/)) {
        const match = /^(\d+) (open|closed)$/.exec(line);
        if (match) loaded.set(Number(match[1]), match[2] as MemoryEpisodeState);
      }
    } catch {
      loaded.clear();
    }
    return loaded;
  };
  return ({ url }) => {
    const bound = parseBoundGitHubUrl(url, repositoryIdentity);
    if (!bound) return { state: "unknown" };
    states ??= load();
    return { state: states.get(bound.number) ?? "unknown" };
  };
}
