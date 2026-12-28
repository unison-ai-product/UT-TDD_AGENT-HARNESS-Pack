import { join } from "node:path";
import { gt, valid } from "semver";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import type { SetupDeps } from "./index.ts";

export const CONSUMER_CI_WORKFLOW_PATH = join(".github", "workflows", "harness-check.yml");
const PIN_KEYS = ["UT_TDD_CONSUMER_RUNTIME_VERSION", "UT_TDD_CONSUMER_RUNTIME_DIGEST"] as const;

function mapping(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Retain only consumer-selected release pins when setup regenerates its CI workflow. */
export function preserveConsumerCiPins(
  path: string,
  existing: string | null,
  rendered: string,
): string {
  if (path !== CONSUMER_CI_WORKFLOW_PATH || existing === null) return rendered;
  try {
    const current = mapping(parseYaml(existing));
    const output = mapping(parseYaml(rendered));
    const currentEnv = mapping(current?.env);
    const outputEnv = mapping(output?.env);
    if (!current || !output || !currentEnv || !outputEnv) return rendered;

    const pins = Object.fromEntries(
      PIN_KEYS.filter((key) => Object.hasOwn(currentEnv, key) && Object.hasOwn(outputEnv, key)).map(
        (key) => [key, currentEnv[key]],
      ),
    );
    return Object.keys(pins).length === 0
      ? rendered
      : stringifyYaml({ ...output, env: { ...outputEnv, ...pins } });
  } catch {
    // An invalid old workflow cannot provide trustworthy pins; regenerate defaults.
    return rendered;
  }
}

export interface ConsumerCiPins {
  readonly version: string;
  readonly digest: string;
}

/**
 * 導入した Release の版と digest を、生成 CI の env に書く (値だけを替え、ほかの行は触らない)。
 * 既にある CI がより新しい版を指しているときは、巻き戻さずに残す。戻り値は書いた path。
 */
export function updateConsumerCiPins(
  deps: Pick<SetupDeps, "repoRoot" | "readText" | "writeText">,
  pins: ConsumerCiPins,
  newWorkflow = false,
): string[] {
  const path = join(deps.repoRoot, CONSUMER_CI_WORKFLOW_PATH);
  const existing = deps.readText(path);
  if (existing === null) return [];
  const pinLine = (key: string) => new RegExp(`^(\\s*${key}:[ \\t]*)(["']?)([^"'\\s#]+)\\2`, "m");
  const [versionLine, digestLine] = PIN_KEYS.map(pinLine);
  const current = versionLine.exec(existing)?.[3];
  if (!current || !valid(current) || !digestLine.test(existing)) return [];
  if (!newWorkflow && gt(current, pins.version)) return [];
  const next = existing
    .replace(versionLine, (_line, head: string) => `${head}${pins.version}`)
    .replace(digestLine, (_line, head: string) => `${head}${pins.digest}`);
  if (next === existing) return [];
  deps.writeText(path, next);
  return [CONSUMER_CI_WORKFLOW_PATH];
}
