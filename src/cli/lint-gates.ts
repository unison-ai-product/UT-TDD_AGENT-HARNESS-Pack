import type { Command } from "commander";
import { registerAutofixCommands } from "./autofix.ts";
import { registerCodeSizeCommands } from "./code-size.ts";
import { registerDocSplitCommands } from "./doc-split.ts";
import { registerMetricsCommands } from "./metrics.ts";
import { registerOldVocabularyCommands } from "./old-vocabulary.ts";
import { registerOverridesCommands } from "./overrides.ts";
import { registerPrivacyScanCommands } from "./privacy-scan.ts";
import { registerRegenerateCommands } from "./regenerate.ts";
import { registerRoadmapCommands } from "./roadmap.ts";

/** Repository lint gates that own a CLI group, registered in their former `cli.ts` order. */
export function registerLintGateCommands(program: Command): void {
  registerDocSplitCommands(program);
  registerPrivacyScanCommands(program);
  registerCodeSizeCommands(program);
  registerRoadmapCommands(program);
  registerAutofixCommands(program);
  registerRegenerateCommands(program);
  registerOldVocabularyCommands(program);
  registerOverridesCommands(program);
  registerMetricsCommands(program);
}
