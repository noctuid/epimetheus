/**
 * Durable store for main-agent-live extraction.
 *
 * Storage is incremental, with no run directories and no prior-run snapshots:
 *
 *   extractions/<session-id>/
 *     active/.claim.json                    (shared single-owner claim)
 *     retired-claims/<claim-id>/.claim.json
 *     live/
 *       state.json                          (atomic: queue, coverage, memories)
 *       extraction.log
 *       usage.json
 *       review.md
 *       questions.json
 *       pending/<block-id>.json             (preserved pending work; one file per settled
 *                                            block, may embed the full prepared provider
 *                                            body)
 *       fork-baseline.json                  (durable fork copy boundary; entry id only)
 *       import.zip                          (assembled at import time)
 *       blocks/<block-id>/
 *         descriptor.json                   (frozen block descriptor)
 *         chunk.json                        (immutable filtered source range)
 *         extraction-task.json              (frozen task; written before durable work)
 *         extractor-output.json             (normalized output + diagnostics)
 *         memories.json                     (derived view of the block's committed delta;
 *                                            committed reads select the immutable attempt
 *                                            output named by state's `committed` record)
 *         routing.json                      (private observed routing value)
 *         prepared-body.json                (private prepared-prefix sidecar)
 *         attempts/<padded-attempt>/
 *           attempt.json                    (immutable start marker; no status field)
 *           output.json                     (immutable attempt result: its produced delta)
 *           attempt.md                      (human-readable attempt transcript)
 *           failure.json                    (immutable failure record)
 *
 * `state.json` is the single atomic authority for the ordered queue, the
 * extracted source ranges, and the resulting memory set, so a commit can never
 * split coverage from the queue. Immutable block files are written before the
 * state that references them. Prior committed attempts are never overwritten.
 *
 * Claims are owned by the caller (the pipeline acquires once); store methods
 * accept an optional claim and verify ownership before writing. No client/HTTP
 * imports.
 */

import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
} from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { parseSessionFile } from "../document";
import { canonicalJson } from "../extraction/chunking";
import {
  atomicWriteFileSync,
  atomicWriteJsonSync,
  createExtractionId,
  type ExtractionClaim,
  getSessionExtractionDir,
  isSafePathSegment,
  isValidExtractionId,
  readActiveClaim,
  writeImmutableFileSync,
} from "../extraction/store";
import {
  buildExtractionUsageReport,
  type ExtractionUsageActor,
  type ExtractionUsageReport,
  type ExtractionUsageRequest,
  formatLocalTime,
} from "../extraction-usage";
import { sourceEntriesAfterBoundary } from "../source-boundary";
import {
  LIVE_EXTRACTION_METHOD,
  type LiveBlockDescriptor,
  type SafeJsonRecord,
  validateDescriptorAgainstSession,
  validateLiveBlockDescriptor,
} from "./descriptor";
import {
  acceptedAttempt,
  adoptedCommittedRecord,
  adoptMemories,
  commitEffect,
  commitModeFailure,
  foldLegacyMemory,
  type LegacyAnchor,
  legacyAnchorDecision,
  pointersAfterCommit,
  resolveCommittedDelta,
} from "./history-policy";
import { liveRefKey } from "./memory-model";
import {
  assertValidLiveSourceChunk,
  validateLiveSourceChunk,
  validateLiveSourceRefs,
} from "./source";
import type {
  LiveAttemptDelta,
  LiveCommittedBlock,
  LiveMemory,
  LiveMemoryChanges,
  LiveMemoryRef,
  LiveQuestion,
  LiveQuestionDraft,
  LiveQuestionStatus,
  LiveSourceChunk,
  LiveToolResult,
  liveResultShape,
} from "./types";

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type LiveStoreErrorCode =
  | "invalid-argument"
  | "already-exists"
  | "not-found"
  | "corrupt"
  | "io"
  | "not-owner"
  | "invalid-transition";

/**
 * Typed failure from the live store. Missing/corrupt/unreadable artifacts fail
 * closed. Only true absence is `not-found`; other read failures are `io`.
 */
export class LiveStoreError extends Error {
  readonly code: LiveStoreErrorCode;
  readonly path?: string;

  constructor(code: LiveStoreErrorCode, message: string, path?: string) {
    super(path ? `${message} (${path})` : message);
    this.name = "LiveStoreError";
    this.code = code;
    this.path = path;
  }
}

const SHA256_RE = /^sha256:[0-9a-f]{64}$/;
const BLOCK_STATUSES: ReadonlySet<string> = new Set([
  "reserved",
  "running",
  "complete",
  "failed",
  "blocked",
]);

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

export interface LiveStateError {
  component: string;
  block_id?: string;
  message: string;
}

/**
 * A block's queue status. Only `complete` means the block owes nothing:
 * `failed`/`blocked` are terminal-until-retried and, like `reserved`/`running`,
 * gate import and later extraction. Soft invalidation is not a status — it is
 * bookkeeping on an accepted result and never changes this value.
 */
export type LiveBlockStatus = "reserved" | "running" | "complete" | "failed" | "blocked";

/**
 * How one submission of a block proceeds. Resolved once from durable state
 * (`resolveLiveOperationMode`) and carried down; lower layers validate it
 * instead of re-deriving it from flags.
 * - `extract`: extract a fresh run once and adopt its result.
 * - `reroll`: reopen a committed block and replace its committed result.
 * - `recover-accepted`: the block's commit was already accepted before a crash;
 *   run the attempt but adopt nothing (the accepted attempt stays authoritative).
 */
export type LiveOperationMode = "extract" | "reroll" | "recover-accepted";

/** Immutable per-attempt artifact pointer, preserving retry history. */
export interface LiveAttemptPointer {
  attempt: number;
  /** Block-relative path to the immutable attempt marker. */
  artifact_path: string;
  status: LiveBlockStatus;
  created_at: string;
  /** Block-relative path to the committed output, when the attempt completed. */
  output_path?: string;
  /** Block-relative path to the immutable failure/block record, when terminal. */
  failure_path?: string;
  /** True when a later redo replaced this attempt; excluded from output/imports. */
  superseded?: boolean;
}

export interface LiveQueueBlock {
  block_id: string;
  status: LiveBlockStatus;
  attempt: number;
  attempts: LiveAttemptPointer[];
  error?: string;
  enqueued_at: string;
  started_at?: string;
  finished_at?: string;
  /**
   * Claim that opened the in-flight attempt. Recovery requeues a `running` block
   * only when this is absent or belongs to a different claim, so a lifecycle
   * event in the owning process never interrupts its own extraction.
   */
  claim_id?: string;
  committed?: LiveCommittedBlock;
  /**
   * Durable reroll intent, orthogonal to the operation mode of one submission:
   * `redo` stays set until a reroll attempt commits, so a failed or interrupted
   * reroll is retried as a reroll instead of appending a block. `recovery` marks
   * a commit whose publish failed. Never read as an operation mode. Two writers
   * set `redo`: `markLiveBlockRunning` when a reroll opens its attempt, and
   * `persistLiveRedoIntent` when a reroll is blocked or fails before that.
   */
  redo_pending?: "redo" | "recovery";
  /** Provenance: this block was extracted with shortened prefix context. */
  shortened_context?: true;
}

/**
 * Whether this block still owes extraction work, so import waits for it and
 * later blocks stay behind it. The queue status alone decides: a
 * soft-invalidated block keeps `complete` (invalidation is bookkeeping on an
 * accepted result, never a failure), so it gates nothing.
 */
export function liveBlockOwesWork(block: Pick<LiveQueueBlock, "status">): boolean {
  return block.status !== "complete";
}

/** One extracted source range. Queued/reserved runs are never included. */
export interface LiveExtractedRange {
  block_id: string;
  chunk_id: string;
  start_entry_id: string;
  end_entry_id: string;
  entry_ids: string[];
  extracted_at: string;
}

/** Reserved archive/operation receipt slot for the publishing lane. */
export interface LiveArchiveReceipt {
  archive_sha256: string | null;
  operation_id: string | null;
  submitted_at: string | null;
  status: "not-submitted" | "accepted" | "committed" | "unknown" | "failed" | "cancelled";
}

/** Soft invalidation mark for one committed memory block. */
export interface LiveInvalidatedBlock {
  block_id: string;
  invalidated_at: string;
  reason?: string;
}

/** Atomic live-method state: queue, coverage, memory set, and receipts. */
export interface LiveExtractionState {
  version: 1;
  method: typeof LIVE_EXTRACTION_METHOD;
  session_id: string;
  extraction_id: string;
  status: "active" | "extracted";
  created_at: string;
  updated_at: string;
  blocks: LiveQueueBlock[];
  extracted_ranges: LiveExtractedRange[];
  memories: LiveMemory[];
  covered_marker_ids: string[];
  /** Pending: the next settled run merges this session's uncovered history. */
  backfill_pending?: true;
  invalidated_blocks: LiveInvalidatedBlock[];
  errors: LiveStateError[];
  receipt: LiveArchiveReceipt | null;
}

/** Atomic ordered queue index; FIFO across all branches of one source session. */
export interface LiveQueueIndex {
  version: 1;
  session_id: string;
  extraction_id: string;
  blocks: LiveQueueBlock[];
}

/** Full committed selected-method output reconstructed from state and blocks. */
export interface LiveRunSnapshot {
  version: 1;
  session_id: string;
  extraction_id: string;
  updated_at: string;
  chunks: LiveSourceChunk[];
  memories: LiveMemory[];
  history: LiveCommittedBlock[];
}

/** One committed attempt result plus optional generic usage/metadata records. */
export interface LiveAttemptData {
  version: 1;
  block_id: string;
  attempt: number;
  extraction_id: string;
  created_at: string;
  /** This attempt's produced delta, adopted or not; the active set lives in `state.json`. */
  result: LiveAttemptDelta;
  usage?: SafeJsonRecord;
  metadata?: SafeJsonRecord;
  output?: SafeJsonRecord;
}

/** Frozen task written before queued work is treated as durable. */
export interface LiveExtractionTask {
  version: 1;
  block_id: string;
  chunk_id: string;
  method: typeof LIVE_EXTRACTION_METHOD;
  created_at: string;
  updated_at: string;
  boundaries: {
    start_entry_id: string;
    end_entry_id: string;
    current_anchor_entry_id: string;
    native_entry_ids: string[];
  };
  time: {
    started_at: string | null;
    ended_at: string | null;
    timestamps: Array<string | null>;
  };
  request: SafeJsonRecord;
  citation_map: Array<{
    content_index: number;
    entry_id: string;
    kind: string;
    timestamp: string | null;
  }>;
  instructions?: { main: string; reprompt: string };
  prompt?: SafeJsonRecord;
}

/** Durable machine-readable open-question file. */
export interface LiveQuestionsFile {
  version: 1;
  questions: LiveQuestion[];
}

/**
 * Per-block memory delta; the full active set lives in `state.json`. Branded as
 * a delta, so it is never assignable to or from a complete active set.
 */
export interface LiveBlockMemories {
  readonly [liveResultShape]?: "delta";
  version: 1;
  block_id: string;
  chunk_id: string;
  status: LiveBlockStatus;
  attempt: number;
  created_at: string;
  updated_at: string;
  memories: LiveMemory[];
  changes: LiveMemoryChanges;
}

export interface LiveWriteOptions {
  /** Active claim owned by the caller; verified when provided. */
  claim?: ExtractionClaim;
  extractionId?: string;
  now?: Date;
}

export interface LiveReadOptions {
  extractionId?: string;
}

