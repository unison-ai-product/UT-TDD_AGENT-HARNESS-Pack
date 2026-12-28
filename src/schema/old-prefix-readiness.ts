export interface OldPrefixReadinessFailure {
  code: "old_prefix_populated" | "old_prefix_transitional_mismatch";
  prefix: string;
}

/** Shared implementation of placement readiness condition 4. */
export function checkOldPrefixReadiness(input: {
  trackedFiles: readonly string[];
  oldPrefixes: readonly string[];
  transitionalRows: readonly { path: string }[];
}): OldPrefixReadinessFailure[] {
  const failures: OldPrefixReadinessFailure[] = [];
  for (const old of input.oldPrefixes) {
    const prefix = old.endsWith("/") ? old : `${old}/`;
    const actual = input.trackedFiles.filter((file) => file.startsWith(prefix)).sort();
    const permitted = input.transitionalRows
      .filter((row) => row.path.startsWith(prefix))
      .map((row) => row.path)
      .sort();
    if (actual.some((path) => !permitted.includes(path)))
      failures.push({ code: "old_prefix_populated", prefix });
    else if (actual.join("\0") !== permitted.join("\0"))
      failures.push({ code: "old_prefix_transitional_mismatch", prefix });
  }
  return failures;
}
