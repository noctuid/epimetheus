/**
 * Accepted-history policy: the one owner of every decision about which attempt
 * is a block's committed history and what a commit may adopt.
 *
 * The rules live here; `store` keeps the mechanics (claim fencing, atomic
 * writes, the state advance) and supplies the reads these decisions need. Two
 * invariants define the policy:
 *
 * - Committed history is selected by the block's `committed.attempt`, naming the
 *   immutable `attempts/<n>/output.json`. The derived `memories.json` view is
 *   never trusted once an attempt is named (a redo can be ahead of it).
 * - A legacy block is anchored into an immutable attempt output before anything
 *   can overwrite that view, so the view stays a safe final fallback.
 */

import { liveRefKey } from "./memory-model";
import type {
  LiveAttemptData,
  LiveAttemptPointer,
  LiveBlockMemories,
  LiveOperationMode,
  LiveQueueBlock,
} from "./store";
import type {
  LiveCommittedBlock,
  LiveMemory,
  LiveMemoryChanges,
  LiveSourceChunk,
  LiveToolResult,
} from "./types";

/** A policy refusal, raised by the store as the matching `LiveStoreError`. */
export interface HistoryPolicyFailure {
  ok: false;
  code: "corrupt" | "invalid-transition" | "invalid-argument";
  message: string;
}

function corrupt(message: string): HistoryPolicyFailure {
  return { ok: false, code: "corrupt", message };
}

/**
 * Stored memories may predate the `why` → `significance` rename; fold the old
 * key into the new one so old blocks keep reading and displaying in full.
 */
export function foldLegacyMemory(memory: LiveMemory): LiveMemory {
  const record = memory as unknown as Record<string, unknown>;
  const legacy = record.why;
  if (typeof legacy !== "string" || legacy.length === 0) return memory;
  const next = { ...record };
  delete next.why;
  if (typeof next.significance !== "string") next.significance = legacy;
  return next as unknown as LiveMemory;
}

/** The newest pointer whose attempt recorded a completed output. */
function latestCompletedPointer(block: LiveQueueBlock): LiveAttemptPointer | undefined {
  return block.attempts.filter((pointer) => pointer.output_path !== undefined).at(-1);
}

/**
 * The ACCEPTED attempt: the one committed state names. A later attempt that
 * wrote output but never advanced state (a crash-idempotent recommit) is not
 * committed history and must not be described as such.
 */
export function acceptedAttempt(block: LiveQueueBlock): number | undefined {
  return block.committed?.attempt ?? latestCompletedPointer(block)?.attempt;
}

export interface CommittedDeltaInput {
  block: LiveQueueBlock;
  /** Read one immutable attempt output; null when absent or invalid. */
  readAttemptOutput: (attempt: number) => LiveAttemptData | null;
  /** The derived mutable view; only a legacy block reads it. */
  readLegacyView: () => LiveBlockMemories | null;
}

export type CommittedDeltaResult =
  | { ok: true; delta: LiveBlockMemories | null }
  | HistoryPolicyFailure;

/**
 * The block's committed memory delta, selected by committed state: the records
 * come from the immutable `attempts/<n>/output.json` of the selected attempt,
 * never from the mutable `memories.json` view (which a redo can be ahead of
 * when its state write is interrupted). Legacy blocks committed without a
 * recorded attempt fall back to that anchored view.
 */
