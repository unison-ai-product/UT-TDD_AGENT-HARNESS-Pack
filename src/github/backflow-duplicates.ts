/**
 * backflow Issue の重複検査 (#2477、UTV4-AC-060 (a))。
 * 契約は dev/docs/design/harness/L6-function-design/label-control-hold-backflow.md §4。
 */

export interface BackflowIssueSnapshot {
  number: number;
  state: "OPEN" | "CLOSED";
  labels: string[];
  body: string;
}

export interface BackflowDuplicate {
  path: string;
  canonical: number;
  duplicate: number;
}

export interface BackflowCheckResult {
  duplicates: BackflowDuplicate[];
  invalid: string[];
}

export function normalizeDesignPath(raw: string): string | null {
  if (/[\r\n]/.test(raw)) return null;
  let path = raw.trim().replaceAll("\\", "/");
  while (path.startsWith("./")) path = path.slice(2);
  if (path === "" || path.startsWith("/") || /^[A-Za-z]:/.test(path)) return null;
  if (path.split("/").includes("..")) return null;
  return path;
}

/** `### Design path` 節の最初の非空行。節が無ければ null。 */
function designPathSection(body: string): string | null {
  const lines = body.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === "### Design path");
  if (start < 0) return null;
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith("### ")) return null;
    if (line.trim() !== "") return line;
  }
  return null;
}

export function findBackflowDuplicates(issues: BackflowIssueSnapshot[]): BackflowCheckResult {
  const open = issues
    .filter((issue) => issue.state === "OPEN" && issue.labels.includes("backflow"))
    .sort((a, b) => a.number - b.number);
  const canonicalByPath = new Map<string, number>();
  const duplicates: BackflowDuplicate[] = [];
  const invalid: string[] = [];
  for (const issue of open) {
    const section = designPathSection(issue.body);
    const path = section === null ? null : normalizeDesignPath(section);
    if (path === null) {
      invalid.push(`backflow_design_path_invalid:#${issue.number}`);
      continue;
    }
    const canonical = canonicalByPath.get(path);
    if (canonical === undefined) canonicalByPath.set(path, issue.number);
    else duplicates.push({ path, canonical, duplicate: issue.number });
  }
  return { duplicates, invalid };
}
