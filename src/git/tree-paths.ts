export function treePathsFromFiles(files: readonly string[]): string[] {
  const trees = new Set<string>();
  for (const file of files) {
    const parts = file.split("/");
    for (let index = 1; index < parts.length; index += 1)
      trees.add(parts.slice(0, index).join("/"));
  }
  return [...trees];
}
