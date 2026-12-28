/**
 * 委譲の入力検証 schema (model / effort / difficulty / intent)。`adapter` と `delegation-routing` が使う。
 * team 定義 (`.ut-tdd/teams/*.yaml`) の schema は #1119 群4 で退役した。
 */

import { z } from "zod";
import { isCodexSeriesAlias } from "./index.ts";

export const taskDifficultySchema = z.enum([
  "trivial",
  "simple",
  "standard",
  "complex",
  "critical",
]);
export type TaskDifficulty = z.infer<typeof taskDifficultySchema>;

export const reasoningEffortSchema = z.enum(["low", "medium", "middle", "high", "xhigh"]);
export type ReasoningEffort = z.infer<typeof reasoningEffortSchema>;

/** 自然言語推論より優先する、team 定義上の構造化タスク種別。 */
export const taskIntentSchema = z.enum([
  "docs",
  "research",
  "implementation",
  "test",
  "design",
  "lightweight",
  "review",
  "uiux",
  "general",
]);
export type TaskIntent = z.infer<typeof taskIntentSchema>;

export const modelOverrideSchema = z
  .string()
  .min(1)
  .refine(
    (model) =>
      /^(?:gpt|claude|codex)-[A-Za-z0-9][A-Za-z0-9._-]*$/.test(model) ||
      isCodexSeriesAlias(model) ||
      ["haiku", "sonnet", "opus", "fable", "local"].includes(model),
    {
      message:
        "model must be a known provider model id or family alias: gpt-*, claude-*, codex-*, haiku, sonnet, opus, fable, or local",
    },
  );
