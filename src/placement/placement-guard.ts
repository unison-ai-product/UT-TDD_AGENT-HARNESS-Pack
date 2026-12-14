import type { PlacementRegistryPort } from "./placement-registry-port.ts";

/** 置き場の guard の純関数 (L6 placement-guard §2)。I/O は hook 側が持つ。 */
export type PlacementPassReason =
  | "no-target"
  | "registry-unavailable"
  | "existing-file"
  | "outside-governed"
  | "placed"
  | "override";

export interface PlacementWriteDecision {
  decision: "pass" | "deny";
  reason: PlacementPassReason | "unplaced";
  message: string;
}

export interface PlacementWriteInput {
  targetPath: string;
  targetExists: boolean;
  registry: PlacementRegistryPort | undefined;
  overrideReason: string | null;
}

const pass = (reason: PlacementPassReason): PlacementWriteDecision => ({
  decision: "pass",
  reason,
  message: "",
});

function denyMessage(entries: readonly { path: string; suggested: readonly string[] }[]): string {
  const lines = ["置き場の registry に無い場所への新規書き込みを拒否しました。"];
  for (const { path, suggested } of entries) {
    lines.push(`- ${path}`);
    if (suggested.length > 0) {
      lines.push(`  正しい置き場の候補: ${[...suggested].sort().join(", ")}`);
    } else {
      lines.push("  候補なし: registry にルールを足してから書いてください。");
    }
  }
  lines.push(
    "例外が必要なときは、理由つきの marker (.ut-tdd/state/placement-override) を置いてください。",
  );
  return lines.join("\n");
}

interface Evaluated {
  result: PlacementWriteDecision;
  suggested: readonly string[];
}

function evaluate(input: PlacementWriteInput): Evaluated {
  const none: readonly string[] = [];
  if (!input.targetPath) return { result: pass("no-target"), suggested: none };
  if (input.targetExists) return { result: pass("existing-file"), suggested: none };
  let classification: ReturnType<PlacementRegistryPort["classify"]>;
  try {
    classification = (input.registry as PlacementRegistryPort).classify(input.targetPath);
  } catch {
    return { result: pass("registry-unavailable"), suggested: none };
  }
  if (classification.status === "outside-governed")
    return { result: pass("outside-governed"), suggested: none };
  if (classification.status === "placed") return { result: pass("placed"), suggested: none };
  if ((input.overrideReason ?? "").trim().length > 0)
    return { result: pass("override"), suggested: none };
  const suggested = classification.suggestedPaths;
  return {
    result: {
      decision: "deny",
      reason: "unplaced",
      message: denyMessage([{ path: input.targetPath, suggested }]),
    },
    suggested,
  };
}

export function evaluatePlacementWrite(input: PlacementWriteInput): PlacementWriteDecision {
  // registry 自体が無い入力は classify 呼び出しで例外になり registry-unavailable に倒れる。
  // 既存 file / 空 path は registry を参照しない。
  return evaluate(input).result;
}

export function evaluatePlacementWrites(input: {
  targets: readonly { targetPath: string; targetExists: boolean }[];
  registry: PlacementRegistryPort | undefined;
  overrideReason: string | null;
}): PlacementWriteDecision {
  const unique = new Map<string, boolean>();
  for (const t of input.targets) {
    if (t.targetPath && !unique.has(t.targetPath)) unique.set(t.targetPath, t.targetExists);
  }
  const denied: { path: string; suggested: readonly string[] }[] = [];
  let overridden = false;
  for (const path of [...unique.keys()].sort()) {
    const { result, suggested } = evaluate({
      targetPath: path,
      targetExists: unique.get(path) ?? false,
      registry: input.registry,
      overrideReason: input.overrideReason,
    });
    if (result.decision === "deny") denied.push({ path, suggested });
    if (result.reason === "override") overridden = true;
  }
  if (denied.length > 0) {
    return { decision: "deny", reason: "unplaced", message: denyMessage(denied) };
  }
  if (overridden) return pass("override");
  return pass(unique.size === 0 ? "no-target" : "placed");
}
