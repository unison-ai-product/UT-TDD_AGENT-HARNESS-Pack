import type { Roadmap, Violation } from "./schema.ts";

export type IssueRef = {
  kind: "issue" | "pull_request" | "not_found" | "unavailable";
  state?: "open" | "closed";
};
export type IssueResolver = { lookup: (n: number) => Promise<IssueRef> };
export type Unavailable = { kind: "unavailable" };
export type SubIssueSource = {
  children: (n: number) => Promise<number[] | Unavailable>;
  state: (n: number) => Promise<"open" | "closed" | Unavailable>;
};
export type ParentCheck =
  | { kind: "checked"; violations: Violation[] }
  | { kind: "unavailable"; unresolved: number[] };
export type StageMember = {
  id: string;
  parent_issue: number;
  members: number[] | null;
  open: number | null;
  closed: number | null;
};
export type StageMembers = { ok: boolean; stages: StageMember[] };

/** `parent_issue` が Issue として存在することを確かめる (PR は不可、open / closed は問わない)。 */
export async function verifyParents(
  roadmap: Roadmap,
  resolver: IssueResolver,
): Promise<ParentCheck> {
  const violations: Violation[] = [];
  const unresolved: number[] = [];
  for (const [index, stage] of roadmap.stages.entries()) {
    const ref = await resolver.lookup(stage.parent_issue);
    if (ref.kind === "unavailable") {
      if (!unresolved.includes(stage.parent_issue)) unresolved.push(stage.parent_issue);
    } else if (ref.kind !== "issue") {
      violations.push({
        code: "RM-PARENT-MISSING",
        stage: stage.id,
        path: `stages[${index}].parent_issue`,
        detail:
          ref.kind === "pull_request"
            ? `親 ${stage.parent_issue} は PR で、Issue ではない`
            : `親 Issue ${stage.parent_issue} が存在しない`,
      });
    }
  }
  return unresolved.length > 0
    ? { kind: "unavailable", unresolved }
    : { kind: "checked", violations };
}

const CONCURRENCY = 8;

async function inChunks<T, R>(items: T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += CONCURRENCY)
    out.push(...(await Promise.all(items.slice(i, i + CONCURRENCY).map(work))));
  return out;
}

/** 各工程の `parent_issue` の子孫 (sub-issue の再帰) と open / closed の件数を導く。読むだけで書かない。 */
export async function deriveStageMembers(
  roadmap: Roadmap,
  source: SubIssueSource,
): Promise<StageMembers> {
  const stages: StageMember[] = [];
  for (const stage of roadmap.stages) {
    const base = { id: stage.id, parent_issue: stage.parent_issue };
    const seen = new Set<number>([stage.parent_issue]);
    let level = [stage.parent_issue];
    let failed = false;
    while (level.length > 0 && !failed) {
      const found = await inChunks(level, (n) => source.children(n));
      const next: number[] = [];
      for (const children of found) {
        if (!Array.isArray(children)) {
          failed = true;
          break;
        }
        for (const child of children)
          if (!seen.has(child)) {
            seen.add(child);
            next.push(child);
          }
      }
      level = next;
    }
    const members = [...seen].filter((n) => n !== stage.parent_issue).sort((a, b) => a - b);
    const states = failed ? [] : await inChunks(members, (n) => source.state(n));
    if (failed || states.some((s) => typeof s !== "string")) {
      stages.push({ ...base, members: null, open: null, closed: null });
      continue;
    }
    stages.push({
      ...base,
      members,
      open: states.filter((s) => s === "open").length,
      closed: states.filter((s) => s === "closed").length,
    });
  }
  return { ok: stages.every((s) => s.members !== null), stages };
}
