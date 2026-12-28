import { join } from "node:path";

const LAUNCHER = ".ut-tdd/bin/ut-tdd.mjs";
const HOOK_SETTINGS_PATHS = new Set([
  join(".claude", "settings.json"),
  join(".codex", "hooks.json"),
]);

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * 利用者の hook 設定に harness の hook を追記した全文を返す。追記しないときは null。
 * harness の hook が 1 つでもある設定は、利用者が調整したものとして触らない。
 * 読めない JSON と想定外の形も触らない。
 */
export function mergeHarnessHooks(path: string, existing: string, rendered: string): string | null {
  if (!HOOK_SETTINGS_PATHS.has(path)) return null;
  // UTF-8 でない設定は U+FFFD を含んで届く。書き戻すと利用者の文字を失うので触らない。
  if (existing.includes("\uFFFD")) return null;
  try {
    const current = record(JSON.parse(existing));
    const harness = record(record(JSON.parse(rendered))?.hooks);
    if (!current || !harness) return null;
    const hooks = current.hooks === undefined ? {} : record(current.hooks);
    if (!hooks || JSON.stringify(hooks).includes(LAUNCHER)) return null;
    const merged = { ...hooks };
    let added = false;
    for (const [event, entries] of Object.entries(harness)) {
      const own = hooks[event] ?? [];
      if (!Array.isArray(own) || !Array.isArray(entries)) return null;
      if (entries.length === 0) continue;
      merged[event] = [...own, ...entries];
      added = true;
    }
    return added ? `${JSON.stringify({ ...current, hooks: merged }, null, 2)}\n` : null;
  } catch {
    return null;
  }
}
