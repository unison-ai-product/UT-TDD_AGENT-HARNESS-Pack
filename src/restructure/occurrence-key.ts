/** 出現の同一性 key。file・blob・offset の組を 1 か所で定める。 */
export function occurrenceKey(occurrence: {
  readonly file: string;
  readonly blob: string;
  readonly offset: number;
}): string {
  return `${occurrence.file}\0${occurrence.blob}\0${occurrence.offset}`;
}
