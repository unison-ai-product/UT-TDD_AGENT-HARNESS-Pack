import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { REVIEW_VERDICT_FILE_ENV } from "../../src/feedback/review-verdict-contract.ts";

export type SpawnResult = { status: number | null; signal: null; error?: Error };
export interface SpawnCall {
  args: readonly string[];
  input?: unknown;
  env?: NodeJS.ProcessEnv;
}

const ENVELOPE_KEYS = [
  "schema_version",
  "request_digest",
  "attempt",
  "pr",
  "exact_head",
  "review_revision",
  "reviewer_provider",
  "reviewer_model",
  "invocation_nonce",
];

// 正しい reviewer の代役: 委譲された task に注入された custody envelope をそのまま verdict file の
// 先頭へ書き写し、VERDICT: PASS を続ける。投影 (receipt の発行) は CLI 側の正規の手順が行う。
export const passingReviewer = (call: SpawnCall): SpawnResult => {
  const text = [...call.args, String(call.input ?? "")].join("\n");
  const lines: string[] = [];
  for (const key of ENVELOPE_KEYS) {
    const match = new RegExp(`^\\W*${key}:[ \\t]*(\\S+)`, "m").exec(text);
    if (!match) return { status: 1, signal: null };
    lines.push(`${key}: ${match[1]}`);
  }
  const verdictFile = call.env?.[REVIEW_VERDICT_FILE_ENV];
  if (!verdictFile) return { status: 1, signal: null };
  mkdirSync(dirname(verdictFile), { recursive: true });
  writeFileSync(verdictFile, `${lines.join("\n")}\nVERDICT: PASS\n`, "utf8");
  return { status: 0, signal: null };
};
