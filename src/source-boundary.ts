/** File-wide source ownership boundaries; raw history and model context stay intact. */

export const HINDSIGHT_IGNORE_PRIOR_ENTRY_TYPE = "hindsight-ignore-prior";

type BoundaryEntry = { type: string; customType?: string; data?: unknown };

/** Return eligible source after the last native boundary in physical file order. */
export function sourceEntriesAfterBoundary<T extends BoundaryEntry>(entries: readonly T[]): T[] {
  let start = 0;
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (entry?.type !== "custom" || entry.customType !== HINDSIGHT_IGNORE_PRIOR_ENTRY_TYPE)
      continue;
    const data = entry.data;
    if (
      data === null ||
      typeof data !== "object" ||
      Array.isArray(data) ||
      !("version" in data) ||
      data.version !== 1
    ) {
      throw new Error(
        "Invalid hindsight-ignore-prior boundary: expected data.version = 1; ingestion is blocked"
      );
    }
    start = index + 1;
  }
  return entries.slice(start);
}
