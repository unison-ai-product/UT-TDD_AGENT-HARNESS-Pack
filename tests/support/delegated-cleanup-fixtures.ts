// worker の path と owner の join(...) を同じ文字列から作る。再編の変換が書き換えても食い違わない。
const path = "dev/tests/db-worker.ts";
const joinOf = (parts: string[]) => `join(${parts.map((part) => `'${part}'`).join(", ")})`;
const parts = path.split("/");
export const worker = {
  path,
  join: joinOf(parts),
  nestedEvilJoin: joinOf([...parts.slice(0, -1), "evil", "db-worker.ts"]),
  evilJoin: joinOf([...parts.slice(0, -1), "evil.ts"]),
};

export function delegatedCleanupContract(
  source: string,
): { ownerPath: string; rootEnv: string } | null {
  const match = source.match(
    /^\s*\/\/\s*ut-tdd:cleanup-owner=((?:dev\/)?tests\/[a-z0-9./-]+\.test\.ts);root-env=([A-Z][A-Z0-9_]*)\s*$/m,
  );
  return match ? { ownerPath: match[1], rootEnv: match[2] } : null;
}