export interface CreatedLiveRun {
  extractionId: string;
  runDir: string;
  created: boolean;
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

function assertSafeSegment(what: string, value: unknown): asserts value is string {
  if (!isSafePathSegment(value)) {
    throw new LiveStoreError("invalid-argument", `${what} must be a path-safe identifier`);
  }
}

function assertExtractionId(extractionId: unknown): asserts extractionId is string {
  if (!isValidExtractionId(extractionId)) {
    throw new LiveStoreError("invalid-argument", "extraction id is not a valid timestamped id");
  }
}

/** Method subtree for main-agent-live. */
export function getLiveMethodDir(sessionId: string): string {
  assertSafeSegment("session id", sessionId);
  return join(getSessionExtractionDir(sessionId), "live");
}

export function getLiveStatePath(sessionId: string): string {
  return join(getLiveMethodDir(sessionId), "state.json");
}

export function getLiveLogPath(sessionId: string): string {
  return join(getLiveMethodDir(sessionId), "extraction.log");
}

export function getLiveReviewPath(sessionId: string): string {
  return join(getLiveMethodDir(sessionId), "review.md");
}

/**
 * One attempt's human-readable transcript. Attempts are never overwritten:
 * every attempt writes its own file under `attempts/<attempt>/attempt.md`.
 */
export function getLiveAttemptReportPath(
  sessionId: string,
  blockId: string,
  attempt: number
): string {
  assertSafeSegment("session id", sessionId);
  assertSafeSegment("block id", blockId);
  return join(liveAttemptDir(sessionId, blockId, attempt), "attempt.md");
}

/** Pre-per-attempt transcript location; kept so older blocks still link it. */
export function getLiveLegacyAttemptReportPath(sessionId: string, blockId: string): string {
  assertSafeSegment("session id", sessionId);
  assertSafeSegment("block id", blockId);
  return join(getLiveBlockDir(sessionId, blockId), "attempt.md");
}

export function getLiveQuestionsPath(sessionId: string): string {
  return join(getLiveMethodDir(sessionId), "questions.json");
}

export function getLiveImportZipPath(sessionId: string): string {
  return join(getLiveMethodDir(sessionId), "import.zip");
}

export function getLiveBlocksDir(sessionId: string): string {
  return join(getLiveMethodDir(sessionId), "blocks");
}

export function getLiveBlockDir(sessionId: string, blockId: string): string {
  assertSafeSegment("block id", blockId);
  return join(getLiveBlocksDir(sessionId), blockId);
}

/** One settled block preserved for enqueue when extraction ownership frees up. */
export interface LivePendingBlock {
  descriptor: LiveBlockDescriptor;
  /** Prepared-body snapshot to write beside the block at enqueue time. */
  prepared?: unknown;
  /** The block absorbed the pending backfill intent; clear it when enqueued. */
  backfill?: true;
}

/**
 * Mark (or clear) the pending backfill intent. The flag lives in claim-owned
 * state, so a stale or competing claim is refused like every other mutator.
 */
export function setLiveBackfillPending(
  sessionId: string,
  pending: boolean,
  options: LiveWriteOptions = {}
): void {
  assertClaimOwnership(sessionId, options.claim);
  updateLiveState(sessionId, (state) => {
    const next = { ...state, updated_at: new Date().toISOString() };
    if (pending) {
      next.backfill_pending = true;
    } else {
      delete next.backfill_pending;
    }
    return next;
  });
}

/**
 * Durable fork copy boundary: the last entry copied from the parent session.
 * `baseline_entry_id` is null when the fork copied no history. Keyed to the
 * entry identity, never to a branch position, so tree navigation cannot move
 * the boundary.
 */
export interface LiveForkBaseline {
  version: 1;
  session_id: string;
  baseline_entry_id: string | null;
  recorded_at: string;
}

/** File holding a forked session's durable copy boundary. */
export function getLiveForkBaselinePath(sessionId: string): string {
  assertSafeSegment("session id", sessionId);
  return join(getLiveMethodDir(sessionId), "fork-baseline.json");
}

/**
 * The fork boundary recorded for this session, or null when no record exists.
 * An unreadable or malformed record throws instead of reading as absent:
 * reading it as absent would let copied history become citable.
 */
export function readLiveForkBaseline(sessionId: string): LiveForkBaseline | null {
  const path = getLiveForkBaselinePath(sessionId);
  let parsed: unknown;
  try {
    parsed = readJsonFile(path);
  } catch (error) {
    if (error instanceof LiveStoreError && error.code === "not-found") return null;
    throw error;
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new LiveStoreError("corrupt", "fork boundary is malformed", path);
  }
  const record = parsed as Record<string, unknown>;
  if (record.version !== 1 || record.session_id !== sessionId) {
    throw new LiveStoreError("corrupt", "fork boundary is malformed", path);
  }
  if (record.baseline_entry_id !== null && typeof record.baseline_entry_id !== "string") {
    throw new LiveStoreError("corrupt", "fork boundary is malformed", path);
  }
  return {
    version: 1,
    session_id: sessionId,
    baseline_entry_id: record.baseline_entry_id as string | null,
    recorded_at: typeof record.recorded_at === "string" ? record.recorded_at : "",
  };
}

/**
 * Persist a fork's copy boundary once, at fork time. An existing record wins:
 * a fork boundary never moves, even if another process starts the session. An
 * unreadable or malformed existing record throws rather than being replaced.
 */
export function writeLiveForkBaseline(
  sessionId: string,
  baselineEntryId: string | null,
  options: { now?: Date } = {}
): void {
  assertSafeSegment("session id", sessionId);
  if (baselineEntryId !== null && (typeof baselineEntryId !== "string" || !baselineEntryId)) {
    throw new LiveStoreError("invalid-argument", "baseline entry id must be a non-empty string");
  }
  if (readLiveForkBaseline(sessionId)) return;
  mkdirSync(getLiveMethodDir(sessionId), { recursive: true });
  atomicWriteJsonSync(getLiveForkBaselinePath(sessionId), {
    version: 1,
    session_id: sessionId,
    baseline_entry_id: baselineEntryId,
    recorded_at: (options.now ?? new Date()).toISOString(),
  } satisfies LiveForkBaseline);
}

/**
 * One file per preserved settled block, under `pending/<block-id>.json`.
 *
 * A stash only ever creates or replaces its own block's file, so two processes
 * interleaved on one session file (two `pi --continue` terminals) cannot lose a
 * preserved run: there is no shared list to read, modify, and rename back.
 * Draining deletes a block's file only after its enqueue succeeded, so the
 * file's existence is the pending marker.
 */
export function getLivePendingDir(sessionId: string): string {
  assertSafeSegment("session id", sessionId);
  return join(getLiveMethodDir(sessionId), "pending");
}

/** The pending file of one block. */
export function getLivePendingBlockPath(sessionId: string, blockId: string): string {
  assertSafeSegment("block id", blockId);
  return join(getLivePendingDir(sessionId), `${blockId}.json`);
}

/** Pre-file-per-block list; read once by the one-time migration. */
export function getLiveLegacyPendingPath(sessionId: string): string {
  assertSafeSegment("session id", sessionId);
  return join(getLiveMethodDir(sessionId), "pending-queue.json");
}

/** A preserved block file that is unreadable or malformed; it is never deleted. */
export interface LivePendingFailure {
  path: string;
  error: LiveStoreError;
}

/** One pending file in drain order: readable work, or a file that blocks it. */
export type LivePendingItem =
  | { kind: "block"; block: LivePendingBlock }
  | { kind: "failure"; path: string; error: LiveStoreError };

/** Preserved work in drain order, plus the per-kind views of that one order. */
export interface LivePendingWork {
  /** Every pending file oldest first; a failure blocks everything after it. */
  items: LivePendingItem[];
  blocks: LivePendingBlock[];
  failures: LivePendingFailure[];
}

/**
 * Write one pending block with plain JSON. `prepared` embeds the opaque provider
 * body, so recursive key sorting would reorder the exact request that is later
 * written beside the block; only this document's own keys are irrelevant.
 */
function serializeLivePendingBlock(block: LivePendingBlock): string {
  return `${JSON.stringify({ version: 1, ...block })}\n`;
}

function parseStoredPendingBlock(value: unknown, path: string): LivePendingBlock {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new LiveStoreError("corrupt", "pending block is malformed", path);
  }
  const record = value as { descriptor?: unknown; prepared?: unknown; backfill?: unknown };
  const problems = validateLiveBlockDescriptor(record.descriptor);
  if (problems.length > 0) {
    throw new LiveStoreError(
      "corrupt",
      `pending block descriptor is invalid: ${problems.join("; ")}`,
      path
    );
  }
  const descriptor = record.descriptor as LiveBlockDescriptor;
  if (basename(path) !== `${descriptor.block_id}.json`) {
    throw new LiveStoreError("corrupt", "pending block file does not match its block id", path);
  }
  return {
    descriptor,
    ...(record.prepared !== undefined ? { prepared: record.prepared } : {}),
    ...(record.backfill === true ? { backfill: true } : {}),
  };
}

/** Order step for fanned-out legacy entries, so their list order survives. */
const LEGACY_PENDING_ORDER_STEP_MS = 1;

function missingPath(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/** Only ENOENT is absence; ENOTDIR means the path exists but is not a directory. */
function absentPath(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

/**
 * Publish one pending block file only if nothing is there yet. The ordering
 * stamp is applied to the temp inode before it becomes visible, so a published
 * file never lacks its metadata. A hard link is atomic and fails `EEXIST`, so a
 * stash that landed after the caller looked (or a retry of this same entry)
 * keeps its file. Returns whether this call published the file.
 */
function publishPendingBlockIfAbsent(
  path: string,
  block: LivePendingBlock,
  stashedAt: Date
): boolean {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const tempPath = join(dir, `.tmp-${randomUUID()}`);
  try {
    appendFileSync(tempPath, serializeLivePendingBlock(block));
    // Stamped before the link: a failure here publishes nothing, so a retry
    // re-attempts this id instead of skipping a file with a "now" timestamp.
    utimesSync(tempPath, stashedAt, stashedAt);
    linkSync(tempPath, path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  } finally {
    rmSync(tempPath, { force: true });
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * One-time migration of the legacy single-list `pending-queue.json` into
 * per-block files. Entries are published in list order without ever replacing a
 * file, before the legacy list is deleted: a crash or write failure leaves the
 * list in place, an id that already has a file (a retry, or a newer stash of
 * that block) is skipped, and the list is only removed once every valid entry
 * is durable on its own.
 *
 * This runs from reads, so a read may upgrade legacy storage in place (the
 * owned setup lane); callers must not assume reading is side-effect free.
 */
function migrateLegacyPendingQueue(sessionId: string): void {
  const legacyPath = getLiveLegacyPendingPath(sessionId);
  if (!existsSync(legacyPath)) return;
  let raw: string;
  let legacyMtimeMs: number;
  try {
    raw = readFileSync(legacyPath, "utf8");
    legacyMtimeMs = statSync(legacyPath).mtimeMs;
  } catch (error) {
    if (missingPath(error)) return;
    throw new LiveStoreError(
      "io",
      `legacy pending queue is unreadable: ${errorText(error)}`,
      legacyPath
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new LiveStoreError("corrupt", "legacy pending queue is not valid JSON", legacyPath);
  }
  const entries =
    parsed !== null && typeof parsed === "object"
      ? (parsed as { blocks?: unknown }).blocks
      : undefined;
  if (!Array.isArray(entries)) {
    throw new LiveStoreError("corrupt", "legacy pending queue is missing blocks", legacyPath);
  }
  entries.forEach((entry, index) => {
    const record = (entry ?? {}) as {
      descriptor?: unknown;
      prepared?: unknown;
      backfill?: unknown;
    };
    // Invalid entries were dropped by the legacy reader too.
    if (validateLiveBlockDescriptor(record.descriptor).length > 0) return;
    const block: LivePendingBlock = {
      descriptor: record.descriptor as LiveBlockDescriptor,
      ...(record.prepared !== undefined ? { prepared: record.prepared } : {}),
      ...(record.backfill === true ? { backfill: true } : {}),
    };
    const path = getLivePendingBlockPath(sessionId, block.descriptor.block_id);
    // Stamped from the legacy file's own age and list position, so migrated
    // work still drains before anything stashed after the migration. The stamp
    // travels with the temp inode, before the destination is visible.
    const stashedAt = new Date(legacyMtimeMs + index * LEGACY_PENDING_ORDER_STEP_MS);
    try {
      // A retry (or a newer stash of the same block, which wins by policy)
      // keeps the existing file; this never replaces what it did not write.
      publishPendingBlockIfAbsent(path, block, stashedAt);
    } catch (error) {
      throw new LiveStoreError(
        "io",
        `legacy pending entry could not be written: ${errorText(error)}`,
        path
      );
    }
  });
  try {
    rmSync(legacyPath, { force: true });
  } catch {
    // Every entry is durable; keep the list so a retry can finish the unlink.
    throw new LiveStoreError("io", "legacy pending queue could not be removed", legacyPath);
  }
}

/**
 * Preserved settled blocks in drain order, plus the files that could not be read.
 *
 * Only a missing pending directory means no preserved work. Anything else that
 * stops the pending path from being listed or read (a pending path that is a
 * file, a permission failure, a legacy list) fails closed, and an unreadable or
 * corrupt block file stays in `items` where it stands instead of disappearing:
 * work after it must never drain past it.
 *
 * Not side-effect free: this may migrate a legacy `pending-queue.json` in place
 * (owned setup lane semantics), so even a read-only caller can upgrade storage.
 */
export function readLivePendingBlocks(sessionId: string): LivePendingWork {
  assertSafeSegment("session id", sessionId);
  migrateLegacyPendingQueue(sessionId);
  const dir = getLivePendingDir(sessionId);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (error) {
    if (absentPath(error)) return { items: [], blocks: [], failures: [] };
    throw new LiveStoreError(
      "io",
      `pending work directory is unreadable: ${errorText(error)}`,
      dir
    );
  }
  // Stash order is the drain order; it is the file's mtime, since there is no
  // shared list to record a sequence. The block id breaks an exact tie.
  const ordered: Array<{ name: string; stashedAt: bigint }> = [];
  for (const name of names) {
    if (name.startsWith(".") || !name.endsWith(".json")) continue;
    try {
      ordered.push({ name, stashedAt: statSync(join(dir, name), { bigint: true }).mtimeNs });
    } catch (error) {
      // Drained by another process between the listing and the stat. Anything
      // else (e.g. the directory replaced by a file) is unknown storage.
      if (absentPath(error)) continue;
      throw new LiveStoreError(
        "io",
        `pending block is unreadable: ${errorText(error)}`,
        join(dir, name)
      );
    }
  }
  ordered.sort((left, right) => {
    if (left.stashedAt !== right.stashedAt) return left.stashedAt < right.stashedAt ? -1 : 1;
    return left.name.localeCompare(right.name);
  });
  const items: LivePendingItem[] = [];
  for (const { name } of ordered) {
    const path = join(dir, name);
    try {
      items.push({ kind: "block", block: parseStoredPendingBlock(readJsonFile(path), path) });
    } catch (error) {
      // Drained by another process while this one was reading.
      if (error instanceof LiveStoreError && error.code === "not-found") continue;
      if (!(error instanceof LiveStoreError)) throw error;
      items.push({ kind: "failure", path, error });
    }
  }
  return {
    items,
    blocks: items.flatMap((item) => (item.kind === "block" ? [item.block] : [])),
    failures: items.flatMap((item) =>
      item.kind === "failure" ? [{ path: item.path, error: item.error }] : []
    ),
  };
}

/**
 * Durably preserve a settled block until it can be enqueued. Claim-free.
 *
 * This never reads pending work: a stash only creates or replaces this block's
 * own file, so a concurrent stash or drain from another process on the same
 * session file cannot be overwritten and cannot stop the write. A re-stash
 * replaces the file with the newest snapshot (moving it to the end of the drain
 * order), and a legacy `pending-queue.json` list is fanned out by the next read.
 */
export function stashLivePendingBlock(sessionId: string, block: LivePendingBlock): void {
  const path = getLivePendingBlockPath(sessionId, block.descriptor.block_id);
  atomicWriteFileSync(path, serializeLivePendingBlock(block));
}

/** Drop a preserved block once its work is queued or preserved elsewhere. */
export function removeLivePendingBlock(sessionId: string, blockId: string): void {
  assertSafeSegment("block id", blockId);
  rmSync(getLivePendingBlockPath(sessionId, blockId), { force: true });
}

function liveAttemptDirName(attempt: number): string {
  if (!Number.isSafeInteger(attempt) || attempt < 1) {
    throw new LiveStoreError("invalid-argument", "attempt must be a positive integer");
  }
  return String(attempt).padStart(6, "0");
}

function liveAttemptDir(sessionId: string, blockId: string, attempt: number): string {
  return join(getLiveBlockDir(sessionId, blockId), "attempts", liveAttemptDirName(attempt));
}

/** Resolve a stored block-relative path, refusing traversal outside the block. */
function resolveBlockRelative(blockDir: string, relativePath: unknown): string {
  if (typeof relativePath !== "string" || relativePath.length === 0) {
    throw new LiveStoreError("corrupt", "artifact path must be a non-empty string");
  }
  if (relativePath.includes("\0") || relativePath.includes("\\")) {
    throw new LiveStoreError("corrupt", `unsafe artifact path ${relativePath}`);
  }
  const root = resolve(blockDir);
  const resolved = resolve(root, relativePath);
  if (resolved !== root && !resolved.startsWith(root + sep)) {
    throw new LiveStoreError("corrupt", `artifact path escapes the block: ${relativePath}`);
  }
  return resolved;
}

function blockRelative(blockDir: string, absolutePath: string): string {
  const root = resolve(blockDir);
  const resolved = resolve(absolutePath);
  return resolved.slice(root.length + 1);
}

// ---------------------------------------------------------------------------
// JSON helpers
// ---------------------------------------------------------------------------

function readJsonFile(filePath: string): unknown {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // ENOENT means no such file; ENOTDIR means a path component is not a
    // directory, so the file cannot exist. Every other failure (EACCES, EIO, …)
    // leaves an artifact that may well hold data, and must never be reported as
    // absent: callers treat `not-found` as "no artifact" and write over it.
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new LiveStoreError("not-found", "artifact is missing", filePath);
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new LiveStoreError("io", `artifact is unreadable: ${detail}`, filePath);
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new LiveStoreError("corrupt", "artifact is not valid JSON", filePath);
  }
}

/** Append one human-readable diagnostic line; never parsed for recovery. */
export function logLiveExtraction(
  sessionId: string,
  level: "INFO" | "WARN" | "ERROR",
  message: string
): void {
  const path = getLiveLogPath(sessionId);
  mkdirSync(getLiveMethodDir(sessionId), { recursive: true });
  const line = `${formatLocalTime(new Date())} ${level.padEnd(5)} ${message}\n`;
  appendFileSync(path, line);
}

// ---------------------------------------------------------------------------
// Claim ownership
// ---------------------------------------------------------------------------

/**
 * Reject an unowned mutation. When a claim is supplied it must match the active
 * claim. When omitted, any active claim (including a stale one that only the
 * shared `acquireClaim` recovery path may retire) blocks the write.
 */
function assertClaimOwnership(sessionId: string, claim?: ExtractionClaim): void {
  const active = readActiveClaim(sessionId);
  if (claim) {
    if (!active || active.claimId !== claim.claimId) {
      throw new LiveStoreError(
        "not-owner",
        "refusing to write live extraction work: supplied claim is not active"
      );
    }
    return;
  }
  if (active) {
    throw new LiveStoreError(
      "not-owner",
      "refusing to write live extraction work while another claim is active"
    );
  }
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

function emptyLiveState(sessionId: string, extractionId: string, now: string): LiveExtractionState {
  return {
    version: 1,
    method: LIVE_EXTRACTION_METHOD,
    session_id: sessionId,
    extraction_id: extractionId,
    status: "active",
    created_at: now,
    updated_at: now,
    blocks: [],
    extracted_ranges: [],
    memories: [],
    covered_marker_ids: [],
    invalidated_blocks: [],
    errors: [],
    receipt: null,
  };
}

function normalizeStatus(value: unknown): LiveBlockStatus | undefined {
  // Pre-release layouts called the pre-request state "queued"; accept it on
  // read so a live state written by an earlier build still loads.
  if (value === "queued") return "reserved";
  return typeof value === "string" && BLOCK_STATUSES.has(value)
    ? (value as LiveBlockStatus)
    : undefined;
}

function validateMemoryRef(value: unknown): string[] {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return ["memory ref must be an object"];
  }
  const record = value as Record<string, unknown>;
  const errors: string[] = [];
  if (typeof record.chunk_id !== "string" || !SHA256_RE.test(record.chunk_id)) {
    errors.push("memory ref chunk_id must be sha256:<64 hex>");
  }
  if (!Number.isSafeInteger(record.memory_id))
    errors.push("memory ref memory_id must be an integer");
  return errors;
}

function validateMemoryChanges(value: unknown): string[] {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return ["memory changes must be an object"];
  }
  const record = value as Record<string, unknown>;
  const errors: string[] = [];
  for (const key of ["created", "updated", "removed"] as const) {
    const refs = record[key];
    if (!Array.isArray(refs)) {
      errors.push(`memory changes.${key} must be an array`);
      continue;
    }
    refs.forEach((ref, index) => {
      for (const error of validateMemoryRef(ref)) {
        errors.push(`memory changes.${key}[${index}]: ${error}`);
      }
    });
  }
  return errors;
}

function validateCommittedBlock(value: unknown): string[] {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return ["committed block must be an object"];
  }
  const record = value as Record<string, unknown>;
  const errors: string[] = [];
  if (!isSafePathSegment(record.block_id))
    errors.push("committed block_id must be a safe identifier");
  if (typeof record.chunk_id !== "string" || !SHA256_RE.test(record.chunk_id)) {
    errors.push("committed chunk_id must be sha256:<64 hex>");
  }
  if (
    record.attempt !== undefined &&
    (!Number.isSafeInteger(record.attempt) || (record.attempt as number) < 1)
  ) {
    errors.push("committed attempt must be a positive safe integer");
  }
  errors.push(...validateMemoryChanges(record.changes));
  return errors;
}

function validateAttemptPointer(value: unknown): string[] {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return ["attempt pointer must be an object"];
  }
  const record = value as Record<string, unknown>;
  const errors: string[] = [];
  if (!Number.isSafeInteger(record.attempt) || (record.attempt as number) < 1) {
    errors.push("attempt pointer attempt must be a positive integer");
  }
  if (typeof record.artifact_path !== "string" || record.artifact_path.length === 0) {
    errors.push("attempt pointer artifact_path must be a non-empty string");
  }
  if (!normalizeStatus(record.status)) {
    errors.push("attempt pointer status is invalid");
  }
  if (typeof record.created_at !== "string" || record.created_at.length === 0) {
    errors.push("attempt pointer created_at must be a non-empty timestamp");
  }
  if (record.output_path !== undefined && typeof record.output_path !== "string") {
    errors.push("attempt pointer output_path must be a string when set");
  }
  if (record.failure_path !== undefined && typeof record.failure_path !== "string") {
    errors.push("attempt pointer failure_path must be a string when set");
  }
  if (record.superseded !== undefined && typeof record.superseded !== "boolean") {
    errors.push("attempt pointer superseded must be a boolean when set");
  }
  return errors;
}

function validateQueueBlock(value: unknown): string[] {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return ["queue block must be an object"];
  }
  const record = value as Record<string, unknown>;
  const errors: string[] = [];
  if (!isSafePathSegment(record.block_id)) errors.push("queue block_id must be a safe identifier");
  if (!normalizeStatus(record.status)) errors.push("queue block status is invalid");
  if (!Number.isSafeInteger(record.attempt) || (record.attempt as number) < 0) {
    errors.push("queue block attempt must be a non-negative integer");
  }
  if (!Array.isArray(record.attempts)) {
    errors.push("queue block attempts must be an array");
  } else {
    record.attempts.forEach((pointer, index) => {
      for (const error of validateAttemptPointer(pointer)) {
        errors.push(`queue block attempts[${index}]: ${error}`);
      }
    });
  }
  if (typeof record.enqueued_at !== "string" || record.enqueued_at.length === 0) {
    errors.push("queue block enqueued_at must be a non-empty timestamp");
  }
  if (record.error !== undefined && typeof record.error !== "string") {
    errors.push("queue block error must be a string when set");
  }
  if (record.claim_id !== undefined && typeof record.claim_id !== "string") {
    errors.push("queue block claim_id must be a string when set");
  }
  if (
    record.redo_pending !== undefined &&
    record.redo_pending !== "redo" &&
    record.redo_pending !== "recovery"
  ) {
    errors.push("queue block redo_pending must be redo or recovery when set");
  }
  if (record.shortened_context !== undefined && record.shortened_context !== true) {
    errors.push("queue block shortened_context must be true when set");
  }
  if (record.committed !== undefined) {
    errors.push(...validateCommittedBlock(record.committed));
  }
  return errors;
}

function validateExtractedRange(value: unknown): string[] {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return ["extracted range must be an object"];
  }
  const record = value as Record<string, unknown>;
  const errors: string[] = [];
  if (!isSafePathSegment(record.block_id)) errors.push("range block_id must be a safe identifier");
  if (typeof record.chunk_id !== "string" || !SHA256_RE.test(record.chunk_id)) {
    errors.push("range chunk_id must be sha256:<64 hex>");
  }
  for (const key of ["start_entry_id", "end_entry_id", "extracted_at"] as const) {
    if (typeof record[key] !== "string" || (record[key] as string).length === 0) {
      errors.push(`range ${key} must be a non-empty string`);
    }
  }
  if (
    !Array.isArray(record.entry_ids) ||
    record.entry_ids.some((id) => typeof id !== "string" || id.length === 0)
  ) {
    errors.push("range entry_ids must be an array of non-empty strings");
  }
  return errors;
}

