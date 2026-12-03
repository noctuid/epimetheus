import type { ExtractedMemory, SourceChunk, SourceRef } from "../extraction/types";

/** Stable local identity, scoped to a source-session chunk rather than array position. */
export interface LiveMemoryRef {
  chunk_id: string;
  memory_id: number;
}

/**
 * Exact filtered settled-run source. Entry ids and timestamps are the
 * controller-owned provenance. `source_units` stays in memory for the shared
 * record validator but is never persisted (chunk.json has no positional map).
 */
export interface LiveSourceChunk extends SourceChunk {
  entry_ids: string[];
  timestamps: Array<string | null>;
  /** Settled boundary entry id, salted into the chunk identity when set. */
  boundary_id?: string;
}

/** Normalized live record; causal targets can belong to earlier source chunks. */
export interface LiveMemory
  extends Omit<ExtractedMemory, "id" | "source_refs" | "causal_relations"> {
  ref: LiveMemoryRef;
  source_refs: Array<SourceRef & { chunk_id: string }>;
  causal_relations: Array<{ target_memory_ref: LiveMemoryRef }>;
}

/** One removal call: reason and whole-call evidence kept in durable artifacts. */
export interface LiveMemoryRemoval {
  refs: LiveMemoryRef[];
  reason: string;
  evidence_refs: Array<SourceRef & { chunk_id: string }>;
}

/** Transactional changes for review, UI, and recency lookup. */
export interface LiveMemoryChanges {
  created: LiveMemoryRef[];
  updated: LiveMemoryRef[];
  removed: LiveMemoryRef[];
  /** Removal reasons and evidence; present only when records were removed. */
  removals?: LiveMemoryRemoval[];
}

/** Successful queued block, independent of whether it created any new memories. */
export interface LiveCommittedBlock {
  block_id: string;
  chunk_id: string;
  changes: LiveMemoryChanges;
  /** Attempt whose immutable output holds this block's asserted records. */
  attempt?: number;
}

/**
 * Phantom tag distinguishing the same-shaped result types: a complete active
 * set and a delta (one attempt's or one block's stored records) cannot be
 * assigned to each other. It is type-only (never written), so stored JSON
 * keeps exactly `memories` and `changes`.
 */
export declare const liveResultShape: unique symbol;

/**
 * The COMPLETE validated active memory set plus the changes that produced it;
 * adoption happens only after explicit finalization. This is the pipeline's
 * working set, never what an attempt stores.
 */
export interface LiveToolResult {
  readonly [liveResultShape]?: "complete";
  memories: LiveMemory[];
  changes: LiveMemoryChanges;
}

/**
 * ONE attempt's stored delta: the records that attempt itself created or updated
 * plus its change set, as written to `attempts/<n>/output.json`. It records what
 * the attempt produced whether or not the mode adopted it (a `recover-accepted`
 * attempt stores its delta and adopts nothing). The complete active set lives in
 * `state.json`; merge a delta into that set explicitly before treating it as one.
 */
export interface LiveAttemptDelta {
  readonly [liveResultShape]?: "delta";
  memories: LiveMemory[];
  changes: LiveMemoryChanges;
}

/** One unresolved ambiguity recorded instead of guessing (historical method only). */
export interface LiveQuestionDraft {
  question: string;
  /** Stable source citations formatted as `chunk_id#content_index`. */
  source_refs: string[];
  /** What was recorded instead (withheld or the less-specific grounded version). */
  recorded: string;
  /** Optional suggested resolutions for the user. */
  suggestions: string[];
}

/** Lifecycle of one recorded review question (kept for the historical method). */
export type LiveQuestionStatus = "open" | "answered" | "dismissed" | "proceeded-without-resolving";

/** Durable `questions.json` block, including user resolution state. */
export interface LiveQuestion extends LiveQuestionDraft {
  id: string;
  block_id: string;
  status: LiveQuestionStatus;
  created_at: string;
  updated_at: string;
  /** User-supplied answer that feeds a follow-up extraction pass. */
  answer?: string;
  /** Set once the answered question's follow-up pass has committed. */
  resolved_at?: string;
  followup_block_id?: string;
}
