import type { RuntimePortabilityResult } from "./runtime-portability.ts";

export function runtimePortabilityMessages(result: RuntimePortabilityResult): string[] {
  if (result.ok) {
    return [`runtime-portability - OK (checked=${result.checked}, TS/Bun/Node surfaces clean)`];
  }
  const sample = result.violations
    .slice(0, 8)
    .map((v) => `${v.path}:${v.line}:${v.rule}`)
    .join(", ");
  return [`runtime-portability - violation ${result.violations.length} (${sample})`];
}