function validateStateError(value: unknown): string[] {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return ["state error must be an object"];
  }
  const record = value as Record<string, unknown>;
  const errors: string[] = [];
  if (typeof record.component !== "string" || record.component.length === 0) {
    errors.push("state error component must be a non-empty string");
  }
  if (typeof record.message !== "string" || record.message.length === 0) {
    errors.push("state error message must be a non-empty string");
  }
  if (record.block_id !== undefined && !isSafePathSegment(record.block_id)) {
    errors.push("state error block_id must be a path-safe identifier");
  }
  return errors;
}

function validateReceipt(value: unknown): string[] {
  if (value === null) return [];
  if (typeof value !== "object" || Array.isArray(value)) return ["receipt must be an object"];
  const record = value as Record<string, unknown>;
  const errors: string[] = [];
  for (const key of ["archive_sha256", "operation_id", "submitted_at"] as const) {
    if (record[key] !== null && typeof record[key] !== "string") {
      errors.push(`receipt.${key} must be a string or null`);
    }
  }
  if (
    !["not-submitted", "accepted", "committed", "unknown", "failed", "cancelled"].includes(
      String(record.status)
    )
  ) {
    errors.push("receipt.status is invalid");
  }
  return errors;
}

function validateInvalidatedBlock(value: unknown): string[] {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return ["invalidated block must be an object"];
  }
  const record = value as Record<string, unknown>;
  const errors: string[] = [];
  if (!isSafePathSegment(record.block_id)) {
    errors.push("invalidated block_id must be a safe identifier");
  }
  if (typeof record.invalidated_at !== "string" || record.invalidated_at.length === 0) {
    errors.push("invalidated_at must be a non-empty timestamp");
  }
  if (record.reason !== undefined && typeof record.reason !== "string") {
    errors.push("invalidated reason must be a string when set");
  }
  return errors;
}

/** Structural validation of the live state file. */
export function validateLiveState(value: unknown): string[] {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return ["state must be an object"];
  }
  const record = value as Record<string, unknown>;
  const errors: string[] = [];
  if (record.version !== 1) errors.push("state version must be 1");
  if (record.method !== LIVE_EXTRACTION_METHOD) {
    errors.push(`state.method must be ${LIVE_EXTRACTION_METHOD}`);
  }
  if (!isSafePathSegment(record.session_id)) errors.push("state.session_id must be safe");
  if (!isValidExtractionId(record.extraction_id))
    errors.push("state.extraction_id must be a valid extraction id");
  if (record.status !== "active" && record.status !== "extracted") {
    errors.push("state.status must be active or extracted");
  }
  for (const key of ["created_at", "updated_at"] as const) {
    if (typeof record[key] !== "string" || (record[key] as string).length === 0) {
      errors.push(`state.${key} must be a non-empty timestamp`);
    }
  }
  const seen = new Set<string>();
  if (!Array.isArray(record.blocks)) {
    errors.push("state.blocks must be an array");
  } else {
    record.blocks.forEach((block, index) => {
      for (const error of validateQueueBlock(block))
        errors.push(`state.blocks[${index}]: ${error}`);
      const blockId = (block as Record<string, unknown>)?.block_id;
      if (typeof blockId === "string") {
        if (seen.has(blockId)) errors.push(`state.blocks[${index}] ${blockId} is duplicated`);
        seen.add(blockId);
      }
    });
  }
  const rangeBlocks = new Set<string>();
  if (!Array.isArray(record.extracted_ranges)) {
    errors.push("state.extracted_ranges must be an array");
  } else {
    record.extracted_ranges.forEach((range, index) => {
      for (const error of validateExtractedRange(range)) {
        errors.push(`state.extracted_ranges[${index}]: ${error}`);
      }
      const blockId = (range as Record<string, unknown>)?.block_id;
      if (typeof blockId === "string") {
        if (rangeBlocks.has(blockId)) {
          errors.push(`state.extracted_ranges[${index}] ${blockId} is duplicated`);
        }
        rangeBlocks.add(blockId);
      }
    });
  }
  if (!Array.isArray(record.memories)) errors.push("state.memories must be an array");
  if (
    !Array.isArray(record.covered_marker_ids) ||
    record.covered_marker_ids.some((id) => typeof id !== "string" || id.length === 0)
  ) {
    errors.push("state.covered_marker_ids must be an array of non-empty strings");
  }
  if (record.backfill_pending !== undefined && record.backfill_pending !== true) {
    errors.push("state.backfill_pending must be true when set");
  }
  if (record.invalidated_blocks !== undefined) {
    if (!Array.isArray(record.invalidated_blocks)) {
      errors.push("state.invalidated_blocks must be an array");
    } else {
      record.invalidated_blocks.forEach((block, index) => {
        for (const detail of validateInvalidatedBlock(block)) {
          errors.push(`state.invalidated_blocks[${index}]: ${detail}`);
        }
      });
    }
  }
  if (!Array.isArray(record.errors)) {
    errors.push("state.errors must be an array");
  } else {
    record.errors.forEach((error, index) => {
      for (const detail of validateStateError(error)) {
        errors.push(`state.errors[${index}]: ${detail}`);
      }
    });
  }
  errors.push(...validateReceipt(record.receipt));
  return errors;
}

function readLiveState(sessionId: string): LiveExtractionState {
  const path = getLiveStatePath(sessionId);
  const parsed = readJsonFile(path);
  // Pre-release states predate the invalidation list; normalize before validation.
  if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
    const record = parsed as Record<string, unknown>;
    if (record.invalidated_blocks === undefined) record.invalidated_blocks = [];
    if (record.receipt === undefined) record.receipt = null;
    if (Array.isArray(record.memories)) {
      record.memories = (record.memories as LiveMemory[]).map(foldLegacyMemory);
    }
  }
  const errors = validateLiveState(parsed);
  if (errors.length > 0) {
    throw new LiveStoreError("corrupt", `invalid live state: ${errors.join("; ")}`, path);
  }
  const state = parsed as LiveExtractionState;
  // Normalize any pre-release status name in one pass.
  state.blocks = state.blocks.map((block) => ({
    ...block,
    status: normalizeStatus(block.status) as LiveBlockStatus,
    attempts: block.attempts.map((pointer) => ({
      ...pointer,
      status: normalizeStatus(pointer.status) as LiveBlockStatus,
    })),
  }));
  state.invalidated_blocks = state.invalidated_blocks ?? [];
  return state;
}

function writeLiveState(sessionId: string, state: LiveExtractionState): void {
  const errors = validateLiveState(state);
  if (errors.length > 0) {
    throw new LiveStoreError("invalid-argument", `invalid live state: ${errors.join("; ")}`);
  }
  atomicWriteJsonSync(getLiveStatePath(sessionId), state);
}

function updateLiveState(
  sessionId: string,
  update: (state: LiveExtractionState) => LiveExtractionState
): LiveExtractionState {
  const next = update(readLiveState(sessionId));
  writeLiveState(sessionId, next);
  return next;
}

/** Read the atomic live state, failing closed on corruption or absence. */
export function readLiveStateFile(sessionId: string): LiveExtractionState {
  assertSafeSegment("session id", sessionId);
  return readLiveState(sessionId);
}

/**
 * Update the reserved archive/operation receipt slot atomically. The publishing
 * lane owns when a receipt is written; extraction only preserves the slot.
 */