export function resolveCommittedDelta(input: CommittedDeltaInput): CommittedDeltaResult {
  const { block, readAttemptOutput, readLegacyView } = input;
  const committed = block.committed;
  if (!committed) return { ok: true, delta: readLegacyView() };
  // Immutable candidates only: the attempt named by committed state, then any
  // attempt whose pointer records a completed output. An in-flight or
  // interrupted attempt never records `output_path`, so it is never selected.
  const candidates: number[] = [];
  if (committed.attempt !== undefined) candidates.push(committed.attempt);
  for (const pointer of [...block.attempts].reverse()) {
    if (pointer.output_path === undefined || candidates.includes(pointer.attempt)) continue;
    candidates.push(pointer.attempt);
  }
  for (const attempt of candidates) {
    const output = readAttemptOutput(attempt);
    if (output === null) {
      // An explicitly selected attempt must never silently fall back to a
      // different record (or the mutable view): fail closed on its artifact.
      if (committed.attempt === attempt) {
        return corrupt(
          `block ${block.block_id} committed attempt ${attempt} has no valid output artifact`
        );
      }
      continue;
    }
    const changed = new Set(
      [...committed.changes.created, ...committed.changes.updated].map(liveRefKey)
    );
    const records = output.result.memories
      .filter((memory) => changed.has(liveRefKey(memory.ref)))
      .map(foldLegacyMemory);
    // Completeness: every created/updated ref must have a persisted record.
    if (records.length !== changed.size) {
      return corrupt(
        `block ${block.block_id} attempt ${attempt} output is missing committed records`
      );
    }
    return {
      ok: true,
      delta: {
        version: 1,
        block_id: block.block_id,
        chunk_id: committed.chunk_id,
        status: "complete",
        attempt,
        created_at: output.created_at,
        updated_at: output.created_at,
        memories: records,
        changes: committed.changes,
      },
    };
  }
  // Legacy view: safe only because commit anchors the view's contents into an
  // immutable attempt output before anything can overwrite it.
  return { ok: true, delta: readLegacyView() };
}

/** An attempt whose accepted records must be anchored before any overwrite. */
export interface LegacyAnchor {
  attempt: number;
  /** Creation time from the state-known pointer or the view, when one has it. */
  createdAt?: string;
  /** The mutable view's records, when no completed pointer named the attempt. */
  legacyView?: LiveBlockMemories;
}

/**
 * The attempt a legacy (pre-attempt) block must anchor into an immutable
 * output, or null when it is already anchored or has nothing to anchor.
 */
export function legacyAnchorDecision(
  block: LiveQueueBlock,
  readLegacyView: () => LiveBlockMemories | null
): LegacyAnchor | null {
  const committed = block.committed;
  if (!committed || committed.attempt !== undefined) return null;
  // Accepted attempt: the newest pointer whose output completed (state-known),
  // else the attempt recorded in the mutable view (pre-attempts shape).
  const fromPointers = latestCompletedPointer(block);
  const legacy = fromPointers ? undefined : (readLegacyView() ?? undefined);
  const attempt = fromPointers?.attempt ?? legacy?.attempt;
  if (attempt === undefined) return null;
  const createdAt = legacy?.created_at ?? fromPointers?.created_at;
  return {
    attempt,
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(legacy ? { legacyView: legacy } : {}),
  };
}

/**
 * What a resolved mode does to the accepted history: `adopt` accepts this
 * attempt, `replace` supersedes the accepted one, `recover` adopts nothing.
 */
export type CommitEffect = "adopt" | "replace" | "recover";

export function commitEffect(mode: LiveOperationMode): CommitEffect {
  if (mode === "reroll") return "replace";
  if (mode === "recover-accepted") return "recover";
  return "adopt";
}

/**
 * The resolved mode must match the accepted state: a committed block can only
 * reroll or recover, an uncommitted one can only adopt, and a recovery needs an
 * accepted commit to recover. A mismatch is a caller bug and fails closed
 * instead of silently adopting or dropping a result.
 */
export function commitModeFailure(
  mode: LiveOperationMode,
  alreadyCommitted: boolean,
  blockId: string
): HistoryPolicyFailure | null {
  if (mode === "reroll" && !alreadyCommitted) {
    return {
      ok: false,
      code: "invalid-transition",
      message: `block ${blockId} is not committed; reroll requires a committed block`,
    };
  }
  if (mode === "recover-accepted" && !alreadyCommitted) {
    return {
      ok: false,
      code: "invalid-transition",
      message: `block ${blockId} has no accepted commit to recover`,
    };
  }
  if (mode === "extract" && alreadyCommitted) {
    return {
      ok: false,
      code: "invalid-transition",
      message: `block ${blockId} is already committed; extract would adopt a second result`,
    };
  }
  return null;
}

