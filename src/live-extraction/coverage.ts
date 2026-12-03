/**
 * Shared coverage accounting: which owned source turns are neither extracted
 * nor queued. The session-start guard and `/hindsight extract-status` read the
 * same numbers, so the status line and the warning can never disagree.
 */

import type { SessionEntry } from "../document";
import { isCitableSourceEntry, isProviderErrorEntry } from "./source";
import {
  LiveStoreError,
  loadLiveQueue,
  readLiveDescriptor,
  readLivePendingBlocks,
  readLiveStateFile,
} from "./store";

/** Entry ids already covered by a committed range or a queued block. */
export function liveCoveredEntryIds(sessionId: string): Set<string> {
  const covered = new Set<string>();
  try {
    for (const pending of readLivePendingBlocks(sessionId).blocks) {
      for (const id of pending.descriptor.native_entry_ids) covered.add(id);
    }
  } catch {
    // Pending coverage is best-effort; the queue/state below still applies.
  }
  try {
    const state = readLiveStateFile(sessionId);
    for (const range of state.extracted_ranges) {
      for (const id of range.entry_ids) covered.add(id);
    }
  } catch {
    // No readable state yet; fall through to the queue.
  }
  try {
    for (const block of loadLiveQueue(sessionId).blocks) {
      try {
        for (const id of readLiveDescriptor(sessionId, block.block_id).native_entry_ids) {
          covered.add(id);
        }
      } catch {
        // Ignore an unreadable descriptor; the store fails closed on commit.
      }
    }
  } catch {
    // No readable queue yet.
  }
  return covered;
}

/**
 * Entry ids this session does not own: everything at or before a fork's copy
 * point in the physical session file. The copy point is an entry identity and
 * a file position, never a branch position, so tree navigation cannot make
 * copied history newly owned. Null means the whole history is owned. A copy
 * point that is gone from the file throws instead of widening ownership.
 */
export function copiedEntryIdsThrough(
  physicalEntries: readonly { id: string }[],
  boundary: string | null
): Set<string> | null {
  if (boundary === null) return null;
  const index = physicalEntries.findIndex((entry) => entry.id === boundary);
  if (index < 0) {
    throw new LiveStoreError(
      "not-found",
      `fork copy point ${boundary} is missing from the session file`
    );
  }
  return new Set(physicalEntries.slice(0, index + 1).map((entry) => entry.id));
}

/**
 * The first owned, citable entry that is neither extracted nor queued (as a
 * branch index, or -1), how many such entries exist, and where they sit.
 */
export function uncoveredOwnedEntries(options: {
  branch: readonly { id: string; timestamp?: string }[];
  eligible: ReadonlySet<string>;
  covered: ReadonlySet<string>;
  /** Entry ids copied from a fork's parent; never owned, never counted. */
  copied?: ReadonlySet<string> | null;
}): { firstIndex: number; count: number; items: Array<{ index: number; id: string }> } {
  let firstIndex = -1;
  let count = 0;
  const items: Array<{ index: number; id: string }> = [];
  for (let index = 0; index < options.branch.length; index += 1) {
    const entry = options.branch[index];
    if (
      entry &&
      !options.copied?.has(entry.id) &&
      options.eligible.has(entry.id) &&
      isCitableSourceEntry(entry as unknown as SessionEntry) &&
      !isProviderErrorEntry(entry as unknown as SessionEntry) &&
      !options.covered.has(entry.id)
    ) {
      if (firstIndex < 0) firstIndex = index;
      count += 1;
      items.push({ index, id: entry.id });
    }
  }
  return { firstIndex, count, items };
}