export function updateLiveArchiveReceipt(
  sessionId: string,
  receipt: LiveArchiveReceipt,
  options: LiveWriteOptions = {}
): LiveExtractionState {
  assertSafeSegment("session id", sessionId);
  assertClaimOwnership(sessionId, options.claim);
  requireLiveExtractionId(sessionId, options.extractionId);
  const now = (options.now ?? new Date()).toISOString();
  return updateLiveState(sessionId, (state) => ({
    ...state,
    receipt,
    updated_at: now,
  }));
}

/** Record the ingestion pending markers an accepted archive cleared. */
export function setLiveCoveredMarkerIds(
  sessionId: string,
  markerIds: readonly string[],
  options: LiveWriteOptions = {}
): LiveExtractionState {
  assertSafeSegment("session id", sessionId);
  assertClaimOwnership(sessionId, options.claim);
  requireLiveExtractionId(sessionId, options.extractionId);
  if (markerIds.some((id) => typeof id !== "string" || id.length === 0)) {
    throw new LiveStoreError("invalid-argument", "marker ids must be non-empty strings");
  }
  const now = (options.now ?? new Date()).toISOString();
  return updateLiveState(sessionId, (state) => ({
    ...state,
    // Cumulative: earlier accepted archives cleared their markers too.
    covered_marker_ids: [...new Set([...state.covered_marker_ids, ...markerIds])],
    updated_at: now,
  }));
}

// ---------------------------------------------------------------------------
// Invalidation
// ---------------------------------------------------------------------------

/**
 * Soft-invalidate committed memory blocks. Nothing is deleted or mutated; the
 * block and its memories stay visible and are excluded from future archives.
 */
export function invalidateLiveBlocks(
  sessionId: string,
  blockIds: readonly string[],
  options: LiveWriteOptions & { reason?: string } = {}
): { state: LiveExtractionState; invalidated: string[] } {
  assertSafeSegment("session id", sessionId);
  assertClaimOwnership(sessionId, options.claim);
  requireLiveExtractionId(sessionId, options.extractionId);
  const state = readLiveState(sessionId);
  const committed = new Set(state.extracted_ranges.map((range) => range.block_id));
  const already = new Set(state.invalidated_blocks.map((block) => block.block_id));
  const now = (options.now ?? new Date()).toISOString();
  const invalidated = [...new Set(blockIds)].filter(
    (blockId) => committed.has(blockId) && !already.has(blockId)
  );
  if (invalidated.length === 0) return { state, invalidated };
  const next: LiveExtractionState = {
    ...state,
    invalidated_blocks: [
      ...state.invalidated_blocks,
      ...invalidated.map((blockId) => ({
        block_id: blockId,
        invalidated_at: now,
        ...(options.reason ? { reason: options.reason } : {}),
      })),
    ],
    updated_at: now,
  };
  writeLiveState(sessionId, next);
  logLiveExtraction(sessionId, "WARN", `Invalidated live block(s): ${invalidated.join(", ")}`);
  return { state: next, invalidated };
}

/** Block ids soft-invalidated for this session, in invalidation order. */
export function liveInvalidatedBlockIds(sessionId: string): string[] {
  assertSafeSegment("session id", sessionId);
  if (!existsSync(getLiveStatePath(sessionId))) return [];
  return readLiveState(sessionId).invalidated_blocks.map((block) => block.block_id);
}

/**
 * Memory refs excluded by block invalidation: every record a committed block
 * created or updated. The underlying state keeps all records.
 */