/** This attempt's record of what the block accepts. */
export function committedRecordFor(
  blockId: string,
  attempt: number,
  chunk: LiveSourceChunk,
  result: LiveToolResult
): LiveCommittedBlock {
  return {
    block_id: blockId,
    chunk_id: chunk.chunk_id,
    changes: result.changes as LiveMemoryChanges,
    attempt,
  };
}

/**
 * The accepted record after this commit: a reroll replaces the block's record,
 * every other mode keeps an already accepted one (a fresh adoption takes this
 * attempt's).
 *
 * Accepted boundary: if the acceptance ledger has this block but `committed`
 * is ENTIRELY missing and legacy anchoring declined (an unproven legacy/corrupt
 * shape — no known writer produces it), the `?? fresh` below promotes the
 * current attempt's record — for a recovery, its discarded output. Deliberately
 * unhandled (recorded user decision); repair via anchoring if it ever appears.
 */
export function adoptedCommittedRecord(
  mode: LiveOperationMode,
  block: LiveQueueBlock,
  chunk: LiveSourceChunk,
  result: LiveToolResult
): LiveCommittedBlock {
  const fresh = committedRecordFor(block.block_id, block.attempt, chunk, result);
  return commitEffect(mode) === "replace" ? fresh : (block.committed ?? fresh);
}

/** Pointer state after this commit: a reroll supersedes every replaced attempt. */
export function pointersAfterCommit(
  block: LiveQueueBlock,
  mode: LiveOperationMode
): LiveAttemptPointer[] {
  if (mode !== "reroll") return block.attempts;
  return block.attempts.map((pointer) =>
    pointer.attempt !== block.attempt && pointer.output_path !== undefined
      ? { ...pointer, superseded: true }
      : pointer
  );
}

export interface AdoptMemoriesInput {
  mode: LiveOperationMode;
  result: LiveToolResult;
  /** The active set the commit starts from. */
  currentMemories: LiveMemory[];
  /** Active memories as they were before this block's contribution. */
  readMemoriesBeforeBlock: () => LiveMemory[];
}

export type AdoptMemoriesResult = { ok: true; memories: LiveMemory[] } | HistoryPolicyFailure;

/**
 * The active memory set after this commit. A recovery adopts nothing and keeps
 * the accepted set; an adoption takes this attempt's complete asserted set; a
 * reroll replaces its block's contribution exactly.
 */
export function adoptMemories(input: AdoptMemoriesInput): AdoptMemoriesResult {
  const { mode, result, currentMemories, readMemoriesBeforeBlock } = input;
  const effect = commitEffect(mode);
  if (effect === "recover") return { ok: true, memories: currentMemories };
  if (effect === "adopt") return { ok: true, memories: result.memories };
  // A reroll replaces its block's contribution exactly: start from the
  // pre-target set (which also restores whatever the superseded attempt
  // removed) and apply only this attempt's asserted changes on top. A memory
  // of the superseded attempt survives only when this attempt asserts it.
  const asserted = new Map(result.memories.map((memory) => [liveRefKey(memory.ref), memory]));
  const active = new Map(
    readMemoriesBeforeBlock().map((memory) => [liveRefKey(memory.ref), memory])
  );
  for (const ref of [...result.changes.created, ...result.changes.updated]) {
    const memory = asserted.get(liveRefKey(ref));
    if (memory) active.set(liveRefKey(memory.ref), memory);
  }
  for (const ref of result.changes.removed) active.delete(liveRefKey(ref));
  // Defense in depth: never persist a replacement whose graph the finalize
  // validation would have rejected.
  for (const memory of active.values()) {
    for (const relation of memory.causal_relations) {
      if (!active.has(liveRefKey(relation.target_memory_ref))) {
        return {
          ok: false,
          code: "invalid-argument",
          message: `replacement drops causal target ${relation.target_memory_ref.chunk_id}#${relation.target_memory_ref.memory_id}`,
        };
      }
    }
  }
  return { ok: true, memories: [...active.values()] };
}
