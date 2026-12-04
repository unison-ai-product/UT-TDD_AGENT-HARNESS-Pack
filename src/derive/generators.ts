/**
 * 派生物の generator の表 (非公開)。入口は `regenerate` だけで、`regenerate` 以外からこの module を
 * import しない (L6 §2、構造で「1 本」を保証する)。generator は純粋関数で、source の text だけから
 * 本文を作る。時刻・乱数・環境に触れない。
 */
import type { Generator } from "./regenerate.ts";

interface RegistryFile {
  entries?: { id: string; output: string; sources: string[]; generator: string }[];
}

/** 登録簿 (`derived-registry.json`) から、派生物の一覧 (どの file が何から作られるか) を作る。 */
const registryIndex: Generator = (sources) => {
  const parsed = JSON.parse(sources[0]?.text ?? "{}") as RegistryFile;
  const rows = (parsed.entries ?? []).map(
    (entry) =>
      `| \`${entry.id}\` | \`${entry.output}\` | ${entry.sources.map((s) => `\`${s}\``).join("<br>")} | \`${entry.generator}\` |`,
  );
  return [
    "# 派生物の一覧",
    "",
    "登録簿 `docs/governance/derived-registry.json` から作る派生物です。手で編集せず、`ut-tdd regenerate` で再生成します。",
    "",
    "| id | 出力 | 生成元 | generator |",
    "|---|---|---|---|",
    ...rows,
  ].join("\n");
};

export const GENERATORS: Record<string, Generator> = {
  "registry-index@1": registryIndex,
};