export function liveInvalidatedMemoryRefs(sessionId: string): LiveMemoryRef[] {
  assertSafeSegment("session id", sessionId);
  if (!existsSync(getLiveStatePath(sessionId))) return [];
  const state = readLiveState(sessionId);
  if (state.invalidated_blocks.length === 0) return [];
  const seen = new Set<string>();
  const refs: LiveMemoryRef[] = [];
  for (const invalidated of state.invalidated_blocks) {
    let changes = state.blocks.find((block) => block.block_id === invalidated.block_id)?.committed
      ?.changes;
    if (!changes) {
      try {
        changes = readBlockMemories(sessionId, invalidated.block_id)?.changes;
      } catch {
        changes = undefined;
      }
    }
    if (!changes) continue;
    for (const ref of [...changes.created, ...changes.updated]) {
      const key = `${ref.chunk_id}\u0000${ref.memory_id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      refs.push({ chunk_id: ref.chunk_id, memory_id: ref.memory_id });
    }
  }
  return refs;
}

// ---------------------------------------------------------------------------
// Open questions
// ---------------------------------------------------------------------------

function normalizeQuestionStatus(value: unknown): LiveQuestionStatus | undefined {
  // Accept the plan's "acknowledged" wording as the same explicit acknowledgment.
  if (value === "acknowledged" || value === "proceed-without-resolving") {
    return "proceeded-without-resolving";
  }
  return value === "open" ||
    value === "answered" ||
    value === "dismissed" ||
    value === "proceeded-without-resolving"
    ? value
    : undefined;
}

function validateLiveQuestion(value: unknown): string[] {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return ["question must be an object"];
  }
  const record = value as Record<string, unknown>;
  const errors: string[] = [];
  for (const key of ["id", "question", "recorded"] as const) {
    if (typeof record[key] !== "string" || (record[key] as string).length === 0) {
      errors.push(`${key} must be a non-empty string`);
    }
  }
  if (!isSafePathSegment(record.block_id)) errors.push("block_id must be a safe identifier");
  if (!normalizeQuestionStatus(record.status)) errors.push("status is invalid");
  if (
    !Array.isArray(record.source_refs) ||
    record.source_refs.some((ref) => typeof ref !== "string" || ref.length === 0)
  ) {
    errors.push("source_refs must be an array of non-empty strings");
  }
  if (
    record.suggestions !== undefined &&
    (!Array.isArray(record.suggestions) ||
      record.suggestions.some((block) => typeof block !== "string"))
  ) {
    errors.push("suggestions must be an array of strings when set");
  }
  for (const key of ["created_at", "updated_at"] as const) {
    if (typeof record[key] !== "string" || (record[key] as string).length === 0) {
      errors.push(`${key} must be a non-empty timestamp`);
    }
  }
  for (const key of ["answer", "resolved_at", "followup_block_id"] as const) {
    if (record[key] !== undefined && typeof record[key] !== "string") {
      errors.push(`${key} must be a string when set`);
    }
  }
  return errors;
}

/** Structural validation of `questions.json`. */
export function validateLiveQuestionsFile(value: unknown): string[] {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return ["questions file must be an object"];
  }
  const record = value as Record<string, unknown>;
  const errors: string[] = [];
  if (record.version !== 1) errors.push("questions version must be 1");
  if (!Array.isArray(record.questions)) {
    errors.push("questions must be an array");
  } else {
    const seen = new Set<string>();
    record.questions.forEach((question, index) => {
      for (const error of validateLiveQuestion(question)) {
        errors.push(`questions[${index}]: ${error}`);
      }
      const id = (question as Record<string, unknown>)?.id;
      if (typeof id === "string") {
        if (seen.has(id)) errors.push(`questions[${index}] ${id} is duplicated`);
        seen.add(id);
      }
    });
  }
  return errors;
}

/** Read and validate `questions.json`; a missing file is an empty list. */
export function readLiveQuestions(sessionId: string): LiveQuestionsFile {
  assertSafeSegment("session id", sessionId);
  const path = getLiveQuestionsPath(sessionId);
  if (!existsSync(path)) return { version: 1, questions: [] };
  const parsed = readJsonFile(path);
  if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
    const record = parsed as Record<string, unknown>;
    if (record.version === undefined) record.version = 1;
  }
  const errors = validateLiveQuestionsFile(parsed);
  if (errors.length > 0) {
    throw new LiveStoreError("corrupt", `invalid live questions: ${errors.join("; ")}`, path);
  }
  const file = parsed as LiveQuestionsFile;
  file.questions = file.questions.map((question) => ({
    ...question,
    status: normalizeQuestionStatus(question.status) as LiveQuestionStatus,
  }));
  return file;
}

function writeLiveQuestions(
  sessionId: string,
  file: LiveQuestionsFile,
  options: LiveWriteOptions = {}
): void {
  assertClaimOwnership(sessionId, options.claim);
  requireLiveExtractionId(sessionId, options.extractionId);
  const errors = validateLiveQuestionsFile(file);
  if (errors.length > 0) {
    throw new LiveStoreError("invalid-argument", `invalid live questions: ${errors.join("; ")}`);
  }
  atomicWriteJsonSync(getLiveQuestionsPath(sessionId), file);
}

/**
 * Persist the questions a committed extraction recorded. A redo replaces that
 * block's still-open questions and preserves answered/dismissed history.
 */
export function applyCommittedLiveQuestions(
  sessionId: string,
  blockId: string,
  drafts: readonly LiveQuestionDraft[],
  options: LiveWriteOptions = {}
): LiveQuestionsFile {
  const now = (options.now ?? new Date()).toISOString();
  const existing = readLiveQuestions(sessionId).questions;
  // A commit replaces that block's still-open questions (reroll or retry) and
  // preserves user-resolved history.
  const preserved = existing.filter(
    (question) => question.block_id !== blockId || question.status !== "open"
  );
  let nextIndex = 1;
  for (const question of preserved) {
    if (question.block_id !== blockId) continue;
    const match = /:q(\d+)$/.exec(question.id);
    if (match) nextIndex = Math.max(nextIndex, Number(match[1]) + 1);
  }
  const recorded: LiveQuestion[] = drafts.map((draft, index) => ({
    ...draft,
    id: `${blockId}:q${nextIndex + index}`,
    block_id: blockId,
    status: "open",
    created_at: now,
    updated_at: now,
  }));
  const file: LiveQuestionsFile = { version: 1, questions: [...preserved, ...recorded] };
  writeLiveQuestions(sessionId, file, options);
  return file;
}

/** Mark answered questions resolved after their follow-up extraction commits. */
export function markLiveQuestionsResolved(
  sessionId: string,
  questionIds: readonly string[],
  blockId: string,
  options: LiveWriteOptions = {}
): LiveQuestionsFile {
  const now = (options.now ?? new Date()).toISOString();
  const ids = new Set(questionIds);
  const file = readLiveQuestions(sessionId);
  file.questions = file.questions.map((question) =>
    ids.has(question.id)
      ? {
          ...question,
          resolved_at: now,
          followup_block_id: blockId,
          updated_at: now,
        }
      : question
  );
  writeLiveQuestions(sessionId, file, options);
  return file;
}

// ---------------------------------------------------------------------------
// Method-aware resolution
// ---------------------------------------------------------------------------

/** All live extraction ids: zero or one in the incremental layout. */
export function listLiveRuns(sessionId: string): string[] {
  assertSafeSegment("session id", sessionId);
  if (!existsSync(getLiveStatePath(sessionId))) return [];
  try {
    return [readLiveState(sessionId).extraction_id];
  } catch {
    return [];
  }
}

/** Latest (only) live extraction id, or null when none exists. */
export function findLatestLiveRun(sessionId: string): string | null {
  const runs = listLiveRuns(sessionId);
  return runs.length > 0 ? (runs[runs.length - 1] as string) : null;
}

/** Resolve the live extraction id, or null when the session has no live state. */
export function resolveLiveExtractionId(sessionId: string, extractionId?: string): string | null {
  assertSafeSegment("session id", sessionId);
  if (extractionId !== undefined) assertExtractionId(extractionId);
  if (!existsSync(getLiveStatePath(sessionId))) {
    if (extractionId !== undefined) {
      throw new LiveStoreError("not-found", `extraction ${extractionId} is not a live extraction`);
    }
    return null;
  }
  const state = readLiveState(sessionId);
  if (extractionId !== undefined && extractionId !== state.extraction_id) {
    throw new LiveStoreError("not-found", `extraction ${extractionId} is not a live extraction`);
  }
  return state.extraction_id;
}

function requireLiveExtractionId(sessionId: string, extractionId?: string): string {
  const resolved = resolveLiveExtractionId(sessionId, extractionId);
  if (!resolved) {
    throw new LiveStoreError("not-found", `no live extraction for session ${sessionId}`);
  }
  return resolved;
}

// ---------------------------------------------------------------------------
// Live extraction lifecycle
// ---------------------------------------------------------------------------

/**
 * Return the existing live state, or create it. Creating live state never
 * touches another method's subtree or the shared `current` pointer.
 */
export function ensureLiveRun(sessionId: string, options: LiveWriteOptions = {}): CreatedLiveRun {
  assertSafeSegment("session id", sessionId);
  assertClaimOwnership(sessionId, options.claim);
  const existing = resolveLiveExtractionId(sessionId, options.extractionId);
  if (existing) {
    return { extractionId: existing, runDir: getLiveMethodDir(sessionId), created: false };
  }
  const now = (options.now ?? new Date()).toISOString();
  const extractionId = createExtractionId(options.now ?? new Date());
  mkdirSync(getLiveBlocksDir(sessionId), { recursive: true });
  writeLiveState(sessionId, emptyLiveState(sessionId, extractionId, now));
  atomicWriteJsonSync(getLiveQuestionsPath(sessionId), { version: 1, questions: [] });
  logLiveExtraction(sessionId, "INFO", "Live extraction state created");
  return { extractionId, runDir: getLiveMethodDir(sessionId), created: true };
}

// ---------------------------------------------------------------------------
// Queue
// ---------------------------------------------------------------------------

/** Load the atomic FIFO queue. Missing state is empty; corrupt state fails. */
export function loadLiveQueue(sessionId: string, extractionId?: string): LiveQueueIndex {
  assertSafeSegment("session id", sessionId);
  const resolved = resolveLiveExtractionId(sessionId, extractionId);
  if (!resolved) return { version: 1, session_id: sessionId, extraction_id: "", blocks: [] };
  const state = readLiveState(sessionId);
  return {
    version: 1,
    session_id: state.session_id,
    extraction_id: state.extraction_id,
    blocks: state.blocks,
  };
}

function writeQueueBlocks(
  sessionId: string,
  blocks: LiveQueueBlock[],
  now: string
): LiveExtractionState {
  return updateLiveState(sessionId, (state) => ({
    ...state,
    blocks,
    status: blocks.every((block) => block.status === "complete") ? "extracted" : "active",
    updated_at: now,
  }));
}

function findQueueBlock(queue: LiveQueueIndex, blockId: string): LiveQueueBlock {
  const block = queue.blocks.find((candidate) => candidate.block_id === blockId);
  if (!block) throw new LiveStoreError("not-found", `live queue block ${blockId} not found`);
  return block;
}

// ---------------------------------------------------------------------------
// Descriptor / source / task artifacts
// ---------------------------------------------------------------------------

function persistedDescriptor(descriptor: LiveBlockDescriptor): Record<string, unknown> {
  const { source_chunk: _chunk, ...rest } = descriptor;
  return rest;
}

/** Persist only the authoritative chunk fields; no positional source map. */
function sealLiveChunk(chunk: LiveSourceChunk): Record<string, unknown> {
  const { source_units: _units, ...rest } = chunk;
  return rest;
}

/** Rehydrate the in-memory positional view shared record validation expects. */
function hydrateLiveChunk(parsed: unknown): LiveSourceChunk {
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new LiveStoreError("corrupt", "source chunk must be an object");
  }
  const record = parsed as Record<string, unknown>;
  if (!Array.isArray(record.source_units)) {
    const content = Array.isArray(record.content) ? record.content : [];
    record.source_units = content.map((_entry, index) => ({ message_index: index }));
  }
  return record as unknown as LiveSourceChunk;
}

/** Read and validate an immutable block descriptor. */
export function readLiveDescriptor(
  sessionId: string,
  blockId: string,
  options: LiveReadOptions = {}
): LiveBlockDescriptor {
  requireLiveExtractionId(sessionId, options.extractionId);
  const path = join(getLiveBlockDir(sessionId, blockId), "descriptor.json");
  const parsed = readJsonFile(path);
  const errors = validateLiveBlockDescriptor(parsed);
  if (errors.length > 0) {
    throw new LiveStoreError("corrupt", `invalid live descriptor: ${errors.join("; ")}`, path);
  }
  const descriptor = parsed as LiveBlockDescriptor;
  if (descriptor.block_id !== blockId) {
    throw new LiveStoreError(
      "corrupt",
      `descriptor block_id ${descriptor.block_id} does not match ${blockId}`
    );
  }
  return descriptor;
}

/** Read and validate an immutable block source chunk. */
export function readLiveSourceChunk(
  sessionId: string,
  blockId: string,
  options: LiveReadOptions = {}
): LiveSourceChunk {
  requireLiveExtractionId(sessionId, options.extractionId);
  const path = join(getLiveBlockDir(sessionId, blockId), "chunk.json");
  const parsed = hydrateLiveChunk(readJsonFile(path));
  assertValidLiveSourceChunk(parsed);
  return parsed;
}

/** Read the frozen extraction task for an block. */
export function readLiveExtractionTask(sessionId: string, blockId: string): LiveExtractionTask {
  return readJsonFile(
    join(getLiveBlockDir(sessionId, blockId), "extraction-task.json")
  ) as LiveExtractionTask;
}

/**
 * Merge fields into an block's extraction task. The initial task is written at
 * enqueue time, before the queue block is durable; the pipeline adds the
 * rendered instructions before the first request.
 */
export function updateLiveExtractionTask(
  sessionId: string,
  blockId: string,
  patch: Partial<Pick<LiveExtractionTask, "instructions" | "prompt">>,
  now: Date = new Date()
): LiveExtractionTask {
  const path = join(getLiveBlockDir(sessionId, blockId), "extraction-task.json");
  const current = readJsonFile(path) as LiveExtractionTask;
  const next: LiveExtractionTask = { ...current, ...patch, updated_at: now.toISOString() };
  atomicWriteJsonSync(path, next);
  return next;
}

/**
 * Verify that a queued block's source session still exists and matches the
 * descriptor identity/boundary entries, re-applying the file-wide
 * `hindsight-ignore-prior` cutoff. Missing or excluded source is a block.
 */
export function verifyLiveBlockSource(
  sessionId: string,
  blockId: string,
  options: LiveReadOptions = {}
): { ok: boolean; errors: string[] } {
  let descriptor: LiveBlockDescriptor;
  try {
    descriptor = readLiveDescriptor(sessionId, blockId, options);
  } catch (error) {
    return { ok: false, errors: [error instanceof Error ? error.message : String(error)] };
  }
  let parsed: ReturnType<typeof parseSessionFile>;
  try {
    parsed = parseSessionFile(descriptor.source_session_file);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      errors: [
        `source session file ${descriptor.source_session_file} is unavailable (${detail}); ` +
          `queued live extraction block ${blockId} is blocked and must not extract only the tail`,
      ],
    };
  }
  const entryIds = new Set(parsed.entries.map((entry) => entry.id));
  const errors = validateDescriptorAgainstSession(descriptor, {
    headerId: parsed.header.id,
    entryIds,
  });
  try {
    const eligible = new Set(sourceEntriesAfterBoundary(parsed.entries).map((entry) => entry.id));
    for (const id of descriptor.native_entry_ids) {
      if (!eligible.has(id)) {
        errors.push(`descriptor entry ${id} is before the file-wide source boundary`);
      }
    }
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }
  return { ok: errors.length === 0, errors };
}

// ---------------------------------------------------------------------------
// Enqueue
// ---------------------------------------------------------------------------

function buildExtractionTask(
  descriptor: LiveBlockDescriptor,
  chunk: LiveSourceChunk,
  now: string
): LiveExtractionTask {
  const firstTimestamp = chunk.timestamps.find((value): value is string => Boolean(value)) ?? null;
  const lastTimestamp =
    [...chunk.timestamps].reverse().find((value): value is string => Boolean(value)) ?? null;
  return {
    version: 1,
    block_id: descriptor.block_id,
    chunk_id: chunk.chunk_id,
    method: LIVE_EXTRACTION_METHOD,
    created_at: now,
    updated_at: now,
    boundaries: {
      start_entry_id: descriptor.start_entry_id,
      end_entry_id: descriptor.end_entry_id,
      current_anchor_entry_id: descriptor.current_anchor_entry_id,
      native_entry_ids: [...descriptor.native_entry_ids],
    },
    time: {
      started_at: firstTimestamp,
      ended_at: lastTimestamp,
      timestamps: [...chunk.timestamps],
    },
    request: descriptor.request as unknown as SafeJsonRecord,
    citation_map: chunk.content.map((entry, index) => {
      const record = entry as { kind?: unknown };
      return {
        content_index: index,
        entry_id: chunk.entry_ids[index] as string,
        kind: typeof record.kind === "string" ? record.kind : "unknown",
        timestamp: chunk.timestamps[index] ?? null,
      };
    }),
  };
}

/**
 * Durably enqueue a settled-range block. The immutable chunk and descriptor and
 * the frozen extraction task are written before the state that references
 * them, so a queued block is always recoverable.
 */
export function enqueueLiveBlock(
  sessionId: string,
  descriptor: LiveBlockDescriptor,
  options: LiveWriteOptions = {}
): LiveQueueBlock {
  assertSafeSegment("session id", sessionId);
  if (descriptor.session_id !== sessionId) {
    throw new LiveStoreError(
      "invalid-argument",
      `descriptor session_id ${descriptor.session_id} does not match ${sessionId}`
    );
  }
  assertClaimOwnership(sessionId, options.claim);
  const chunk = descriptor.source_chunk;
  if (!chunk) {
    throw new LiveStoreError(
      "invalid-argument",
      "enqueueLiveBlock requires the authoritative source chunk"
    );
  }
  const { extractionId } = ensureLiveRun(sessionId, options);
  const effective: LiveBlockDescriptor = {
    ...descriptor,
    extraction_id: extractionId,
    source_chunk_id: descriptor.source_chunk_id ?? chunk.chunk_id,
  };
  const descriptorErrors = validateLiveBlockDescriptor(effective);
  if (descriptorErrors.length > 0) {
    throw new LiveStoreError(
      "invalid-argument",
      `invalid live descriptor: ${descriptorErrors.join("; ")}`
    );
  }
  if (effective.source_chunk_id !== chunk.chunk_id) {
    throw new LiveStoreError("invalid-argument", "descriptor source_chunk_id does not match chunk");
  }
  const state = readLiveState(sessionId);
  if (state.blocks.some((block) => block.block_id === effective.block_id)) {
    throw new LiveStoreError(
      "already-exists",
      `live queue block ${effective.block_id} already exists`
    );
  }
  const now = (options.now ?? new Date()).toISOString();
  const blockDir = getLiveBlockDir(sessionId, effective.block_id);
  mkdirSync(blockDir, { recursive: true });
  writeImmutableFileSync(join(blockDir, "chunk.json"), `${canonicalJson(sealLiveChunk(chunk))}\n`);
  atomicWriteJsonSync(
    join(blockDir, "extraction-task.json"),
    buildExtractionTask(effective, chunk, now)
  );
  writeImmutableFileSync(
    join(blockDir, "descriptor.json"),
    `${canonicalJson(persistedDescriptor(effective))}\n`
  );

  const block: LiveQueueBlock = {
    block_id: effective.block_id,
    status: "reserved",
    attempt: 0,
    attempts: [],
    enqueued_at: now,
  };
  writeQueueBlocks(sessionId, [...state.blocks, block], now);
  logLiveExtraction(sessionId, "INFO", `Queued live block ${effective.block_id}`);
  return block;
}

// ---------------------------------------------------------------------------
// Operation mode
// ---------------------------------------------------------------------------

/** Committed (accepted) block ids: the authority for already-adopted work. */
export function liveAcceptedBlockIds(sessionId: string): ReadonlySet<string> {
  assertSafeSegment("session id", sessionId);
  return new Set(readLiveState(sessionId).extracted_ranges.map((range) => range.block_id));
}

/**
 * Resolve one submission's operation exactly once, from durable state. Resolve
 * before the attempt opens: `redo_pending` on a running block is storage state,
 * not a second source for the mode.
 *
 * A block whose commit is already accepted can only `reroll` (replace its
 * accepted result) or `recover-accepted` (adopt nothing): it can never adopt a
 * second result. Every other block `extract`s once. Unreadable state throws
 * (fail closed); the mode is never guessed.
 */
export function resolveLiveOperationMode(
  block: Pick<LiveQueueBlock, "block_id" | "status" | "redo_pending">,
  accepted: ReadonlySet<string>
): LiveOperationMode {
  if (
    block.status === "complete" ||
    (block.redo_pending === "redo" && block.status !== "running")
  ) {
    return "reroll";
  }
  return accepted.has(block.block_id) ? "recover-accepted" : "extract";
}

// ---------------------------------------------------------------------------
// Status transitions
// ---------------------------------------------------------------------------

export interface MarkRunningOptions extends LiveWriteOptions {
  /** Explicitly allow resuming an interrupted `running` block. */
  allowResume?: boolean;
  /**
   * The resolved operation opening this attempt. Only a `reroll` may reopen a
   * complete block. A reroll sets the durable redo intent (`redo_pending`) here
   * before the attempt starts, so a crash-retried attempt still replaces its
   * result; `persistLiveRedoIntent` is the other writer, keeping the intent when
   * a reroll is blocked or fails before this attempt opens.
   */
  mode?: LiveOperationMode;
}

/**
 * Write an immutable per-attempt record, adopting a compatible leftover from an
 * interrupted earlier attempt of the same block. A crash between the artifact
 * write and the state advance must not wedge retries: the leftover record is
 * the truth and is reused as-is. A record for another block/attempt still fails
 * closed.
 */
function adoptOrWriteImmutableRecord(
  path: string,
  payload: Record<string, unknown>,
  identity: Record<string, unknown>
): Record<string, unknown> {
  if (existsSync(path)) {
    let existing: unknown;
    try {
      existing = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      throw new LiveStoreError("already-exists", "refusing to overwrite immutable artifact", path);
    }
    const record = existing as Record<string, unknown>;
    const compatible =
      typeof existing === "object" &&
      existing !== null &&
      Object.entries(identity).every(([key, value]) => record[key] === value);
    if (!compatible) {
      throw new LiveStoreError("already-exists", "refusing to overwrite immutable artifact", path);
    }
    return record;
  }
  writeImmutableFileSync(path, `${canonicalJson(payload)}\n`);
  return payload;
}

function writeAttemptMarker(
  sessionId: string,
  blockId: string,
  attempt: number,
  now: string
): { markerPath: string; startedAt: string } {
  const dir = liveAttemptDir(sessionId, blockId, attempt);
  mkdirSync(dir, { recursive: true });
  const markerPath = join(dir, "attempt.json");
  const record = adoptOrWriteImmutableRecord(
    markerPath,
    { block_id: blockId, attempt, started_at: now },
    { block_id: blockId, attempt }
  );
  return {
    markerPath,
    startedAt: typeof record.started_at === "string" ? record.started_at : now,
  };
}

function recordStateError(sessionId: string, blockId: string, message: string, now: string): void {
  updateLiveState(sessionId, (state) => ({
    ...state,
    errors: [
      ...state.errors.filter((error) => error.block_id !== blockId),
      { component: "extraction", block_id: blockId, message },
    ],
    updated_at: now,
  }));
}

function clearStateError(sessionId: string, blockId: string, now: string): void {
  updateLiveState(sessionId, (state) => ({
    ...state,
    errors: state.errors.filter((error) => error.block_id !== blockId),
    updated_at: now,
  }));
}

/** Mark an block running and open a fresh, uniquely named attempt. */
export function markLiveBlockRunning(
  sessionId: string,
  blockId: string,
  options: MarkRunningOptions = {}
): LiveQueueBlock {
  assertSafeSegment("session id", sessionId);
  assertSafeSegment("block id", blockId);
  assertClaimOwnership(sessionId, options.claim);
  const extractionId = requireLiveExtractionId(sessionId, options.extractionId);
  const queue = loadLiveQueue(sessionId, extractionId);
  const block = findQueueBlock(queue, blockId);
  if (block.status === "complete" && options.mode !== "reroll") {
    throw new LiveStoreError("invalid-transition", `block ${blockId} is already complete`);
  }
  if (block.status === "running" && !options.allowResume) {
    throw new LiveStoreError(
      "invalid-transition",
      `block ${blockId} is already running; explicit resume is required`
    );
  }
  const now = (options.now ?? new Date()).toISOString();
  const attempt = block.attempt + 1;
  const { markerPath, startedAt } = writeAttemptMarker(sessionId, blockId, attempt, now);
  const blockDir = getLiveBlockDir(sessionId, blockId);
  const next: LiveQueueBlock = {
    ...block,
    status: "running",
    attempt,
    started_at: startedAt,
    ...(options.claim ? { claim_id: options.claim.claimId } : {}),
    ...(options.mode === "reroll" ? { redo_pending: "redo" as const } : {}),
    attempts: [
      ...block.attempts,
      {
        attempt,
        artifact_path: blockRelative(blockDir, markerPath),
        status: "running",
        created_at: startedAt,
      },
    ],
  };
  delete next.error;
  writeQueueBlocks(
    sessionId,
    queue.blocks.map((candidate) => (candidate.block_id === blockId ? next : candidate)),
    now
  );
  clearStateError(sessionId, blockId, now);
  logLiveExtraction(sessionId, "INFO", `Running live block ${blockId} attempt ${attempt}`);
  return next;
}

function setAttemptTerminal(
  block: LiveQueueBlock,
  attempt: number,
  status: LiveBlockStatus,
  patch: Partial<Pick<LiveAttemptPointer, "output_path" | "failure_path">> = {}
): LiveAttemptPointer[] {
  return block.attempts.map((pointer) =>
    pointer.attempt === attempt ? { ...pointer, status, ...patch } : pointer
  );
}

/**
 * Record redo intent on a committed block without opening an attempt, so a
 * failed or interrupted reroll is retried as a reroll. The block's status and
 * attempt history are untouched.
 */
export function persistLiveRedoIntent(
  sessionId: string,
  blockId: string,
  options: LiveWriteOptions = {}
): LiveQueueBlock {
  assertSafeSegment("session id", sessionId);
  assertSafeSegment("block id", blockId);
  assertClaimOwnership(sessionId, options.claim);
  const extractionId = requireLiveExtractionId(sessionId, options.extractionId);
  const queue = loadLiveQueue(sessionId, extractionId);
  const block = findQueueBlock(queue, blockId);
  if (block.redo_pending === "redo") return block;
  const now = (options.now ?? new Date()).toISOString();
  const next: LiveQueueBlock = { ...block, redo_pending: "redo" };
  writeQueueBlocks(
    sessionId,
    queue.blocks.map((candidate) => (candidate.block_id === blockId ? next : candidate)),
    now
  );
  return next;
}

/**
 * Return a committed block that still owes a publish (`redo_pending:
 * "recovery"`) to `complete` once the archive import has been accepted, so it
 * is not reopened for another reroll. Unlike a redo, this only clears the
 * intent; the committed range and memory set are untouched.
 */
export function markLiveBlockReady(
  sessionId: string,
  blockId: string,
  options: LiveWriteOptions = {}
): LiveQueueBlock {
  assertSafeSegment("session id", sessionId);
  assertSafeSegment("block id", blockId);
  assertClaimOwnership(sessionId, options.claim);
  const extractionId = requireLiveExtractionId(sessionId, options.extractionId);
  const queue = loadLiveQueue(sessionId, extractionId);
  const block = findQueueBlock(queue, blockId);
  if (block.redo_pending !== "recovery") return block;
  const now = (options.now ?? new Date()).toISOString();
  const next: LiveQueueBlock = { ...block };
  delete next.redo_pending;
  writeQueueBlocks(
    sessionId,
    queue.blocks.map((candidate) => (candidate.block_id === blockId ? next : candidate)),
    now
  );
  return next;
}

export interface MarkFailedOptions extends LiveWriteOptions {
  error: string;
}

/**
 * Require a committed block that still owes an explicit reroll. A reroll can be
 * blocked before it opens an attempt (bank/config/source guards), and a
 * `complete` block is never scheduled again: that would strand its redo intent
 * forever. This returns it to `reserved` under a fresh attempt so the queue
 * picks it up, preserving the commit and the redo intent; the rerun then
 * replaces the block instead of appending another.
 */
export function requeuePendingRedo(
  sessionId: string,
  blockId: string,
  options: LiveWriteOptions = {}
): LiveQueueBlock {
  assertSafeSegment("session id", sessionId);
  assertSafeSegment("block id", blockId);
  assertClaimOwnership(sessionId, options.claim);
  const extractionId = requireLiveExtractionId(sessionId, options.extractionId);
  const queue = loadLiveQueue(sessionId, extractionId);
  const block = findQueueBlock(queue, blockId);
  if (block.status !== "complete" || block.redo_pending !== "redo") {
    throw new LiveStoreError(
      "invalid-transition",
      `block ${blockId} must be a committed block awaiting a redo (is ${block.status})`
    );
  }
  const now = (options.now ?? new Date()).toISOString();
  const next: LiveQueueBlock = { ...block, status: "reserved" };
  delete next.error;
  delete next.finished_at;
  delete next.claim_id;
  writeQueueBlocks(
    sessionId,
    queue.blocks.map((candidate) => (candidate.block_id === blockId ? next : candidate)),
    now
  );
  logLiveExtraction(
    sessionId,
    "WARN",
    `Live block ${blockId} re-queued to finish its pending redo`
  );
  return next;
}

/** Mark a running block failed and pause later work behind it. */
export function markLiveBlockFailed(
  sessionId: string,
  blockId: string,
  options: MarkFailedOptions
): LiveQueueBlock {
  assertSafeSegment("session id", sessionId);
  assertSafeSegment("block id", blockId);
  if (typeof options.error !== "string" || options.error.length === 0) {
    throw new LiveStoreError("invalid-argument", "failure error must be a non-empty string");
  }
  assertClaimOwnership(sessionId, options.claim);
  const extractionId = requireLiveExtractionId(sessionId, options.extractionId);
  const queue = loadLiveQueue(sessionId, extractionId);
  const block = findQueueBlock(queue, blockId);
  if (block.status !== "running") {
    throw new LiveStoreError(
      "invalid-transition",
      `block ${blockId} must be running to fail (is ${block.status})`
    );
  }
  const now = (options.now ?? new Date()).toISOString();
  const blockDir = getLiveBlockDir(sessionId, blockId);
  const attemptDir = liveAttemptDir(sessionId, blockId, block.attempt);
  mkdirSync(attemptDir, { recursive: true });
  const failurePath = join(attemptDir, "failure.json");
  const failureRecord = adoptOrWriteImmutableRecord(
    failurePath,
    { version: 1, block_id: blockId, attempt: block.attempt, failed_at: now, error: options.error },
    { block_id: blockId, attempt: block.attempt }
  );
  const failureError =
    typeof failureRecord.error === "string" ? failureRecord.error : options.error;
  const failureAt = typeof failureRecord.failed_at === "string" ? failureRecord.failed_at : now;
  const next: LiveQueueBlock = {
    ...block,
    status: "failed",
    error: failureError,
    finished_at: failureAt,
    attempts: setAttemptTerminal(block, block.attempt, "failed", {
      failure_path: blockRelative(blockDir, failurePath),
    }),
  };
  delete next.claim_id;
  writeQueueBlocks(
    sessionId,
    queue.blocks.map((candidate) => (candidate.block_id === blockId ? next : candidate)),
    now
  );
  recordStateError(sessionId, blockId, failureError, failureAt);
  logLiveExtraction(sessionId, "ERROR", `Live block ${blockId} failed: ${failureError}`);
  return next;
}

/** Mark an block blocked on an actionable recovery blocker. */
export function markLiveBlockBlocked(
  sessionId: string,
  blockId: string,
  reason: string,
  options: LiveWriteOptions = {}
): LiveQueueBlock {
  assertSafeSegment("session id", sessionId);
  assertSafeSegment("block id", blockId);
  if (typeof reason !== "string" || reason.length === 0) {
    throw new LiveStoreError("invalid-argument", "block reason must be a non-empty string");
  }
  assertClaimOwnership(sessionId, options.claim);
  const extractionId = requireLiveExtractionId(sessionId, options.extractionId);
  const queue = loadLiveQueue(sessionId, extractionId);
  const block = findQueueBlock(queue, blockId);
  if (block.status === "complete") {
    throw new LiveStoreError("invalid-transition", `block ${blockId} is already complete`);
  }
  const now = (options.now ?? new Date()).toISOString();
  const next: LiveQueueBlock = {
    ...block,
    status: "blocked",
    error: reason,
    finished_at: now,
    attempts:
      block.status === "running"
        ? setAttemptTerminal(block, block.attempt, "blocked")
        : block.attempts,
  };
  delete next.claim_id;
  writeQueueBlocks(
    sessionId,
    queue.blocks.map((candidate) => (candidate.block_id === blockId ? next : candidate)),
    now
  );
  recordStateError(sessionId, blockId, reason, now);
  logLiveExtraction(sessionId, "WARN", `Live block ${blockId} blocked: ${reason}`);
  return next;
}

/**
 * Deterministically reconcile interrupted `running` blocks on reload. The
 * abandoned attempt is preserved as a terminal `failed` pointer, and the block
 * returns to `reserved` so the pipeline automatically starts a fresh attempt
 * with its history/accounting intact. An block whose in-flight attempt belongs
 * to the caller's own claim is left untouched: `/tree` and other lifecycle
 * events never cancel a running extraction in this process. Genuine
 * `failed`/`blocked` blocks are never auto-queued. Callers must hold the shared
 * claim.
 */
export function reconcileLiveQueue(
  sessionId: string,
  options: LiveWriteOptions = {}
): LiveQueueIndex {
  assertSafeSegment("session id", sessionId);
  const extractionId = resolveLiveExtractionId(sessionId, options.extractionId);
  if (!extractionId) return { version: 1, session_id: sessionId, extraction_id: "", blocks: [] };
  assertClaimOwnership(sessionId, options.claim);
  const queue = loadLiveQueue(sessionId, extractionId);
  const now = (options.now ?? new Date()).toISOString();
  let changed = false;
  const blocks = queue.blocks.map((block) => {
    if (block.status !== "running") return block;
    // A different (or absent) claim owns this attempt, so the process that
    // opened it is gone: the attempt was interrupted by an actual crash.
    if (options.claim && block.claim_id === options.claim.claimId) return block;
    changed = true;
    return requeueInterruptedBlock(sessionId, block);
  });
  if (!changed) return queue;
  writeQueueBlocks(sessionId, blocks, now);
  for (const block of blocks) {
    if (block.status === "reserved") clearStateError(sessionId, block.block_id, now);
  }
  logLiveExtraction(sessionId, "WARN", "Requeued interrupted live blocks");
  return { ...queue, blocks };
}

/**
 * Preserve an interrupted attempt as terminal `failed` and return the block to
 * `reserved` for a fresh automatic attempt. Idempotent: a rerun adopts the
 * existing failure artifact by its `{block_id, attempt}` identity.
 */
function requeueInterruptedBlock(sessionId: string, block: LiveQueueBlock): LiveQueueBlock {
  const blockDir = getLiveBlockDir(sessionId, block.block_id);
  const attemptDir = liveAttemptDir(sessionId, block.block_id, block.attempt);
  mkdirSync(attemptDir, { recursive: true });
  const failurePath = join(attemptDir, "failure.json");
  adoptOrWriteImmutableRecord(
    failurePath,
    {
      version: 1,
      block_id: block.block_id,
      attempt: block.attempt,
      failed_at: new Date().toISOString(),
      error: "interrupted before completion",
    },
    { block_id: block.block_id, attempt: block.attempt }
  );
  const next: LiveQueueBlock = {
    ...block,
    status: "reserved",
    attempts: setAttemptTerminal(block, block.attempt, "failed", {
      failure_path: blockRelative(blockDir, failurePath),
    }),
  };
  delete next.error;
  delete next.started_at;
  delete next.finished_at;
  delete next.claim_id;
  return next;
}

/**
 * Gracefully pause a running block for controller shutdown/retention: the
 * interrupted attempt becomes terminal `failed` and the block returns to
 * `reserved` for automatic recovery. Unowned callers are rejected.
 */
export function pauseLiveBlock(
  sessionId: string,
  blockId: string,
  options: LiveWriteOptions = {}
): LiveQueueBlock {
  assertSafeSegment("session id", sessionId);
  assertSafeSegment("block id", blockId);
  assertClaimOwnership(sessionId, options.claim);
  const extractionId = requireLiveExtractionId(sessionId, options.extractionId);
  const queue = loadLiveQueue(sessionId, extractionId);
  const block = findQueueBlock(queue, blockId);
  if (block.status !== "running") {
    throw new LiveStoreError(
      "invalid-transition",
      `block ${blockId} must be running to pause (is ${block.status})`
    );
  }
  const now = (options.now ?? new Date()).toISOString();
  const next = requeueInterruptedBlock(sessionId, block);
  writeQueueBlocks(
    sessionId,
    queue.blocks.map((candidate) => (candidate.block_id === blockId ? next : candidate)),
    now
  );
  clearStateError(sessionId, blockId, now);
  logLiveExtraction(sessionId, "WARN", `Paused live block ${blockId} for recovery`);
  return next;
}

// ---------------------------------------------------------------------------
// Commit / snapshot
// ---------------------------------------------------------------------------

/** Validate normalized live memories and their source/causal references. */
export function validateLiveMemories(
  memories: unknown,
  lengths: ReadonlyMap<string, number>
): string[] {
  if (!Array.isArray(memories)) return ["memories must be an array"];
  const errors: string[] = [];
  memories.forEach((memory, index) => {
    if (memory === null || typeof memory !== "object" || Array.isArray(memory)) {
      errors.push(`memories[${index}] must be an object`);
      return;
    }
    const record = memory as Record<string, unknown>;
    const ref = record.ref;
    if (ref === null || typeof ref !== "object" || Array.isArray(ref)) {
      errors.push(`memories[${index}].ref must be an object`);
    } else {
      const refRecord = ref as Record<string, unknown>;
      if (typeof refRecord.chunk_id !== "string" || !lengths.has(refRecord.chunk_id)) {
        errors.push(`memories[${index}].ref.chunk_id is not a covered chunk`);
      }
      if (!Number.isSafeInteger(refRecord.memory_id)) {
        errors.push(`memories[${index}].ref.memory_id must be an integer`);
      }
    }
    errors.push(
      ...validateLiveSourceRefs(record.source_refs, lengths).map(
        (error) => `memories[${index}]: ${error}`
      )
    );
    const causal = record.causal_relations;
    if (!Array.isArray(causal)) {
      errors.push(`memories[${index}].causal_relations must be an array`);
    } else {
      causal.forEach((relation, relationIndex) => {
        const target =
          relation && typeof relation === "object" && !Array.isArray(relation)
            ? (relation as Record<string, unknown>).target_memory_ref
            : undefined;
        if (target === null || typeof target !== "object" || Array.isArray(target)) {
          errors.push(
            `memories[${index}].causal_relations[${relationIndex}] must target a memory ref`
          );
          return;
        }
        const targetRecord = target as Record<string, unknown>;
        if (typeof targetRecord.chunk_id !== "string" || !lengths.has(targetRecord.chunk_id)) {
          errors.push(
            `memories[${index}].causal_relations[${relationIndex}] target chunk is not covered`
          );
        }
      });
    }
  });
  return errors;
}

function validateLiveToolResult(
  result: unknown,
  expectedChunkId: string,
  lengths: ReadonlyMap<string, number>
): string[] {
  if (result === null || typeof result !== "object" || Array.isArray(result)) {
    return ["result must be an object"];
  }
  const record = result as Record<string, unknown>;
  const errors: string[] = [];
  errors.push(...validateLiveMemories(record.memories, lengths));
  errors.push(...validateMemoryChanges(record.changes));
  const changes = record.changes as Record<string, unknown> | undefined;
  if (changes && Array.isArray(changes.created)) {
    changes.created.forEach((ref, index) => {
      const refRecord = ref as Record<string, unknown>;
      if (refRecord.chunk_id !== expectedChunkId) {
        errors.push(`changes.created[${index}] must belong to the committed chunk`);
      }
    });
  }
  return errors;
}

/** Reject a range that re-includes an already-extracted entry id. */
function assertNoExtractedOverlap(state: LiveExtractionState, chunk: LiveSourceChunk): void {
  const extracted = new Set<string>();
  for (const range of state.extracted_ranges) {
    if (range.chunk_id === chunk.chunk_id) {
      throw new LiveStoreError(
        "invalid-transition",
        `source chunk ${chunk.chunk_id} is already extracted`
      );
    }
    for (const id of range.entry_ids) extracted.add(id);
  }
  for (const id of chunk.entry_ids) {
    if (extracted.has(id)) {
      throw new LiveStoreError(
        "invalid-transition",
        `source range re-includes already-extracted entry ${id}`
      );
    }
  }
}

/**
 * Read one immutable attempt output for history selection. Only true absence is
 * null; an unreadable or malformed artifact leaves committed history unknown
 * and raises, so a committed record is never silently read as a shorter set.
 */
function readAttemptOutput(
  state: LiveExtractionState,
  sessionId: string,
  blockId: string,
  attempt: number
): LiveAttemptData | null {
  const path = join(liveAttemptDir(sessionId, blockId, attempt), "output.json");
  let stored: unknown;
  try {
    stored = readJsonFile(path);
  } catch (error) {
    if (error instanceof LiveStoreError && error.code === "not-found") return null;
    throw error;
  }
  return parseLiveAttemptData(
    stored,
    { blockId, attempt, extractionId: state.extraction_id },
    path
  );
}

/** The block's committed memory delta, selected by the history policy. */
function committedDeltaFor(
  state: LiveExtractionState,
  sessionId: string,
  blockId: string
): LiveBlockMemories | null {
  const block = state.blocks.find((candidate) => candidate.block_id === blockId);
  if (!block) return readBlockMemories(sessionId, blockId);
  const resolved = resolveCommittedDelta({
    block,
    readAttemptOutput: (attempt) => readAttemptOutput(state, sessionId, blockId, attempt),
    readLegacyView: () => readBlockMemories(sessionId, blockId),
  });
  if (!resolved.ok) throw new LiveStoreError(resolved.code, resolved.message);
  return resolved.delta;
}

/** Read the block's committed memory delta, or null when it has none. */
export function readCommittedBlockDelta(
  sessionId: string,
  blockId: string
): LiveBlockMemories | null {
  assertSafeSegment("session id", sessionId);
  assertSafeSegment("block id", blockId);
  return committedDeltaFor(readLiveState(sessionId), sessionId, blockId);
}

/** Read the block's committed memory delta, or null when it has none. */
export function readBlockMemories(sessionId: string, blockId: string): LiveBlockMemories | null {
  const path = join(getLiveBlockDir(sessionId, blockId), "memories.json");
  if (!existsSync(path)) return null;
  const parsed = readJsonFile(path) as LiveBlockMemories;
  if (parsed === null || typeof parsed !== "object" || parsed.block_id !== blockId) {
    throw new LiveStoreError("corrupt", "invalid block memories artifact", path);
  }
  return { ...parsed, memories: parsed.memories.map(foldLegacyMemory) };
}

/**
 * Active memories as they were before one block's delta was adopted. Replaying
 * every other block's artifact makes this exact: a reroll of that block starts
 * from this set and replaces its contribution instead of unioning with it.
 */
export function readLiveMemoriesBeforeBlock(sessionId: string, blockId: string): LiveMemory[] {
  assertSafeSegment("session id", sessionId);
  assertSafeSegment("block id", blockId);
  const state = readLiveState(sessionId);
  const active = new Map<string, LiveMemory>();
  const keyOf = (ref: { chunk_id: string; memory_id: string | number }): string =>
    `${ref.chunk_id}\u0000${ref.memory_id}`;
  for (const range of state.extracted_ranges) {
    if (range.block_id === blockId) continue;
    const delta = committedDeltaFor(state, sessionId, range.block_id);
    if (!delta) {
      throw new LiveStoreError(
        "corrupt",
        `block ${range.block_id} is extracted but has no memories artifact`
      );
    }
    for (const memory of delta.memories) active.set(keyOf(memory.ref), memory);
    for (const ref of delta.changes.removed) active.delete(keyOf(ref));
  }
  return [...active.values()];
}

/**
 * Reconstruct the committed snapshot from the authoritative state and blocks.
 * The only null is true absence (no live state yet, or nothing extracted); an
 * unreadable or corrupt history raises a `LiveStoreError` instead, so callers
 * adopt from a known set or fail closed — never from an empty default.
 */
export function readLiveSnapshot(
  sessionId: string,
  options: LiveReadOptions = {}
): LiveRunSnapshot | null {
  assertSafeSegment("session id", sessionId);
  const extractionId = resolveLiveExtractionId(sessionId, options.extractionId);
  if (!extractionId) return null;
  const state = readLiveState(sessionId);
  if (state.extracted_ranges.length === 0) return null;
  const chunks: LiveSourceChunk[] = [];
  const history: LiveCommittedBlock[] = [];
  for (const range of state.extracted_ranges) {
    const chunk = readLiveSourceChunk(sessionId, range.block_id);
    if (chunk.chunk_id !== range.chunk_id) {
      throw new LiveStoreError(
        "corrupt",
        `block ${range.block_id} chunk does not match extracted range`
      );
    }
    chunks.push(chunk);
    const memories = committedDeltaFor(state, sessionId, range.block_id);
    if (!memories) {
      throw new LiveStoreError(
        "corrupt",
        `block ${range.block_id} is extracted but has no memories artifact`
      );
    }
    history.push({
      block_id: range.block_id,
      chunk_id: range.chunk_id,
      changes: memories.changes,
    });
  }
  const snapshot: LiveRunSnapshot = {
    version: 1,
    session_id: state.session_id,
    extraction_id: state.extraction_id,
    updated_at: state.updated_at,
    chunks,
    memories: state.memories,
    history,
  };
  const errors = validateLiveSnapshot(snapshot);
  if (errors.length > 0) {
    throw new LiveStoreError("corrupt", `invalid live snapshot: ${errors.join("; ")}`);
  }
  return snapshot;
}

/** Structural validation of a committed snapshot, including every chunk hash. */
export function validateLiveSnapshot(value: unknown): string[] {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return ["snapshot must be an object"];
  }
  const record = value as Record<string, unknown>;
  const errors: string[] = [];
  if (record.version !== 1) errors.push("snapshot version must be 1");
  if (!isSafePathSegment(record.session_id)) errors.push("snapshot session_id must be safe");
  if (!isValidExtractionId(record.extraction_id))
    errors.push("snapshot extraction_id must be a valid extraction id");
  if (typeof record.updated_at !== "string" || record.updated_at.length === 0) {
    errors.push("snapshot updated_at must be a non-empty timestamp");
  }
  const chunks = record.chunks;
  if (!Array.isArray(chunks)) {
    errors.push("snapshot chunks must be an array");
  } else {
    const seen = new Set<string>();
    chunks.forEach((chunk, index) => {
      errors.push(
        ...validateLiveSourceChunk(chunk as LiveSourceChunk).map(
          (error) => `snapshot chunks[${index}]: ${error}`
        )
      );
      const chunkId = (chunk as Record<string, unknown>)?.chunk_id;
      if (typeof chunkId === "string") {
        if (seen.has(chunkId)) errors.push(`snapshot chunks[${index}] ${chunkId} is duplicated`);
        seen.add(chunkId);
      }
    });
  }
  if (!Array.isArray(record.memories)) errors.push("snapshot memories must be an array");
  if (!Array.isArray(record.history)) {
    errors.push("snapshot history must be an array");
  } else {
    record.history.forEach((entry, index) => {
      for (const error of validateCommittedBlock(entry)) {
        errors.push(`snapshot history[${index}]: ${error}`);
      }
    });
  }
  return errors;
}

export interface CommitLiveBlockOptions extends LiveWriteOptions {
  result: LiveToolResult;
  /** Generic JSON-safe usage record for display/reporting. */
  usage?: SafeJsonRecord;
  /** Generic JSON-safe attempt metadata for display/reporting. */
  metadata?: SafeJsonRecord;
  /** Normalized tool-loop transcript and cache diagnostics (no raw response). */
  output?: SafeJsonRecord;
  /**
   * The resolved operation mode. A `reroll` replaces the block's committed
   * result and supersedes its prior attempt; a `recover-accepted` commit adopts
   * nothing; an `extract` adopts this attempt's result.
   */
  mode: LiveOperationMode;
  /** Provenance: record that this attempt ran with shortened prefix context. */
  shortenedContext?: true;
}

export interface CommitLiveBlockResult {
  block: LiveQueueBlock;
  snapshot: LiveRunSnapshot;
}

function isJsonSafeValue(value: unknown): boolean {
  if (value === null) return true;
  switch (typeof value) {
    case "string":
    case "boolean":
      return true;
    case "number":
      return Number.isFinite(value);
    case "object": {
      if (Array.isArray(value)) return value.every((block) => isJsonSafeValue(block));
      return Object.values(value as Record<string, unknown>).every((block) =>
        isJsonSafeValue(block)
      );
    }
    default:
      return false;
  }
}

/**
 * Apply a legacy anchor decision: the accepted attempt's records become an
 * immutable `attempts/<n>/output.json` (with its marker and pointer when those
 * never existed), and committed state records the attempt. The caller re-reads
 * state afterwards: the anchored selection must survive into the commit's own
 * final state write.
 */
function applyLegacyAnchor(sessionId: string, block: LiveQueueBlock, anchor: LegacyAnchor): void {
  const { attempt } = anchor;
  const legacy = anchor.legacyView;
  const state = readLiveState(sessionId);
  const blockDir = getLiveBlockDir(sessionId, block.block_id);
  const attemptDir = liveAttemptDir(sessionId, block.block_id, attempt);
  mkdirSync(attemptDir, { recursive: true });
  const outputPath = join(attemptDir, "output.json");
  const markerPath = join(attemptDir, "attempt.json");
  const createdAt = anchor.createdAt ?? new Date().toISOString();
  if (legacy && !existsSync(outputPath)) {
    writeImmutableFileSync(
      outputPath,
      `${canonicalJson({
        version: 1,
        block_id: block.block_id,
        attempt,
        extraction_id: state.extraction_id,
        created_at: legacy.created_at,
        result: { memories: legacy.memories, changes: legacy.changes },
      } satisfies LiveAttemptData)}\n`
    );
  }
  if (!existsSync(markerPath)) {
    writeImmutableFileSync(
      markerPath,
      `${canonicalJson({ block_id: block.block_id, attempt, started_at: createdAt })}\n`
    );
  }
  // Record the anchor in committed state before any overwrite of the view.
  const hasPointer = block.attempts.some((pointer) => pointer.attempt === attempt);
  writeLiveState(sessionId, {
    ...state,
    blocks: state.blocks.map((candidate) => {
      if (candidate.block_id !== block.block_id || !candidate.committed) return candidate;
      return {
        ...candidate,
        committed: { ...candidate.committed, attempt },
        attempts: hasPointer
          ? candidate.attempts
          : [
              {
                attempt,
                artifact_path: blockRelative(blockDir, markerPath),
                status: "complete" as const,
                created_at: createdAt,
                output_path: blockRelative(blockDir, outputPath),
              },
              ...candidate.attempts,
            ],
      };
    }),
  });
}

/**
 * Commit a validated finalized result. Writes the immutable attempt output —
 * the block's changed records and its change set, never copies of untouched
 * prior records — and the block's derived artifacts, then atomically advances
 * state.json with the extracted range and the resulting memory set. A fresh
 * adoption always adopts this attempt's asserted set; only a crash-idempotent
 * re-commit of an already extracted range reuses the stored memory set.
 */
export function commitLiveBlock(
  sessionId: string,
  blockId: string,
  options: CommitLiveBlockOptions
): CommitLiveBlockResult {
  assertSafeSegment("session id", sessionId);
  assertSafeSegment("block id", blockId);
  assertClaimOwnership(sessionId, options.claim);
  const extractionId = requireLiveExtractionId(sessionId, options.extractionId);
  let state = readLiveState(sessionId);
  let block = state.blocks.find((candidate) => candidate.block_id === blockId);
  if (!block) throw new LiveStoreError("not-found", `live queue block ${blockId} not found`);
  if (block.status !== "running") {
    throw new LiveStoreError(
      "invalid-transition",
      `block ${blockId} must be running to commit (is ${block.status})`
    );
  }
  const descriptor = readLiveDescriptor(sessionId, blockId, { extractionId });
  const chunk = readLiveSourceChunk(sessionId, blockId, { extractionId });
  if (descriptor.source_chunk_id !== undefined) {
    assertValidLiveSourceChunk(chunk, descriptor.source_chunk_id);
  }

  const now = (options.now ?? new Date()).toISOString();
  const mode = options.mode;
  // Every adoption rule is the history policy's: what this commit may adopt or
  // replace, given what is already accepted.
  const effect = commitEffect(mode);
  const alreadyCommitted = state.extracted_ranges.find((range) => range.block_id === blockId);
  const modeFailure = commitModeFailure(mode, alreadyCommitted !== undefined, blockId);
  if (modeFailure) throw new LiveStoreError(modeFailure.code, modeFailure.message);
  if (!alreadyCommitted) assertNoExtractedOverlap(state, chunk);

  // Validate against every chunk this block can cite: prior committed ranges
  // plus its own chunk. The state is the authority; a crash may leave an
  // extracted range whose block still looks running.
  const chunks: LiveSourceChunk[] = [];
  for (const range of state.extracted_ranges) {
    if (range.block_id === blockId) continue;
    chunks.push(readLiveSourceChunk(sessionId, range.block_id));
  }
  if (!chunks.some((candidate) => candidate.chunk_id === chunk.chunk_id)) chunks.push(chunk);
  const lengths = new Map<string, number>();
  for (const covered of chunks) lengths.set(covered.chunk_id, covered.content.length);

  const resultErrors = validateLiveToolResult(options.result, chunk.chunk_id, lengths);
  if (resultErrors.length > 0) {
    throw new LiveStoreError(
      "invalid-argument",
      `invalid live tool result: ${resultErrors.join("; ")}`
    );
  }
  for (const [name, value] of [
    ["usage", options.usage],
    ["metadata", options.metadata],
    ["output", options.output],
  ] as const) {
    if (value !== undefined && !isJsonSafeValue(value)) {
      throw new LiveStoreError("invalid-argument", `${name} must be JSON-safe`);
    }
  }

  // A redo or recommit of a legacy block anchors its committed delta before
  // the mutable view below can be overwritten; re-read state so the anchored
  // selection survives this commit's own final write.
  const anchor = legacyAnchorDecision(block, () => readBlockMemories(sessionId, blockId));
  if (anchor) {
    applyLegacyAnchor(sessionId, block, anchor);
    state = readLiveState(sessionId);
    block = state.blocks.find((candidate) => candidate.block_id === blockId) ?? block;
  }

  const committedBlock = adoptedCommittedRecord(mode, block, chunk, options.result);
  // The persisted result is this attempt's own delta: the records this attempt
  // created or updated plus the changes it reported. Unchanged prior records are
  // copies of what earlier attempts already hold and carry no information, so
  // the result set is filtered down to this attempt's changes here. The mode
  // decides what is ADOPTED below, never what the attempt recorded: a
  // recover-accepted attempt honestly stores what it produced even though
  // nothing is adopted. Pairing stored records with another attempt's change
  // refs would make the delta internally inconsistent.
  const attemptedKeys = new Set(
    [...options.result.changes.created, ...options.result.changes.updated].map(liveRefKey)
  );
  const persistedResult: LiveAttemptDelta = {
    memories: options.result.memories.filter((memory) => attemptedKeys.has(liveRefKey(memory.ref))),
    changes: options.result.changes,
  };

  const blockDir = getLiveBlockDir(sessionId, blockId);
  const attemptDir = liveAttemptDir(sessionId, blockId, block.attempt);
  mkdirSync(attemptDir, { recursive: true });
  const attemptData: LiveAttemptData = {
    version: 1,
    block_id: blockId,
    attempt: block.attempt,
    extraction_id: extractionId,
    created_at: now,
    result: persistedResult,
  };
  if (options.usage !== undefined) attemptData.usage = options.usage;
  if (options.metadata !== undefined) attemptData.metadata = options.metadata;
  if (options.output !== undefined) attemptData.output = options.output;
  const outputPath = join(attemptDir, "output.json");
  writeImmutableFileSync(outputPath, `${canonicalJson(attemptData)}\n`);

  // What the commit adopts into the active set is the history policy's
  // decision: a recovery keeps the accepted set, an adoption takes this
  // attempt's asserted set, a reroll replaces the block's contribution.
  const adopted = adoptMemories({
    mode,
    result: options.result,
    currentMemories: state.memories,
    readMemoriesBeforeBlock: () => readLiveMemoriesBeforeBlock(sessionId, blockId),
  });
  if (!adopted.ok) throw new LiveStoreError(adopted.code, adopted.message);
  const memories = adopted.memories;
  const extractedRanges = alreadyCommitted
    ? state.extracted_ranges
    : [
        ...state.extracted_ranges,
        {
          block_id: blockId,
          chunk_id: chunk.chunk_id,
          start_entry_id: descriptor.start_entry_id,
          end_entry_id: descriptor.end_entry_id,
          entry_ids: [...chunk.entry_ids],
          extracted_at: now,
        },
      ];

  // Block-scoped artifacts: the normalized output plus the memory delta. The
  // full active set is not copied here; state.json owns it.
  atomicWriteJsonSync(join(blockDir, "extractor-output.json"), {
    version: 1,
    block_id: blockId,
    attempt: block.attempt,
    status: "complete",
    created_at: now,
    result: persistedResult,
    output: options.output ?? null,
    ...(options.usage !== undefined ? { usage: options.usage } : {}),
    ...(options.metadata !== undefined ? { metadata: options.metadata } : {}),
  });
  const blockMemories: LiveBlockMemories = {
    version: 1,
    block_id: blockId,
    chunk_id: chunk.chunk_id,
    status: "complete",
    attempt: block.attempt,
    created_at: now,
    updated_at: now,
    memories: persistedResult.memories,
    changes: persistedResult.changes,
  };
  // A recovery commit that adopts nothing leaves the derived view at the
  // accepted delta; rewriting it with the ignored result would make the view
  // describe records that never became active.
  if (effect !== "recover") {
    atomicWriteJsonSync(join(blockDir, "memories.json"), blockMemories);
  }

  const priorAttempts = pointersAfterCommit(block, mode);
  const nextBlock: LiveQueueBlock = {
    ...block,
    ...(options.shortenedContext ? { shortened_context: true as const } : {}),
    status: "complete",
    finished_at: now,
    committed: committedBlock,
    attempts: setAttemptTerminal({ ...block, attempts: priorAttempts }, block.attempt, "complete", {
      output_path: blockRelative(blockDir, outputPath),
    }),
  };
  delete nextBlock.error;
  delete nextBlock.claim_id;
  // The redo intent is discharged only by this commit.
  delete nextBlock.redo_pending;
  const blocks = state.blocks.map((candidate) =>
    candidate.block_id === blockId ? nextBlock : candidate
  );
  const nextState: LiveExtractionState = {
    ...state,
    blocks,
    extracted_ranges: extractedRanges,
    memories,
    status: blocks.every((candidate) => candidate.status === "complete") ? "extracted" : "active",
    // A replacement produces a fresh result: it replaces the block's
    // invalidation mark instead of inheriting it, so redoing an invalidated
    // block accepts the new extraction.
    invalidated_blocks:
      effect === "replace"
        ? state.invalidated_blocks.filter((entry) => entry.block_id !== blockId)
        : state.invalidated_blocks,
    errors: state.errors.filter((error) => error.block_id !== blockId),
    updated_at: now,
  };
  // Keep `questions.json` consistent even though live extraction records none:
  // the question store is shared machinery the historical method uses, and a redo
  // must not inherit stale open questions from an earlier block. Durable questions
  // are written before the state advance so a crash cannot lose them.
  if (effect === "replace") {
    applyCommittedLiveQuestions(sessionId, blockId, [], {
      ...(options.claim ? { claim: options.claim } : {}),
      extractionId,
      now: options.now ?? new Date(),
    });
  }
  writeLiveState(sessionId, nextState);
  logLiveExtraction(sessionId, "INFO", `Committed live block ${blockId}`);
  const snapshot = readLiveSnapshot(sessionId, { extractionId });
  if (!snapshot) throw new LiveStoreError("corrupt", "committed snapshot is missing");
  return { block: nextBlock, snapshot };
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export interface LiveBlockView {
  block: LiveQueueBlock;
  descriptor: LiveBlockDescriptor;
  chunk: LiveSourceChunk;
}

/** Read a queue block with its immutable descriptor and source chunk. */
export function readLiveBlock(
  sessionId: string,
  blockId: string,
  options: LiveReadOptions = {}
): LiveBlockView {
  const extractionId = requireLiveExtractionId(sessionId, options.extractionId);
  const queue = loadLiveQueue(sessionId, extractionId);
  const block = findQueueBlock(queue, blockId);
  const descriptor = readLiveDescriptor(sessionId, blockId, { extractionId });
  const chunk = readLiveSourceChunk(sessionId, blockId, { extractionId });
  return { block, descriptor, chunk };
}

/** Stored attempt output before `result` is typed; the envelope itself is raw JSON. */
type StoredLiveAttemptData = Omit<LiveAttemptData, "result"> & { result: unknown };

/**
 * The single JSON boundary for a stored attempt result: `output.json` holds one
 * attempt's DELTA, never the complete active set.
 */
function parseLiveAttemptDelta(value: unknown, path: string): LiveAttemptDelta {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new LiveStoreError("corrupt", "attempt result must be an object", path);
  }
  const record = value as { memories?: unknown; changes?: unknown };
  if (!Array.isArray(record.memories)) {
    throw new LiveStoreError("corrupt", "attempt result memories must be an array", path);
  }
  if (
    record.changes === null ||
    typeof record.changes !== "object" ||
    Array.isArray(record.changes)
  ) {
    throw new LiveStoreError("corrupt", "attempt result changes must be an object", path);
  }
  return {
    memories: record.memories as LiveMemory[],
    changes: record.changes as LiveMemoryChanges,
  };
}

/** Read a stored attempt output, typing its delta through the boundary above. */
function parseLiveAttemptData(
  value: unknown,
  expected: { blockId: string; attempt: number; extractionId: string },
  path: string
): LiveAttemptData {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new LiveStoreError("corrupt", "attempt output must be an object", path);
  }
  const stored = value as StoredLiveAttemptData;
  if (
    stored.version !== 1 ||
    stored.block_id !== expected.blockId ||
    stored.attempt !== expected.attempt ||
    stored.extraction_id !== expected.extractionId ||
    stored.result === undefined
  ) {
    throw new LiveStoreError("corrupt", "attempt output identity mismatch", path);
  }
  return { ...stored, result: parseLiveAttemptDelta(stored.result, path) };
}

/** Read one immutable attempt output by attempt number. */
export function loadLiveAttemptData(
  sessionId: string,
  blockId: string,
  attempt: number,
  options: LiveReadOptions = {}
): LiveAttemptData {
  const extractionId = requireLiveExtractionId(sessionId, options.extractionId);
  const queue = loadLiveQueue(sessionId, extractionId);
  const block = findQueueBlock(queue, blockId);
  const pointer = block.attempts.find((candidate) => candidate.attempt === attempt);
  if (!pointer) {
    throw new LiveStoreError("not-found", `attempt ${attempt} for block ${blockId} not found`);
  }
  if (!pointer.output_path) {
    throw new LiveStoreError(
      "not-found",
      `attempt ${attempt} for block ${blockId} has no committed output`
    );
  }
  const blockDir = getLiveBlockDir(sessionId, blockId);
  const path = resolveBlockRelative(blockDir, pointer.output_path);
  return parseLiveAttemptData(readJsonFile(path), { blockId, attempt, extractionId }, path);
}

/** Read the most recent committed attempt output for an block, or null. */
export function loadLatestLiveAttemptData(
  sessionId: string,
  blockId: string,
  options: LiveReadOptions = {}
): LiveAttemptData | null {
  const extractionId = requireLiveExtractionId(sessionId, options.extractionId);
  const queue = loadLiveQueue(sessionId, extractionId);
  const block = findQueueBlock(queue, blockId);
  // The ACCEPTED attempt: the one committed state names (history policy).
  const accepted = acceptedAttempt(block);
  if (accepted === undefined) return null;
  return loadLiveAttemptData(sessionId, blockId, accepted, { extractionId });
}

/** Read every immutable attempt marker for display/recovery. */
export function listLiveAttempts(
  sessionId: string,
  blockId: string,
  options: LiveReadOptions = {}
): LiveAttemptPointer[] {
  const extractionId = requireLiveExtractionId(sessionId, options.extractionId);
  const queue = loadLiveQueue(sessionId, extractionId);
  return findQueueBlock(queue, blockId).attempts;
}

/**
 * 1-based position of a block in source order — the `extract-redo`/`extract-step`
 * target number shown on UI blocks — or null when the block is unknown.
 */
export function liveBlockPosition(
  sessionId: string,
  blockId: string,
  options: LiveReadOptions = {}
): number | null {
  assertSafeSegment("session id", sessionId);
  const extractionId = resolveLiveExtractionId(sessionId, options.extractionId);
  if (!extractionId) return null;
  const index = loadLiveQueue(sessionId, extractionId).blocks.findIndex(
    (block) => block.block_id === blockId
  );
  return index >= 0 ? index + 1 : null;
}

/** Newest committed block's block id, or null when nothing is committed. */
export function latestCommittedLiveBlockId(
  sessionId: string,
  options: LiveReadOptions = {}
): string | null {
  assertSafeSegment("session id", sessionId);
  const extractionId = resolveLiveExtractionId(sessionId, options.extractionId);
  if (!extractionId) return null;
  const state = readLiveState(sessionId);
  const range = state.extracted_ranges[state.extracted_ranges.length - 1];
  return range ? range.block_id : null;
}

/** Absolute session extraction directory (re-exported for integration callers). */
export function getLiveSessionExtractionDir(sessionId: string): string {
  return getSessionExtractionDir(sessionId);
}

// ---------------------------------------------------------------------------
// Usage accounting
// ---------------------------------------------------------------------------

function assertValidLiveUsageReport(report: unknown): asserts report is ExtractionUsageReport {
  if (report === null || typeof report !== "object" || Array.isArray(report)) {
    throw new LiveStoreError("corrupt", "usage report must be an object");
  }
  const record = report as Record<string, unknown>;
  if (record.version !== 1) {
    throw new LiveStoreError(
      "corrupt",
      `unsupported usage report version ${String(record.version)}`
    );
  }
  if (record.method !== LIVE_EXTRACTION_METHOD) {
    throw new LiveStoreError("corrupt", "usage report method is not main-agent-live");
  }
  if (typeof record.sessionId !== "string" || typeof record.extractionId !== "string") {
    throw new LiveStoreError("corrupt", "usage report is missing session/extraction identity");
  }
  if (!Array.isArray(record.actors)) {
    throw new LiveStoreError("corrupt", "usage report is missing actors");
  }
}

/** Absolute `usage.json` path for the live method subtree. */
export function getLiveUsagePath(sessionId: string, extractionId: string): string {
  assertExtractionId(extractionId);
  return join(getLiveMethodDir(sessionId), "usage.json");
}

/** Atomically persist the live usage report; identity must match the run. */
export function writeLiveUsageReport(
  sessionId: string,
  extractionId: string,
  report: ExtractionUsageReport
): void {
  assertExtractionId(extractionId);
  if (report.method !== LIVE_EXTRACTION_METHOD) {
    throw new LiveStoreError("invalid-argument", "usage report method must be main-agent-live");
  }
  if (report.sessionId !== sessionId || report.extractionId !== extractionId) {
    throw new LiveStoreError(
      "invalid-argument",
      "usage report identity does not match the target run"
    );
  }
  atomicWriteJsonSync(getLiveUsagePath(sessionId, extractionId), report);
}

/** Read and validate the usage report; missing/corrupt files fail closed. */
export function readLiveUsageReport(
  sessionId: string,
  extractionId: string
): ExtractionUsageReport {
  const parsed = readJsonFile(getLiveUsagePath(sessionId, extractionId));
  assertValidLiveUsageReport(parsed);
  return parsed;
}

/**
 * Merge new per-request usage into the live report, preserving every earlier
 * attempt and deduping replayed request ids. The report is rebuilt with the
 * shared builder and written atomically, so a failed or interrupted attempt
 * keeps the SDK metrics already persisted for it.
 */
export function mergeLiveUsageRequests(
  sessionId: string,
  extractionId: string,
  actorId: string,
  role: ExtractionUsageActor["role"],
  requests: readonly ExtractionUsageRequest[]
): void {
  assertSafeSegment("session id", sessionId);
  assertExtractionId(extractionId);
  assertSafeSegment("actor id", actorId);
  if (requests.length === 0) return;
  let actors: ExtractionUsageActor[] = [];
  try {
    const existing = readLiveUsageReport(sessionId, extractionId);
    actors = existing.actors.map((actor) => ({
      actorId: actor.actorId,
      role: actor.role,
      requests: actor.requests,
    }));
  } catch (error) {
    // Only a genuinely absent report starts fresh. An unreadable or corrupt one
    // propagates so the existing attempt/cost accounting is never overwritten.
    if (!(error instanceof LiveStoreError && error.code === "not-found")) throw error;
  }
  actors.push({ actorId, role, requests: [...requests] });
  writeLiveUsageReport(
    sessionId,
    extractionId,
    buildExtractionUsageReport({
      method: LIVE_EXTRACTION_METHOD,
      sessionId,
      extractionId,
      actors,
    })
  );
}

/**
 * Read-only saved usage report for a live run (default: current/latest).
 * Returns `null` when there is no live run or no usage artifact. Never performs
 * enrollment, session writes, health checks, or network work.
 */
export function loadLiveUsageReport(
  sessionId: string,
  extractionId?: string
): ExtractionUsageReport | null {
  let resolved: string | null;
  try {
    resolved = resolveLiveExtractionId(sessionId, extractionId);
  } catch {
    return null;
  }
  if (!resolved) return null;
  if (!existsSync(getLiveUsagePath(sessionId, resolved))) return null;
  try {
    return readLiveUsageReport(sessionId, resolved);
  } catch {
    return null;
  }
}
