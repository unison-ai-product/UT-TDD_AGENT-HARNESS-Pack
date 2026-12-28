// 共有の os.tmpdir() を観測するテストが、自分の process の snapshot root だけを数えるための helper (issue #1665)。
// 契約: dev/docs/design/harness/L6-function-design/snapshot-runner-lock.md §10。
// pid の直後の `-` まで照合する (pid 123 の観測が pid 1230 の root を拾わない)。
export function ownSnapshotRootEntries(names: readonly string[], pid: number): string[] {
  const own = new RegExp(`^ut-tdd-vitest-(?:head-|cache-)?${pid}-`);
  return names.filter((name) => own.test(name));
}
