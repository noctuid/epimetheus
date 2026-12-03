/**
 * Main-agent-live extraction job runner.
 *
 * Processes the durable FIFO queue for one source session. Each queued block
 * replays its frozen capture (or reconstructs it from the saved descriptor),
 * runs the bounded local memory-tool loop, and commits only a fully validated
 * finalized result. The runtime folds provider-error foreground turns into the
 * next real settle, so an error turn never reaches this queue; a legacy
 * error-only block is still completed with zero memories and no model call.
 *
 * After a commit the complete cumulative review/import archive is rebuilt
 * locally. Submitting an archive — and claiming the pending markers it covers —
 * belongs to `import-publish.ts`, never to this runner.
 */

import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type {
  Api,
  Context,
  Model,
  ModelsSimpleStreamOptions,
  ProviderHeaders,
} from "@earendil-works/pi-ai";
import type { ExtensionContext, ModelRegistry } from "@earendil-works/pi-coding-agent";
import type { HindsightClientWrapper } from "../client";
import type { HindsightConfig } from "../config";
import type { SessionEntry } from "../document";
import type { EntityLabelField, EntityLabelGroup } from "../extraction/labels";
import { normalizeEntityLabels } from "../extraction/labels";
import type { ExtractionClaim } from "../extraction/store";
import { atomicWriteFileSync, localTimestamp } from "../extraction/store";
import { resolveParsedSessionMetadata } from "../parsed-store";
import { sourceEntriesAfterBoundary } from "../source-boundary";
import {
  formatLiveAttemptReport,
  type LiveAttemptReportInput,
  thinkingOf,
  wasLinesOf,
} from "./attempt-report";
import {
  LIVE_MAX_CORRECTIVE_REMINDERS,
  LIVE_MAX_REQUESTS,
  LiveLoopError,
  type LiveRequestFunction,
  type LiveRequestRecord,
  type LiveStreamOptions,
  runLiveExtraction,
} from "./backend";
import {
  type LiveFrozenBounds,
  type LiveFrozenCapture,
  type LiveRoutingProbe,
  type LiveShortenedPrefix,
  reconstructSavedPrefix,
  type ShortenedPriorRange,
} from "./capture";
import type { LiveBlockDescriptor, SafeJsonRecord } from "./descriptor";
import {
  LIVE_EXTRACTION_STATE_VERSION,
  type LiveDisplayRecord,
  type LiveExtractionMetrics,
  type LiveExtractionRequestMetrics,
} from "./display-types";
import { assertLiveSourceReady, LiveGuardError, sessionLiveBankId } from "./guards";
import { formatLiveRef, liveRefKey } from "./memory-model";
import type { LivePreparedPrefixSnapshot } from "./prepared-capture";
import {
  buildPreparedTailContext,
  type LivePreparedReplayDecision,
  type LivePreparedReplayPlan,
  planLivePreparedReplay,
  preparedSnapshotMatchesDescriptor,
  replayLivePreparedBody,
} from "./prepared-replay";
import { readLivePreparedSnapshot, validateLivePreparedSnapshot } from "./prepared-snapshots";
import {
  type LivePrompt,
  type LivePromptInputs,
  loadDraftOncePrompt,
  renderLivePrompt,
} from "./prompt";
import { savedResolvedOptions } from "./resolved-options";
import {
  type CapturedRoutingHeader,
  getReplayRoutingHeaders,
  type RoutingReplayScope,
  routingHeaderFromSnapshot,
  routingReplayScope,
} from "./routing";
import { readLiveRoutingRecord, writeLiveRoutingRecord } from "./routing-store";
import { isErrorAssistant } from "./source";
import { buildSourceMapping } from "./source-map";

export { buildSourceMapping };

import { assembleLiveImportArchive, refreshLiveReview } from "./import-publish";
import {
  commitLiveBlock,
  getLiveAttemptReportPath,
  type LiveBlockMemories,
  type LiveOperationMode,
  type LiveQueueBlock,
  LiveStoreError,
  liveAcceptedBlockIds,
  liveBlockOwesWork,
  liveInvalidatedBlockIds,
  liveInvalidatedMemoryRefs,
  loadLiveQueue,
  logLiveExtraction,
  markLiveBlockBlocked,
  markLiveBlockFailed,
  markLiveBlockRunning,
  mergeLiveUsageRequests,
  pauseLiveBlock,
  persistLiveRedoIntent,
  readCommittedBlockDelta,
  readLiveDescriptor,
  readLiveExtractionTask,
  readLiveMemoriesBeforeBlock,
  readLiveSnapshot,
  readLiveSourceChunk,
  requeuePendingRedo,
  resolveLiveOperationMode,
  updateLiveExtractionTask,
  verifyLiveBlockSource,
} from "./store";
import {
  createLiveMemoryTools,
  type LiveMemoryToolsDispatcher,
  liveMemoryToolSchemas,
  renderLiveToolSchemaText,
} from "./tools";
import type {
  LiveAttemptDelta,
  LiveMemory,
  LiveMemoryRef,
  LiveSourceChunk,
  LiveToolResult,
} from "./types";
import { liveUsageRequests, usageModelOf } from "./usage";
import { type LiveRoutingHeaderSource, type LiveWireDebug, wireBodyFacts } from "./wire";

/** Queue processing outcome for one session pass. */
export interface ProcessLiveQueueResult {
  processed: number;
  failed: number;
  paused: boolean;
  lastError?: string;
}

/** The block state the user confirmed for an explicit single-block run. */
export interface LiveExplicitBlockExpectation {
  /** The operation the user confirmed (a replacement only when `reroll`). */
  mode: LiveOperationMode;
  /** The block attempt observed when the confirmation was accepted. */
  attempt: number;
}

/** Options for one serial FIFO queue pass. */
export interface ProcessLiveQueueOptions {
  sessionId: string;
  sessionPath: string;
  config: HindsightConfig;
  client: HindsightClientWrapper;
  ctx: ExtensionContext;
  /** Active in-process claim, reused across blocks while the pass runs. */
  claim?: ExtractionClaim;
  signal?: AbortSignal;
  /** Explicit retry of failed blocks (oldest first); blocked blocks are never retried. */
  retryFailed?: boolean;
  /**
   * Run exactly this one block before the normal queue pass (`/hindsight
   * extract-redo`, `/hindsight extract-step`): a committed block is rerolled
   * and replaced, an unextracted run is extracted once.
   */
  explicitBlockId?: string;
  /**
   * The block state the user confirmed for `explicitBlockId`: refuse to process
   * if the block's resolved operation no longer fulfills the confirmed one, or
   * if a new attempt changed the block since the confirmation.
   */
  expectedExplicitBlock?: LiveExplicitBlockExpectation;
  /** Retry with the older prefix context dropped: an explicit, degraded mode. */
  shortenedContext?: boolean;
  /** Called with display updates; the runtime owns physical-session appends. */
  onUpdate?: (record: LiveDisplayRecord) => void;
  /** In-memory frozen capture (context + physical model + safe options) per block. */
  getFrozenCapture?: (blockId: string) => LiveFrozenCapture | undefined;
  /**
   * Run immediately before an eligible attempt opens, so the runtime can enroll
   * a new session's selection before the source guard reads it. A failure here
   * aborts the pass and preserves the queued block for a later retry.
   */
  enrollBeforeAttempt?: () => void;
  /** Explicit bounded request/reminder overrides (tests). */
  maxRequests?: number;
  maxCorrectiveReminders?: number;
  /** Explicit provider-retry overrides (tests). */
  maxProviderRetries?: number;
  providerRetryBaseDelayMs?: number;
  /** User answers supplied to a follow-up extraction pass. */
  extraContext?: string;
}

interface BlockOutcome {
  committed: boolean;
  error?: string;
}

/** Actionable, non-retryable blocker (source/bank/config) that pauses work. */
class LiveBlockerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LiveBlockerError";
  }
}

/**
 * Graceful extraction-pause boundary. The in-flight request finished; the block
 * is requeued (never failed) and no new request starts.
 */
class LivePauseError extends Error {
  constructor() {
    super("live extraction is paused");
    this.name = "LivePauseError";
  }
}

/** Conservative characters-per-token estimate; selection only, never a gate. */
const SHORTENED_CHARS_PER_TOKEN = 4;

/** Estimated character budget for retained prior-run context in a shortened retry. */
function shortenedBudgetChars(config: HindsightConfig, model: { contextWindow?: number }): number {
  const window =
    typeof model.contextWindow === "number" && model.contextWindow > 0
      ? model.contextWindow
      : 128_000;
  return Math.floor(window * config.shortenedPrefixFraction * SHORTENED_CHARS_PER_TOKEN);
}

/** Committed runs before this block, oldest first, for the shortened tail. */
function shortenedPriorRanges(sessionId: string, blockId: string): ShortenedPriorRange[] {
  try {
    const ranges: ShortenedPriorRange[] = [];
    for (const block of loadLiveQueue(sessionId).blocks) {
      if (block.block_id === blockId) break;
      if (block.committed === undefined) continue;
      const descriptor = readLiveDescriptor(sessionId, block.block_id);
      ranges.push({ blockId: block.block_id, entryIds: [...descriptor.native_entry_ids] });
    }
    return ranges;
  } catch {
    return [];
  }
}

/** Stop before the next request while extraction is paused. */
function assertExtractionNotPaused(config: HindsightConfig): void {
  if (config.extractionPause) throw new LivePauseError();
}

/** Whether an error is (or wraps) the graceful extraction-pause boundary. */
function isPauseError(error: unknown): boolean {
  if (error instanceof LivePauseError) return true;
  return error instanceof LiveLoopError && error.cause instanceof LivePauseError;
}

function classifyBlocker(error: unknown): string | undefined {
  if (error instanceof LiveGuardError) return error.message;
  if (error instanceof LiveBlockerError) return error.message;
  if (error instanceof LiveLoopError && error.kind === "guard") return error.message;
  // Missing or corrupt saved source/state is an actionable recovery blocker.
  if (error instanceof LiveStoreError && (error.code === "corrupt" || error.code === "not-found")) {
    return error.message;
  }
  return undefined;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Block a queued block when the file-wide boundary is invalid. The block is
 * preserved as blocked; source is never silently treated as fully eligible.
 */
function assertLiveBoundaryValid(entries: readonly SessionEntry[]): void {
  try {
    sourceEntriesAfterBoundary(entries);
  } catch (error) {
    throw new LiveBlockerError(errorText(error));
  }
}

/**
 * Block a queued block whose frozen source became ineligible since the
 * pre-attempt guard (e.g. a boundary marker appended during an await).
 */
function assertLiveBlockSourceEligible(sessionId: string, blockId: string): void {
  const verified = verifyLiveBlockSource(sessionId, blockId);
  if (!verified.ok) {
    throw new LiveBlockerError(verified.errors.join("; "));
  }
}

/**
 * First non-complete queue block in source order. A failed/blocked head pauses
 * later blocks unless the caller explicitly retries it.
 */
function headBlock(queue: { blocks: LiveQueueBlock[] }): LiveQueueBlock | undefined {
  return queue.blocks.find(liveBlockOwesWork);
}

/**
 * The recorded memory for the UI block: the fact line and the fields the model
 * set, one per line, with timing as the readable `start`/`end` values.
 * Transfer-only text (`hindsight_text`), derived timing, and source refs stay
 * in attempt.md/review.md/extractor-output.json; the causal target is shown as its
 * fact text, never as a bare ref.
 */
function displayTextOf(memory: LiveMemory, all: readonly LiveMemory[]): string {
  const parts = [`[${memory.fact_type}] ${memory.what}`];
  if (memory.context) parts.push(`context: ${memory.context}`);
  if (memory.where) parts.push(`where: ${memory.where}`);
  if (memory.significance) parts.push(`significance: ${memory.significance}`);
  // Human surface: timing shows as the readable `start`/`end` values the model
  // gave. The derived `when`/`occurred_*`/`possible_*` stay in attempt.md,
  // extractor-output.json, and review.md.
  if (memory.start) parts.push(`start: ${memory.start}`);
  if (memory.end) parts.push(`end: ${memory.end}`);
  if (memory.entities.length > 0) parts.push(`entities: ${memory.entities.join(", ")}`);
  if (memory.labels.length > 0) parts.push(`labels: ${memory.labels.join(", ")}`);
  if (memory.supporting_items.length > 0) {
    parts.push(`supporting_items: ${memory.supporting_items.join(", ")}`);
  }
  const causedBy = memory.causal_relations
    .map((relation) => {
      const target = all.find((candidate) =>
        sameLiveRef(candidate.ref, relation.target_memory_ref)
      );
      return target ? target.what : formatLiveRef(relation.target_memory_ref);
    })
    .join("; ");
  if (causedBy) parts.push(`caused_by: ${causedBy}`);
  return parts.join("\n");
}

/** Whether two refs name the same memory. */
function sameLiveRef(left: LiveMemoryRef, right: LiveMemoryRef): boolean {
  return left.chunk_id === right.chunk_id && left.memory_id === right.memory_id;
}

function metricsFromRecords(
  records: readonly LiveRequestRecord[],
  contextWindow?: number,
  prefixReuse?: LiveExtractionMetrics["prefixReuse"]
): LiveExtractionMetrics {
  const requests: LiveExtractionRequestMetrics[] = records.map((record) => {
    const metric: LiveExtractionRequestMetrics = { request_seq: record.request_seq };
    if (record.durationMs !== undefined) metric.durationMs = record.durationMs;
    if (record.ttftMs !== undefined) metric.ttftMs = record.ttftMs;
    if (record.decodeMs !== undefined) metric.decodeMs = record.decodeMs;
    // Only requested batch ops count as memory operations; tool calls the
    // model emits are captured as output but never executed or counted.
    metric.toolCalls = record.batchOps ?? 0;
    if (record.stopReason !== undefined) metric.stopReason = record.stopReason;
    if (record.usage) {
      metric.usage = {
        input: record.usage.input,
        output: record.usage.output,
        cacheRead: record.usage.cacheRead,
        cacheWrite: record.usage.cacheWrite,
        totalTokens: record.usage.totalTokens,
        cost: record.usage.cost,
      };
    }
    return metric;
  });
  const metrics: LiveExtractionMetrics = { requests };
  if (prefixReuse !== undefined) metrics.prefixReuse = prefixReuse;
  if (typeof contextWindow === "number" && Number.isFinite(contextWindow) && contextWindow > 0) {
    metrics.contextWindow = contextWindow;
  }
  // The first measured round compares the replayed prefix against the
  // foreground request's cache — the number that matters. Later rounds measure
  // reuse against this run's own earlier requests.
  const firstComparison = records.find((record) => record.cacheComparison);
  if (firstComparison?.cacheComparison) {
    metrics.cacheComparison = firstComparison.cacheComparison;
  }
  return metrics;
}

/** The records one attempt produced, shaped as its own delta. */
function attemptDelta(result: LiveToolResult): LiveAttemptDelta {
  const generated = new Set(
    [...result.changes.created, ...result.changes.updated].map((ref) => liveRefKey(ref))
  );
  return {
    memories: result.memories.filter((memory) => generated.has(liveRefKey(memory.ref))),
    changes: result.changes,
  };
}

/**
 * Rough generated-text size of one attempt's delta. Only the records the
 * delta's change set names were generated by this attempt; removed records are
 * not generated text.
 */
function estimatedMemoryTokens(delta: LiveAttemptDelta | LiveBlockMemories): number {
  const generated = new Set(
    [...delta.changes.created, ...delta.changes.updated].map((ref) => liveRefKey(ref))
  );
  let total = 0;
  for (const memory of delta.memories) {
    if (generated.has(liveRefKey(memory.ref))) total += Math.ceil(memory.what.length / 4);
  }
  return total;
}

/** Whether a committed block is soft-invalidated; a corrupt state is not a mark. */
function blockInvalidated(sessionId: string, blockId: string): boolean {
  try {
    return liveInvalidatedBlockIds(sessionId).includes(blockId);
  } catch {
    return false;
  }
}

export function buildDisplayRecord(options: {
  sessionId: string;
  blockId: string;
  sourceAnchorEntryId: string;
  attempt: number;
  status: LiveDisplayRecord["status"];
  generationSessionId?: string;
  /** The complete set this attempt adopted, or an accepted attempt's delta. */
  result?: LiveToolResult | LiveAttemptDelta;
  priorMemories?: readonly LiveMemory[];
  error?: string;
  metrics?: LiveExtractionMetrics;
  updatedAt?: string;
  /** Carry a committed block's soft-invalidation mark into every update. */
  invalidated?: boolean;
  /** This attempt was a recover-accepted run: it adopted nothing. */
  adoptedNothing?: boolean;
}): LiveDisplayRecord {
  const priorByKey = new Map<string, LiveMemory>();
  for (const memory of options.priorMemories ?? []) {
    priorByKey.set(`${memory.ref.chunk_id}\u0000${memory.ref.memory_id}`, memory);
  }
  const record: LiveDisplayRecord = {
    version: LIVE_EXTRACTION_STATE_VERSION,
    session_id: options.sessionId,
    block_id: options.blockId,
    source_anchor_entry_id: options.sourceAnchorEntryId,
    attempt: options.attempt,
    status: options.status,
    memories: [],
    updated: [],
    removed: [],
  };
  if (options.generationSessionId !== undefined) {
    record.generation_session_id = options.generationSessionId;
  }
  if (options.error !== undefined) record.error = options.error;
  if (options.metrics !== undefined) record.metrics = options.metrics;
  if (options.updatedAt !== undefined) record.updated_at = options.updatedAt;
  if (options.invalidated) record.invalidated = true;
  if (options.adoptedNothing) {
    record.adopted_nothing = true;
    // A recovery body only exists when the accepted attempt was readable; mark
    // it so an authoritative empty body can clear a stale cached copy.
    if (options.result !== undefined) record.body_authoritative = true;
  }
  if (options.result) {
    const all = [...(options.priorMemories ?? []), ...options.result.memories];
    const find = (ref: LiveMemoryRef): LiveMemory | undefined =>
      all.find((candidate) => sameLiveRef(candidate.ref, ref));
    record.memories = options.result.changes.created.map((ref) => {
      const memory = find(ref);
      return memory ? displayTextOf(memory, all) : formatLiveRef(ref);
    });
    record.updated = options.result.changes.updated.map((ref) => {
      // The shown record is the NEW text (the result's own memory); `was:` is
      // the prior text. Searching `all` first would find the prior copy.
      const memory =
        options.result?.memories.find((candidate) => sameLiveRef(candidate.ref, ref)) ?? find(ref);
      if (!memory) return formatLiveRef(ref);
      const before = priorByKey.get(`${ref.chunk_id}\u0000${ref.memory_id}`);
      const shown = displayTextOf(memory, all);
      const was = before ? wasLinesOf(before, memory) : [];
      return was.length > 0 ? `${shown}\n${was.join("\n")}` : shown;
    });
    record.removed = options.result.changes.removed.map((ref) => {
      const memory = priorByKey.get(`${ref.chunk_id}\u0000${ref.memory_id}`);
      return memory ? displayTextOf(memory, all) : formatLiveRef(ref);
    });
  }
  return record;
}

/**
 * A recovery completion's body: the accepted attempt's immutable DELTA plus the
 * active set it started from (for `was:` and removal text). Display is
 * best-effort, so unreadable accepted history returns `undefined` instead of
 * failing the completed run: the record then omits the authoritative-body
 * marker and hydration keeps any cached body. The disclosure and this
 * attempt's metrics stand.
 */
function acceptedDisplayBody(
  sessionId: string,
  blockId: string
): { result: LiveAttemptDelta; priorMemories: readonly LiveMemory[] } | undefined {
  try {
    const delta = readCommittedBlockDelta(sessionId, blockId);
    if (!delta) return undefined;
    return {
      result: { memories: delta.memories, changes: delta.changes },
      priorMemories: readLiveMemoriesBeforeBlock(sessionId, blockId),
    };
  } catch (error) {
    logLiveExtraction(
      sessionId,
      "WARN",
      `Failed to read the accepted result for the recovery display: ${errorText(error)}`
    );
    return undefined;
  }
}

/**
 * Whether the frozen eligible range is only a provider-request error turn. Such
 * a turn must complete with zero new memories and no model call.
 */
export function isProviderErrorOnlyRange(
  entries: readonly SessionEntry[],
  nativeEntryIds: readonly string[]
): boolean {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const messages: Array<{ role?: unknown; [key: string]: unknown }> = [];
  for (const id of nativeEntryIds) {
    const entry = byId.get(id);
    if (entry?.type === "message" && entry.message) {
      messages.push(entry.message as { role?: unknown; [key: string]: unknown });
    }
  }
  if (messages.length === 0) return false;
  if (!messages.every((message) => message.role === "assistant")) return false;
  return messages.every((message) => isErrorAssistant(message));
}

/** Render one label field definition and its nested fields, indented. */
function formatLabelField(name: string, field: EntityLabelField, indent: string): string[] {
  const description = field.description.length > 0 ? `: ${field.description}` : "";
  const lines = [`${indent}- ${name} (${field.type})${description}`];
  for (const value of field.values) {
    const valueDescription = value.description.length > 0 ? `: ${value.description}` : "";
    lines.push(`${indent}  - ${value.value}${valueDescription}`);
  }
  for (const [childName, child] of Object.entries(field.fields)) {
    lines.push(...formatLabelField(childName, child, `${indent}  `));
  }
  return lines;
}

/**
 * Render the bank's full label definitions (descriptions, formats, and allowed
 * values) so the extractor can pick valid names.
 */
function formatEntityLabels(groups: readonly EntityLabelGroup[]): string {
  if (groups.length === 0) return "(none)";
  const lines: string[] = [];
  for (const group of groups) {
    const flags = group.type;
    const description = group.description.length > 0 ? `: ${group.description}` : "";
    lines.push(`- ${group.key} (${flags})${description}`);
    for (const value of group.values) {
      const valueDescription = value.description.length > 0 ? `: ${value.description}` : "";
      lines.push(`  - ${value.value}${valueDescription}`);
    }
    for (const [name, field] of Object.entries(group.fields)) {
      lines.push(...formatLabelField(name, field, "  "));
    }
  }
  return lines.join("\n");
}

/** Normalized tool-loop transcript and cache diagnostics for the block artifact. */
function extractorOutput(records: readonly LiveRequestRecord[]): SafeJsonRecord {
  return {
    finalized: true,
    requests: records.map((record) => {
      // The extraction model's thinking is kept verbatim, never truncated.
      const thinking = thinkingOf(record.response);
      return {
        request_seq: record.request_seq,
        durationMs: record.durationMs,
        ...(record.stopReason !== undefined ? { stopReason: record.stopReason } : {}),
        ...(record.errorMessage !== undefined ? { errorMessage: record.errorMessage } : {}),
        output: record.output,
        ...(thinking.length > 0 ? { thinking } : {}),
        ...(record.toolResults ? { toolResults: record.toolResults } : {}),
        ...(record.usage
          ? {
              usage: {
                input: record.usage.input,
                output: record.usage.output,
                cacheRead: record.usage.cacheRead,
                cacheWrite: record.usage.cacheWrite,
                totalTokens: record.usage.totalTokens,
                cost: record.usage.cost,
              },
            }
          : {}),
        ...(record.cacheComparison
          ? {
              cacheComparison: {
                reusableTokens: record.cacheComparison.reusableTokens,
                missedTokens: record.cacheComparison.missedTokens,
              },
            }
          : {}),
      };
    }),
  } as unknown as SafeJsonRecord;
}

/** Task instructions for the transcript; a missing task never blocks the report. */
function readTaskInstructions(
  sessionId: string,
  blockId: string
): { main: string; reprompt?: string } | undefined {
  try {
    const instructions = readLiveExtractionTask(sessionId, blockId).instructions;
    return instructions ? { main: instructions.main, reprompt: instructions.reprompt } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Publish one display update. Presentation is not extraction outcome state: a
 * display failure (e.g. an unwritable disk copy) is logged and never fails an
 * attempt that was opened or committed successfully.
 */
function publishDisplayUpdate(
  sessionId: string,
  onUpdate: ((record: LiveDisplayRecord) => void) | undefined,
  record: LiveDisplayRecord
): void {
  try {
    onUpdate?.(record);
  } catch (error) {
    logLiveExtraction(
      sessionId,
      "WARN",
      `Failed to publish live display update: ${errorText(error)}`
    );
  }
}

/** Write the block's human-readable attempt transcript; never fails the attempt. */
function writeAttemptReport(input: LiveAttemptReportInput): void {
  try {
    const path = getLiveAttemptReportPath(input.sessionId, input.blockId, input.attempt);
    mkdirSync(join(path, ".."), { recursive: true });
    const task = readTaskInstructions(input.sessionId, input.blockId);
    atomicWriteFileSync(
      path,
      formatLiveAttemptReport({
        ...input,
        ...(task ? { task } : {}),
        generatedAt: new Date().toISOString(),
      })
    );
  } catch (error) {
    // The transcript is a human view, never recovery state — but a silent miss
    // would look like a broken link, so the failure is recorded.
    logLiveExtraction(input.sessionId, "WARN", `attempt.md write failed: ${errorText(error)}`);
  }
}

/**
 * Resolve the exact frozen model from the saved descriptor. This never falls
 * back to the current foreground selection; an unavailable saved model blocks.
 */
function resolveModel(ctx: ExtensionContext, descriptor: LiveBlockDescriptor): Model<Api> {
  const model = ctx.modelRegistry.find(descriptor.request.provider, descriptor.request.model);
  if (!model) {
    throw new LiveBlockerError(
      `saved extraction model ${descriptor.request.provider}/${descriptor.request.model} is unavailable in the current registry`
    );
  }
  return model;
}

/** Safe provider options recovered from a saved descriptor for a cold restore. */
function savedStreamOptions(descriptor: LiveBlockDescriptor): LiveStreamOptions {
  const options: LiveStreamOptions = {};
  const saved = descriptor.request.request_options;
  if (saved) {
    if (typeof saved.session_id === "string" && saved.session_id.length > 0) {
      options.sessionId = saved.session_id;
    }
    if (typeof saved.cache_retention === "string") {
      options.cacheRetention = saved.cache_retention as LiveStreamOptions["cacheRetention"];
    }
    if (typeof saved.tool_choice === "string") {
      options.toolChoice = saved.tool_choice as LiveStreamOptions["toolChoice"];
    }
    // Full safe generation controls captured with the frozen request, with the
    // controls resolved on the foreground request path layered over the
    // descriptor-carried settings. A legacy descriptor carries only the latter,
    // so a cold restore degrades to exactly the pre-existing behavior.
    Object.assign(options, savedResolvedOptions(saved));
  }
  const thinking = descriptor.request.thinking;
  if (typeof thinking === "string" && thinking !== "off") {
    options.reasoning = thinking as LiveStreamOptions["reasoning"];
  }
  return options;
}

/**
 * Routing facts for one request: replay state plus the capture-time and
 * replay-time gates that decided it. Only booleans and enum names are kept; the
 * header value and dict never reach the wire record.
 */
function routingWireFacts(
  headers: ProviderHeaders | undefined,
  source: LiveRoutingHeaderSource,
  observed: boolean,
  probe: LiveRoutingProbe | undefined,
  scope: RoutingReplayScope | undefined
): Pick<
  LiveWireDebug,
  | "routingHeader"
  | "routingHeaderSource"
  | "routingHeaderObserved"
  | "routingHeadersHook"
  | "routingHeaderAtHook"
  | "routingHeaderAtPairing"
  | "routingModelAtHook"
  | "routingSessionAtHook"
  | "routingPaired"
  | "routingSessionMatch"
  | "routingModelMatch"
> {
  return {
    routingHeader: headers !== undefined,
    routingHeaderSource: headers === undefined ? "none" : source,
    routingHeaderObserved: observed,
    ...(probe
      ? {
          routingHeadersHook: probe.headersHook,
          routingHeaderAtHook: probe.headerAtHook,
          routingHeaderAtPairing: probe.headerAtPairing,
          routingModelAtHook: probe.modelAtHook,
          routingSessionAtHook: probe.sessionAtHook,
          routingPaired: probe.paired,
        }
      : {}),
    ...(scope
      ? { routingSessionMatch: scope.sessionMatch, routingModelMatch: scope.modelMatch }
      : {}),
  };
}

/**
 * Content-free wire facts for one request. The routing facts are decided here,
 * before the body exists; the payload hook adds the block-array digest and body
 * size later. A fresh object is made per request so an unobserved body can
 * never inherit the previous request's digest.
 */
function wireDebugFor(
  prefixReuse: LiveExtractionMetrics["prefixReuse"],
  routing: ReturnType<typeof routingWireFacts>,
  cacheSessionId: unknown
): LiveWireDebug {
  return {
    ...(prefixReuse ? { prefixReuse } : {}),
    ...routing,
    promptCacheKey: false,
    sessionId: typeof cacheSessionId === "string" && cacheSessionId.length > 0,
  };
}

function makeRequestFunction(
  registry: ModelRegistry,
  model: Model<Api>,
  routingHeader: CapturedRoutingHeader | undefined,
  routingSource: LiveRoutingHeaderSource,
  routingObserved: boolean,
  routingProbe: LiveRoutingProbe | undefined,
  sessionId: string | undefined,
  prefixReuse: LiveExtractionMetrics["prefixReuse"]
): LiveRequestFunction {
  // Inject only the scoped allowlisted header through the direct
  // `ModelRegistry.streamSimple` options. `ModelRuntime.prepareRequest` merges
  // provider auth headers under these options, so provider-generated auth and
  // other headers are preserved; no foreground callbacks are replayed.
  const headers = getReplayRoutingHeaders(routingHeader, model, sessionId);
  const routing = routingWireFacts(
    headers,
    routingSource,
    routingObserved,
    routingProbe,
    routingReplayScope(routingHeader, model, sessionId)
  );
  let wire = wireDebugFor(prefixReuse, routing, undefined);
  const request: LiveRequestFunction = (_model, context, options) => {
    wire = wireDebugFor(prefixReuse, routing, options.sessionId);
    return registry.streamSimple(model, context, {
      ...options,
      // Anthropic message threads (pi 1.5.1) key on `options.sessionId`, and a
      // replay carries the foreground's session id. Without this flag a
      // background request could overwrite that session's thread state (losing
      // the foreground's server-side prompt cache) or race the foreground with
      // `thread_already_continued`/`in_flight` 400s. Anthropic memory-schema
      // injection is already a known limitation; this stays correct regardless.
      disableContinuation: true,
      ...(headers ? { headers } : {}),
      // Observe the final body and send it unchanged: its digest and size are
      // the only content-free way to tell a lost prefix from an accounting gap.
      onPayload: (payload: unknown) => {
        Object.assign(wire, wireBodyFacts(payload));
        return payload;
      },
    } as ModelsSimpleStreamOptions);
  };
  request.wireDebug = () => wire;
  return request;
}

/**
 * Request closure that replays the immutable captured MAIN body. The SDK
 * serializes only the minimal tail context; the pipeline's own trusted
 * `onPayload` appends that whole serialized tail to the captured body. The
 * backend sanitizer still strips every foreign foreground callback. The
 * original logical cache id is replayed, while the routing header stays scoped
 * to the physical source session. The extraction's own requested stream options
 * authorize a minimal generation-control overlay; the copied foreground body is
 * preserved otherwise.
 */
function makePreparedRequestFunction(
  registry: ModelRegistry,
  model: Model<Api>,
  routingHeader: CapturedRoutingHeader | undefined,
  routingSource: LiveRoutingHeaderSource,
  routingObserved: boolean,
  routingProbe: LiveRoutingProbe | undefined,
  routingSessionId: string | undefined,
  plan: LivePreparedReplayPlan,
  logicalSessionId: string | undefined,
  prefixReuse: LiveExtractionMetrics["prefixReuse"],
  replayState: { invoked: boolean },
  reportGenerationOverrides?: (keys: readonly string[]) => void
): LiveRequestFunction {
  const headers = getReplayRoutingHeaders(routingHeader, model, routingSessionId);
  const routing = routingWireFacts(
    headers,
    routingSource,
    routingObserved,
    routingProbe,
    routingReplayScope(routingHeader, model, routingSessionId)
  );
  let reported = false;
  let wire = wireDebugFor(prefixReuse, routing, undefined);
  const request: LiveRequestFunction = (_model, context, options) => {
    wire = wireDebugFor(prefixReuse, routing, logicalSessionId ?? options.sessionId);
    return registry.streamSimple(model, context, {
      ...options,
      ...(logicalSessionId ? { sessionId: logicalSessionId } : {}),
      // Same continuation hazard as makeRequestFunction: the replayed body is
      // keyed to the foreground session id, so never touch its thread state.
      disableContinuation: true,
      ...(headers ? { headers } : {}),
      onPayload: (payload: unknown) => {
        replayState.invoked = true;
        const body = replayLivePreparedBody(plan, payload, options, (keys) => {
          if (reported || keys.length === 0) return;
          reported = true;
          reportGenerationOverrides?.(keys);
        });
        // Measure the replayed body, not the SDK-serialized tail it replaced.
        Object.assign(wire, wireBodyFacts(body));
        return body;
      },
    } as ModelsSimpleStreamOptions);
  };
  request.wireDebug = () => wire;
  return request;
}

/**
 * Decide whether a prepared candidate may replace reconstruction. A warm
 * snapshot is proved against the queued descriptor's settled-run scope; a disk
 * sidecar is additionally validated by the persistence lane. Every rejection is
 * content-free and happens before any request is sent.
 */
function decidePreparedReplay(
  snapshot: LivePreparedPrefixSnapshot,
  descriptor: LiveBlockDescriptor,
  model: Model<Api>,
  warm: boolean
): LivePreparedReplayDecision {
  if (warm && !preparedSnapshotMatchesDescriptor(snapshot, descriptor)) {
    return { ok: false, reason: "prepared snapshot scope mismatch" };
  }
  if (!warm) {
    const validation = validateLivePreparedSnapshot(snapshot, descriptor);
    if (!validation.ok) {
      return { ok: false, reason: validation.reason ?? "prepared snapshot rejected" };
    }
  }
  return planLivePreparedReplay(snapshot, model);
}

/** One queued block with its attempt opened, fenced, and its frozen reads. */
interface BlockAttempt {
  options: ProcessLiveQueueOptions;
  block: LiveQueueBlock;
  extractionId: string;
  mode: LiveOperationMode;
  descriptor: LiveBlockDescriptor;
  chunk: LiveSourceChunk;
  parsed: ReturnType<typeof assertLiveSourceReady>;
  running: LiveQueueBlock;
  anchor: string;
  generationSessionId: string | undefined;
  /** A reroll reopens a committed block so its fresh result replaces that block. */
  reroll: boolean;
  /** Explicit single-block work is user-requested and runs through the pause. */
  explicit: boolean;
  /** The block's own invalidation mark, which a reroll replaces. */
  invalidatedField: { invalidated?: boolean };
  /** The session's frozen bank, or null when no saved work recorded one. */
  sessionBankId: string | null;
}

/** The prompt, tools, and prior history one attempt is planned against. */
interface BlockPlan {
  labelGroups: EntityLabelGroup[];
  prompt: LivePrompt;
  priorMemories: LiveMemory[];
  tools: LiveMemoryToolsDispatcher;
}

/** The provider request reconstructed for this attempt. */
interface BlockRequest {
  context: Context;
  model: Model<Api>;
  streamOptions: LiveStreamOptions;
  registry: ModelRegistry;
  routingHeader: CapturedRoutingHeader | undefined;
  /** Where a replayed header came from; recorded in the cache-debug artifact. */
  routingHeaderSource: LiveRoutingHeaderSource;
  routingObserved: boolean;
  routingProbe: LiveRoutingProbe | undefined;
  replayPlan: LivePreparedReplayPlan | undefined;
  replaySnapshot: LivePreparedPrefixSnapshot | undefined;
  prefixReuse: LiveExtractionMetrics["prefixReuse"];
  usageModel: ReturnType<typeof usageModelOf>;
}

/** One attempt's completed request loop. */
interface BlockRunResult {
  records: LiveRequestRecord[];
  result: LiveToolResult;
}

/** Run one queued block through guard, model loop, and commit. */
async function runBlock(
  options: ProcessLiveQueueOptions,
  block: LiveQueueBlock,
  extractionId: string,
  mode: LiveOperationMode
): Promise<BlockOutcome> {
  const attempt = openBlockAttempt(options, block, extractionId, mode);
  const providerErrorOnly = completeProviderErrorOnly(attempt);
  if (providerErrorOnly) return providerErrorOnly;
  const plan = await planBlockAttempt(attempt);
  const request = prepareBlockRequest(attempt);
  const completed = await runBlockRequests(attempt, plan, request);
  const committed = commitBlockAttempt(attempt, plan, completed);
  publishBlockCompletion(attempt, plan, request, completed, committed);
  return { committed: true };
}

/**
 * Open the block's attempt: source/identity/bank guards, the pause fence, and
 * the running display record.
 */
function openBlockAttempt(
  options: ProcessLiveQueueOptions,
  block: LiveQueueBlock,
  extractionId: string,
  mode: LiveOperationMode
): BlockAttempt {
  const { sessionId, sessionPath, config, ctx } = options;
  const descriptor = readLiveDescriptor(sessionId, block.block_id);
  const chunk = readLiveSourceChunk(sessionId, block.block_id);
  const generationSessionId = ctx.sessionManager.getSessionId() ?? undefined;
  const anchor = descriptor.current_anchor_entry_id;
  // A reroll reopens a committed block so its output replaces the block
  // instead of appending a second one. Its fresh result also replaces the
  // block's invalidation mark: the new extraction is untested, so republished
  // display records no longer show it as INVALIDATED. A recovery keeps the
  // accepted commit and its marks; an extract starts from nothing committed.
  const reroll = mode === "reroll";
  const invalidated = blockInvalidated(sessionId, block.block_id) && !reroll;
  const invalidatedField = invalidated ? { invalidated: true } : {};
  // The session's frozen bank: work whose own bank disagrees with it can never
  // be imported, so it blocks instead of merging two banks' memories.
  const sessionBankId = sessionLiveBankId(sessionId);

  // Guards run before an attempt is opened: a blocked or failed guard must not
  // consume a provider attempt (attempt 0 is reserved, not counted). The block's
  // own frozen bank id and the session's frozen bank (not the current config)
  // are what the guard compares.
  const parsed = assertLiveSourceReady({
    sessionPath,
    sessionId,
    frozenBankId: descriptor.bank_id,
    ...(sessionBankId !== null ? { sessionBankId } : {}),
    config,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  assertLiveBoundaryValid(parsed.entries);
  assertLiveBlockSourceEligible(sessionId, block.block_id);

  // Explicit single-block work (extract-redo/extract-step) is user-requested
  // and runs through the pause.
  const explicit = options.explicitBlockId === block.block_id;
  // Defense in depth: no attempt starts while extraction is paused, whatever
  // path reached the queue. Only explicit user work is exempt; an automatic
  // reroll (a retried redo) pauses like any other background work.
  if (config.extractionPause && !explicit) {
    throw new LivePauseError();
  }
  const running = markLiveBlockRunning(sessionId, block.block_id, {
    ...(options.claim ? { claim: options.claim } : {}),
    mode,
  });
  publishDisplayUpdate(
    sessionId,
    options.onUpdate,
    buildDisplayRecord({
      sessionId,
      blockId: block.block_id,
      sourceAnchorEntryId: anchor,
      attempt: running.attempt,
      status: "running",
      ...(generationSessionId ? { generationSessionId } : {}),
      ...invalidatedField,
    })
  );

  return {
    options,
    block,
    extractionId,
    mode,
    descriptor,
    chunk,
    parsed,
    running,
    anchor,
    generationSessionId,
    reroll,
    explicit,
    invalidatedField,
    sessionBankId,
  };
}

/**
 * The provider-error-only commit path. Returns null when the range needs a real
 * request.
 */
function completeProviderErrorOnly(attempt: BlockAttempt): BlockOutcome | null {
  const {
    options,
    block,
    descriptor,
    parsed,
    running,
    anchor,
    generationSessionId,
    mode,
    invalidatedField,
  } = attempt;
  const { sessionId } = options;
  // Provider-error-only turns complete with zero memories and no model call.
  if (isProviderErrorOnlyRange(parsed.entries, descriptor.native_entry_ids)) {
    // Committed history is required here (the result adopts it): an unreadable
    // history raises before anything is written instead of discarding the set.
    const snapshot = readLiveSnapshot(sessionId);
    const priorMemories = snapshot?.memories ?? [];
    const result: LiveToolResult = {
      memories: priorMemories,
      changes: { created: [], updated: [], removed: [] },
    };
    const committed = commitLiveBlock(sessionId, block.block_id, {
      ...(options.claim ? { claim: options.claim } : {}),
      result,
      metadata: { provider_error_only: true },
      mode,
    });
    // A recovery that lands on a provider-error-only range still completed
    // without adopting anything; disclose it like any other recovery and show
    // the accepted attempt it ran beside.
    const recovery = mode === "recover-accepted";
    const displayBody = recovery
      ? acceptedDisplayBody(sessionId, block.block_id)
      : { result, priorMemories };
    refreshLiveReview(sessionId, "finalized");
    writeAttemptReport({
      sessionId,
      blockId: block.block_id,
      attempt: running.attempt,
      status: "complete",
      sourceStart: descriptor.start_entry_id,
      sourceEnd: descriptor.end_entry_id,
      records: [],
      priorMemories,
    });
    publishDisplayUpdate(
      sessionId,
      options.onUpdate,
      buildDisplayRecord({
        sessionId,
        blockId: block.block_id,
        sourceAnchorEntryId: anchor,
        attempt: running.attempt,
        status: "complete",
        ...(generationSessionId ? { generationSessionId } : {}),
        ...displayBody,
        // No model call: this attempt generated no memory text, even when a
        // recovery displays the accepted body.
        metrics: {
          requests: [],
          estimatedMemoryTokens: estimatedMemoryTokens(attemptDelta(result)),
        },
        updatedAt: committed.snapshot.updated_at,
        ...(recovery ? { adoptedNothing: true } : {}),
        ...invalidatedField,
      })
    );
    return { committed: true };
  }

  return null;
}

/**
 * Plan the attempt: bank inputs, labels, the prompt persisted on the frozen
 * task, and the memory tools staged against the pre-target history.
 */
async function planBlockAttempt(attempt: BlockAttempt): Promise<BlockPlan> {
  const { options, block, chunk, parsed, reroll } = attempt;
  const { sessionId, config, client } = options;
  // A reroll stages against the pre-target state plus its own earlier creates:
  // the same baseline commit adopts, so an earlier record it once removed is
  // visible (and re-removable) and its own output stays editable by ref. Only
  // its own unasserted creates are dropped at adoption; earlier edits and
  // removals revert unless re-asserted.
  const blockDelta = reroll
    ? (readCommittedBlockDelta(sessionId, block.block_id)?.memories ?? [])
    : [];
  const before = reroll ? readLiveMemoriesBeforeBlock(sessionId, block.block_id) : [];
  const beforeKeys = new Set(before.map((memory) => liveRefKey(memory.ref)));
  const supersededCreates = blockDelta.filter((memory) => !beforeKeys.has(liveRefKey(memory.ref)));

  // The prior set is the adoption baseline: it must be known before any model
  // request. True absence is empty; an unreadable snapshot raises a
  // `LiveStoreError`, which blocks the run here with prior state untouched.
  const snapshot = readLiveSnapshot(sessionId);

  const inputs = await client.getBankExtractionInputs(options.signal);
  if (!inputs.success || !inputs.inputs) {
    throw new Error(inputs.error ?? "failed to fetch bank extraction inputs");
  }
  if (inputs.inputs.retainMission.trim().length === 0) {
    throw new LiveBlockerError("target bank has no usable retain mission for live extraction");
  }
  const normalizedLabels = normalizeEntityLabels(inputs.inputs.entityLabels);
  if (!normalizedLabels.ok) {
    throw new Error(`invalid bank entity labels: ${normalizedLabels.errors.join("; ")}`);
  }
  const labelGroups = normalizedLabels.groups;

  const metadata = resolveParsedSessionMetadata(parsed.header, parsed.entries, parsed.meta, config);
  const followupAnswers = options.extraContext?.trim();
  const promptInputs: LivePromptInputs = {
    RETAIN_MISSION: inputs.inputs.retainMission,
    DRAFT_ONCE: config.extractionDraftOnce === false ? "" : loadDraftOncePrompt(),
    ENTITY_LABELS: formatEntityLabels(labelGroups),
    SESSION_CONTEXT: followupAnswers
      ? `${metadata.context}\n\nUser answers to open review questions (interpretation context, not new source evidence; apply them to create or correct memories):\n${followupAnswers}`
      : metadata.context,
    PROJECT: parsed.project,
    CWD: parsed.header.cwd,
    CHUNK_ID: chunk.chunk_id,
    SOURCE_MAPPING: buildSourceMapping(chunk),
    TOOL_SCHEMAS: renderLiveToolSchemaText(liveMemoryToolSchemas()),
  };
  const prompt = renderLivePrompt(promptInputs);
  try {
    updateLiveExtractionTask(sessionId, block.block_id, {
      instructions: { main: prompt.main, reprompt: prompt.reprompt },
      prompt: promptInputs as unknown as SafeJsonRecord,
    });
  } catch (error) {
    logLiveExtraction(sessionId, "WARN", `Failed to persist extraction task: ${errorText(error)}`);
  }

  // A reroll looks like the first extraction of these turns: the replaced
  // attempt's records are invisible to the model (identical prompt and prior
  // memories), and the fresh output replaces the block's contribution exactly
  // at commit. Its earlier edits/removals revert the same way.
  const priorMemories = reroll ? before : (snapshot?.memories ?? []);
  const committedBlocks = reroll
    ? (snapshot?.history ?? []).filter((entry) => entry.block_id !== block.block_id)
    : (snapshot?.history ?? []);
  const sourceChunks = snapshot?.chunks ?? [];

  const tools = createLiveMemoryTools({
    priorMemories,
    sourceChunks,
    currentChunk: chunk,
    committedBlocks,
    currentBankLabelGroups: labelGroups,
    // A reroll's adopted set drops its own unasserted output; finalize must
    // validate that exact set.
    ...(reroll ? { supersededMemories: supersededCreates } : {}),
  });

  return { labelGroups, prompt, priorMemories, tools };
}

/**
 * Resolve the provider request: physical model/options, the routing replay
 * value, and the prepared-prefix replay or source reconstruction. The
 * extraction instruction is appended by the loop. Nothing is sent here.
 */
function prepareBlockRequest(attempt: BlockAttempt): BlockRequest {
  const { options, block, descriptor } = attempt;
  const { sessionId, ctx } = options;
  const frozen = options.getFrozenCapture?.(block.block_id);
  let context: Context | undefined;
  let model: Model<Api>;
  let streamOptions: LiveStreamOptions;
  let registry: ModelRegistry;
  let routingHeader: CapturedRoutingHeader | undefined;
  // Where a replayed header came from; recorded in the cache-debug artifact.
  let routingHeaderSource: LiveRoutingHeaderSource = "none";
  // Capture-time observation, distinct from replay: proves the header was ever
  // on the wire for this run even when every replay check refuses it.
  let routingObserved = false;
  // Capture-time gates (booleans only) ride the frozen capture; a cold process
  // observed nothing, so the cache-debug line reports them as unknown.
  const routingProbe = frozen?.routingProbe;
  if (frozen) {
    // The request-time physical model/options are retained in RAM; a later
    // foreground model switch must not change this queued block's request.
    model = frozen.model;
    streamOptions = frozen.streamOptions;
    registry = frozen.registry;
    routingHeader = frozen.routingHeader;
    if (routingHeader !== undefined) {
      routingHeaderSource = "ram";
      routingObserved = true;
    }
  } else {
    model = resolveModel(ctx, descriptor);
    streamOptions = savedStreamOptions(descriptor);
    registry = ctx.modelRegistry;
    // Cold reconstruction has no in-RAM capture: no routing value is inferred.
    routingHeader = undefined;
  }

  // The durable block record outlives both the RAM capture and the prepared
  // sidecar's expiry window, so a cold process still replays the value. The
  // regular replay checks (same physical model, same source session) still run
  // when the header is built.
  if (routingHeader === undefined) {
    const diskRecord = readLiveRoutingRecord(sessionId, block.block_id);
    if (diskRecord.warning !== undefined) {
      logLiveExtraction(sessionId, "WARN", `routing record ignored (${diskRecord.warning})`);
    }
    if (diskRecord.capture !== undefined) {
      routingHeader = diskRecord.capture;
      routingHeaderSource = "disk";
      routingObserved = true;
    }
  } else {
    // A warm capture is authoritative for this block; refresh the durable record
    // so it survives a restart and a later redo (older blocks gain one too).
    try {
      writeLiveRoutingRecord(sessionId, block.block_id, routingHeader);
    } catch (error) {
      logLiveExtraction(sessionId, "WARN", `Failed to persist routing record: ${errorText(error)}`);
    }
  }

  // A shortened retry drops the older prefix context and never replays a
  // captured body: the request is intentionally smaller, and the cache miss is
  // accepted and disclosed. Selection only bounds what is kept; it never gates
  // dispatch.
  const shortened: LiveShortenedPrefix | undefined = options.shortenedContext
    ? {
        budgetChars: shortenedBudgetChars(options.config, model),
        priorRanges: shortenedPriorRanges(sessionId, block.block_id),
      }
    : undefined;

  // Prefer a warm prepared prefix, then a validated on-disk sidecar, before
  // reconstructing from source. A snapshot only replaces the provider prefix;
  // the authoritative source/method/retention/bank guards above still ran and
  // an unusable snapshot falls back to reconstruction before any request.
  const warmPrepared =
    !shortened && frozen
      ? (frozen as { preparedPrefix?: LivePreparedPrefixSnapshot }).preparedPrefix
      : undefined;
  let diskPrepared: LivePreparedPrefixSnapshot | undefined;
  if (!shortened && !warmPrepared && descriptor.prepared_snapshot === true) {
    const diskRead = readLivePreparedSnapshot(descriptor);
    diskPrepared = diskRead.snapshot;
    if (diskRead.warning !== undefined) {
      ctx.ui.notify(
        `Exact prepared-request replay unavailable (${diskRead.warning}); ` +
          "reconstructing from source.",
        "warning"
      );
    }
  }
  const preparedCandidate = warmPrepared ?? diskPrepared;
  // A reload drops the in-RAM header capture; the snapshot's paired value
  // restores it so the replay keeps the provider's prompt-cache namespace.
  if (routingHeader === undefined && preparedCandidate) {
    routingHeader = routingHeaderFromSnapshot(preparedCandidate);
    if (routingHeader !== undefined) {
      routingHeaderSource = "sidecar";
      routingObserved = true;
    }
  }
  let replayPlan: LivePreparedReplayPlan | undefined;
  let replaySnapshot: LivePreparedPrefixSnapshot | undefined;
  if (preparedCandidate) {
    const decision = decidePreparedReplay(
      preparedCandidate,
      descriptor,
      model,
      warmPrepared !== undefined
    );
    if (decision.ok) {
      replayPlan = decision.plan;
      replaySnapshot = preparedCandidate;
      context = buildPreparedTailContext(preparedCandidate);
    } else {
      logLiveExtraction(
        sessionId,
        "WARN",
        `prepared prefix replay fallback (${decision.reason}); reconstructing from source`
      );
    }
  }

  if (!context) {
    if (frozen && !shortened) {
      context = frozen.context;
    } else {
      const bounds: LiveFrozenBounds = {
        sessionId,
        startEntryId: descriptor.start_entry_id,
        endEntryId: descriptor.end_entry_id,
        nativeEntryIds: [...descriptor.native_entry_ids],
      };
      const reconstructed = reconstructSavedPrefix(
        ctx,
        descriptor.source_session_file,
        bounds,
        descriptor.request,
        shortened ? { shortened } : undefined
      );
      if (reconstructed.fidelity === "blocked") {
        throw new LiveBlockerError(
          `saved extraction context is not reconstructable: ${reconstructed.warnings.join("; ")}`
        );
      }
      context = reconstructed.context;
    }
  }

  let prefixReuse: LiveExtractionMetrics["prefixReuse"] = replayPlan ? "replayed-body" : undefined;
  if (!replayPlan) {
    // The extraction instruction (policy, schemas, and batch protocol) is
    // appended as an ordinary user message; no tool declarations are ever added,
    // so the captured prefix is never rewritten.
    prefixReuse = shortened ? "shortened" : "tail-delta";
  }

  // The physical request model is resolved before any request; persist it per
  // request so the report never labels usage with the response or current ctx.
  const usageModel = usageModelOf(model);

  return {
    context,
    model,
    streamOptions,
    registry,
    routingHeader,
    routingHeaderSource,
    routingObserved,
    routingProbe,
    replayPlan,
    replaySnapshot,
    prefixReuse,
    usageModel,
  };
}

/** Run the bounded request loop for one attempt. */
async function runBlockRequests(
  attempt: BlockAttempt,
  plan: BlockPlan,
  request: BlockRequest
): Promise<BlockRunResult> {
  const {
    options,
    block,
    descriptor,
    extractionId,
    running,
    anchor,
    generationSessionId,
    explicit,
    invalidatedField,
    sessionBankId,
  } = attempt;
  const { sessionId, config, sessionPath } = options;
  const { priorMemories, tools, prompt } = plan;
  const {
    context,
    model,
    streamOptions,
    registry,
    routingHeader,
    routingHeaderSource,
    routingObserved,
    routingProbe,
    replayPlan,
    replaySnapshot,
    prefixReuse,
    usageModel,
  } = request;
  const partialRecords: LiveRequestRecord[] = [];
  // A prepared replay is only valid if the provider invokes the payload hook;
  // otherwise the tail-only context would be sent without the captured prefix.
  const replayState = { invoked: false };
  const reportGenerationOverrides = (keys: readonly string[]): void => {
    logLiveExtraction(
      sessionId,
      "WARN",
      `prepared replay: extraction generation controls differ from the copied foreground body (${keys.join(", ")}); prompt-cache reuse is uncertain`
    );
  };
  const loop = await runLiveExtraction({
    context,
    model,
    request: replayPlan
      ? makePreparedRequestFunction(
          registry,
          model,
          routingHeader,
          routingHeaderSource,
          routingObserved,
          routingProbe,
          sessionId,
          replayPlan,
          replaySnapshot?.sessionId,
          prefixReuse,
          replayState,
          reportGenerationOverrides
        )
      : makeRequestFunction(
          registry,
          model,
          routingHeader,
          routingHeaderSource,
          routingObserved,
          routingProbe,
          sessionId,
          prefixReuse
        ),
    tools,
    prompt,
    streamOptions,
    prefixReuse,
    ...(options.signal ? { signal: options.signal } : {}),
    guard: () => {
      // Explicit single-block work is a user request; the pause gates every
      // automatic attempt, including an automatic reroll's retry.
      if (!explicit) assertExtractionNotPaused(config);
      const guarded = assertLiveSourceReady({
        sessionPath,
        sessionId,
        frozenBankId: descriptor.bank_id,
        ...(sessionBankId !== null ? { sessionBankId } : {}),
        config,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      assertLiveBoundaryValid(guarded.entries);
      assertLiveBlockSourceEligible(sessionId, block.block_id);
    },
    // Preserve partial request accounting even when the loop later fails; a
    // persistence failure is logged and never silently inferred as zero.
    onRequest: (record) => {
      partialRecords.push(record);
      try {
        mergeLiveUsageRequests(
          sessionId,
          extractionId,
          block.block_id,
          "extractor",
          liveUsageRequests(running.attempt, [record], usageModel)
        );
      } catch (error) {
        logLiveExtraction(sessionId, "WARN", `Failed to persist live usage: ${errorText(error)}`);
      }
      // Rewrite the transcript per request so a crash mid-attempt keeps the
      // thinking and tool calls up to the last request. The settlement write
      // replaces it; best-effort, like every other presentation write.
      writeAttemptReport({
        sessionId,
        blockId: block.block_id,
        attempt: running.attempt,
        status: "in-progress",
        model: `${model.provider}/${model.id}`,
        sourceStart: descriptor.start_entry_id,
        sourceEnd: descriptor.end_entry_id,
        records: [...partialRecords],
        metrics: metricsFromRecords(partialRecords, model.contextWindow, prefixReuse),
        priorMemories,
        prefixReuse,
      });
      try {
        options.onUpdate?.(
          buildDisplayRecord({
            sessionId,
            blockId: block.block_id,
            sourceAnchorEntryId: anchor,
            attempt: running.attempt,
            status: "running",
            ...(generationSessionId ? { generationSessionId } : {}),
            metrics: metricsFromRecords(partialRecords, model.contextWindow, prefixReuse),
            ...invalidatedField,
          })
        );
      } catch (error) {
        logLiveExtraction(
          sessionId,
          "WARN",
          `Failed to persist live request metrics: ${errorText(error)}`
        );
      }
    },
    maxRequests: options.maxRequests ?? LIVE_MAX_REQUESTS,
    maxCorrectiveReminders: options.maxCorrectiveReminders ?? LIVE_MAX_CORRECTIVE_REMINDERS,
    ...(options.maxProviderRetries !== undefined
      ? { maxProviderRetries: options.maxProviderRetries }
      : {}),
    ...(options.providerRetryBaseDelayMs !== undefined
      ? { providerRetryBaseDelayMs: options.providerRetryBaseDelayMs }
      : {}),
  });

  if (replayPlan && !replayState.invoked) {
    // Fail closed instead of committing output produced from a tail-only body.
    throw new Error("prepared replay: provider did not invoke the payload hook");
  }

  const result = loop.result;

  return { records: loop.records, result };
}

/**
 * Commit the finalized result and refresh the local archive. The source is
 * re-checked after the loop's last guard: a now-excluded range is never
 * committed.
 */
function commitBlockAttempt(
  attempt: BlockAttempt,
  plan: BlockPlan,
  completed: BlockRunResult
): ReturnType<typeof commitLiveBlock> {
  const { options, block, parsed, mode } = attempt;
  const { sessionId, config } = options;
  const { labelGroups } = plan;
  const { records, result } = completed;
  // The source can change after the loop's last guard (e.g. while the provider
  // response is adopted); never commit a now-excluded range.
  assertLiveBlockSourceEligible(sessionId, block.block_id);

  const committed = commitLiveBlock(sessionId, block.block_id, {
    ...(options.claim ? { claim: options.claim } : {}),
    result,
    output: extractorOutput(records),
    // The operation was resolved once, before the attempt opened.
    mode,
    // The block's provenance records the degraded mode it was extracted with.
    ...(options.shortenedContext ? { shortenedContext: true } : {}),
  });

  try {
    assembleLiveImportArchive({
      sessionId,
      snapshot: committed.snapshot,
      config,
      header: parsed.header,
      entries: parsed.entries,
      labelGroups,
      projectName: parsed.project,
      invalidatedRefs: liveInvalidatedMemoryRefs(sessionId),
    });
  } catch (error) {
    logLiveExtraction(
      sessionId,
      "WARN",
      `Live archive construction failed (work preserved): ${errorText(error)}`
    );
  }
  return committed;
}

/** Publish the completed block's attempt report and display record. */
function publishBlockCompletion(
  attempt: BlockAttempt,
  plan: BlockPlan,
  request: BlockRequest,
  completed: BlockRunResult,
  committed: ReturnType<typeof commitLiveBlock>
): void {
  const { options, block, descriptor, running, anchor, generationSessionId, invalidatedField } =
    attempt;
  const { sessionId } = options;
  const { priorMemories } = plan;
  const { model, prefixReuse } = request;
  const { records, result } = completed;
  // A recovery run adopts nothing: its own result is never the displayed
  // document. The body is the accepted attempt's records, sourced from
  // committed history so it exists even when no UI record was ever published;
  // its accounting still belongs to this attempt.
  const recovery = attempt.mode === "recover-accepted";
  const displayBody = recovery
    ? acceptedDisplayBody(sessionId, block.block_id)
    : { result, priorMemories };
  refreshLiveReview(sessionId, "finalized");
  writeAttemptReport({
    sessionId,
    blockId: block.block_id,
    attempt: running.attempt,
    status: "complete",
    model: `${model.provider}/${model.id}`,
    sourceStart: descriptor.start_entry_id,
    sourceEnd: descriptor.end_entry_id,
    records,
    metrics: metricsFromRecords(records, model.contextWindow, prefixReuse),
    result,
    priorMemories,
    prefixReuse,
  });

  publishDisplayUpdate(
    sessionId,
    options.onUpdate,
    buildDisplayRecord({
      sessionId,
      blockId: block.block_id,
      sourceAnchorEntryId: anchor,
      attempt: running.attempt,
      status: "complete",
      ...(generationSessionId ? { generationSessionId } : {}),
      ...displayBody,
      metrics: {
        ...metricsFromRecords(records, model.contextWindow, prefixReuse),
        // Accounting belongs to this attempt's produced records, never to the
        // accepted body a recovery displays.
        estimatedMemoryTokens: estimatedMemoryTokens(attemptDelta(result)),
      },
      updatedAt: committed.snapshot.updated_at,
      ...(recovery ? { adoptedNothing: true } : {}),
      ...invalidatedField,
    })
  );
}

/**
 * Record a failed/blocked block and emit its display update. Returns the
 * actionable message for the pass result.
 */
function recordBlockFailure(
  options: ProcessLiveQueueOptions,
  block: LiveQueueBlock,
  error: unknown,
  operation: LiveOperationMode
): string {
  const { sessionId } = options;
  const message = errorText(error);
  let attempt = block.attempt;
  const blocker = classifyBlocker(error);
  try {
    if (blocker) {
      markLiveBlockBlocked(sessionId, block.block_id, blocker, {
        ...(options.claim ? { claim: options.claim } : {}),
      });
    } else {
      markLiveBlockFailed(sessionId, block.block_id, {
        ...(options.claim ? { claim: options.claim } : {}),
        error: message,
      });
    }
    // The attempt may have failed before its reroll started; the durable intent
    // must outlive the failure so the retry rerolls instead of appending a block.
    if (operation === "reroll") {
      persistRedoIntent(sessionId, block.block_id, options.claim);
    }
  } catch {
    // Preserve the original failure; the block remains recoverable.
  }
  refreshLiveReview(sessionId);
  try {
    const current = loadLiveQueue(sessionId).blocks.find(
      (candidate) => candidate.block_id === block.block_id
    );
    if (current) attempt = current.attempt;
  } catch {
    // Keep the best-known attempt number.
  }
  let failureModel: Model<Api> | undefined;
  let failureStart: string | undefined;
  let failureEnd: string | undefined;
  try {
    const descriptor = readLiveDescriptor(sessionId, block.block_id);
    failureStart = descriptor.start_entry_id;
    failureEnd = descriptor.end_entry_id;
    failureModel = resolveModel(options.ctx, descriptor);
  } catch {
    // A missing saved model is already reported as the failure itself.
  }
  const failureRecords = error instanceof LiveLoopError ? error.records : [];
  const failurePrefixReuse = error instanceof LiveLoopError ? error.prefixReuse : undefined;
  const failureMetrics =
    failureRecords.length > 0
      ? metricsFromRecords(failureRecords, failureModel?.contextWindow, failurePrefixReuse)
      : undefined;
  // A failed attempt's thinking is as interesting as a successful one's.
  writeAttemptReport({
    sessionId,
    blockId: block.block_id,
    attempt,
    status: blocker ? "blocked" : "failed",
    ...(failureModel ? { model: `${failureModel.provider}/${failureModel.id}` } : {}),
    ...(failureStart && failureEnd ? { sourceStart: failureStart, sourceEnd: failureEnd } : {}),
    records: failureRecords,
    ...(failureMetrics ? { metrics: failureMetrics } : {}),
    error: blocker ?? message,
    ...(failurePrefixReuse ? { prefixReuse: failurePrefixReuse } : {}),
  });
  publishDisplayUpdate(
    sessionId,
    options.onUpdate,
    buildDisplayRecord({
      sessionId,
      blockId: block.block_id,
      sourceAnchorEntryId: readAnchor(sessionId, block.block_id),
      attempt,
      status: blocker ? "blocked" : "failed",
      error: blocker ?? message,
      ...(failureMetrics ? { metrics: failureMetrics } : {}),
      ...(options.ctx.sessionManager.getSessionId()
        ? { generationSessionId: options.ctx.sessionManager.getSessionId() as string }
        : {}),
      ...(blockInvalidated(sessionId, block.block_id) ? { invalidated: true } : {}),
    })
  );
  return blocker ?? message;
}

/** Record redo intent on a committed block without reopening it. */
function persistRedoIntent(
  sessionId: string,
  blockId: string,
  claim: ExtractionClaim | undefined
): void {
  try {
    persistLiveRedoIntent(sessionId, blockId, { ...(claim ? { claim } : {}) });
  } catch {
    // The block stays recoverable; a retry then appends normally.
  }
}

/** Requeue a paused running block without failing it; recovery resumes it. */
function pauseRunningBlock(options: ProcessLiveQueueOptions, blockId: string): void {
  try {
    pauseLiveBlock(options.sessionId, blockId, {
      ...(options.claim ? { claim: options.claim } : {}),
    });
  } catch {
    // The block remains recoverable through normal recovery.
  }
}

/**
 * Recheck every pre-attempt blocker for a blocked block without opening a new
 * attempt. Blocked is not terminal: once retention, the method selection,
 * project config, startup readiness, the bank inputs, the saved source, or the
 * frozen model is usable again, the block resumes automatically in order.
 */
async function blockedBlockRecoverable(
  options: ProcessLiveQueueOptions,
  block: LiveQueueBlock
): Promise<boolean> {
  const { sessionId, sessionPath, config, client } = options;
  try {
    const descriptor = readLiveDescriptor(sessionId, block.block_id);
    readLiveSourceChunk(sessionId, block.block_id);
    const sessionBankId = sessionLiveBankId(sessionId);
    const parsed = assertLiveSourceReady({
      sessionPath,
      sessionId,
      frozenBankId: descriptor.bank_id,
      ...(sessionBankId !== null ? { sessionBankId } : {}),
      config,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    assertLiveBoundaryValid(parsed.entries);
    if (!verifyLiveBlockSource(sessionId, block.block_id).ok) return false;
    resolveModel(options.ctx, descriptor);
    const inputs = await client.getBankExtractionInputs(options.signal);
    if (!inputs.success || !inputs.inputs) return false;
    if (inputs.inputs.retainMission.trim().length === 0) return false;
    if (!normalizeEntityLabels(inputs.inputs.entityLabels).ok) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Process the live FIFO queue for one session serially. The first failed block
 * pauses later blocks until an explicit retry. A blocked block pauses the queue
 * while its blocker persists and resumes automatically once it clears.
 * All work is durable; a pass that cannot start because another process owns
 * the claim fails closed without discarding queued blocks.
 */
export async function processLiveQueue(
  options: ProcessLiveQueueOptions
): Promise<ProcessLiveQueueResult> {
  const { sessionId } = options;
  let processed = 0;
  let failed = 0;
  let lastError: string | undefined;
  let retryAvailable = options.retryFailed === true;

  // The pause stops automatic work, not an explicit /hindsight extract-redo or
  // extract-step: that one block runs out of queue order and returns before the
  // loop below, so the other queued runs still wait for the resume.
  if (options.config.extractionPause && !options.explicitBlockId) {
    return { processed: 0, failed: 0, paused: true, lastError: "extraction is paused" };
  }

  // An explicit single-block run happens out of queue order before the normal
  // pass: a committed block (or one that still owes a reroll) is rerolled and
  // its result replaces that block in place; an unextracted run is extracted
  // once. Redo intent is tagged on the block first so an interrupted or failed
  // reroll is retried as a reroll instead of being silently kept as a new
  // extracted block.
  if (options.explicitBlockId) {
    const queue = loadLiveQueue(sessionId);
    const target = queue.blocks.find((candidate) => candidate.block_id === options.explicitBlockId);
    // The submission carries the operation mode resolved at the command
    // boundary; a request without a confirmed state (an internal or default
    // target) resolves it here, once, from durable state. Everything below
    // reads this value and never re-derives it.
    const resolved =
      target === undefined
        ? undefined
        : resolveLiveOperationMode(target, liveAcceptedBlockIds(sessionId));
    const operation = options.expectedExplicitBlock?.mode ?? resolved;
    if (!target || resolved === undefined || operation === undefined) {
      const message = "Extract could not start: the named block is not runnable";
      try {
        options.ctx.ui.notify(message, "warning");
      } catch {
        // UI disposal must not affect queue processing.
      }
      return { processed, failed, paused: true, lastError: message };
    }
    // The user confirmed one operation on one attempt (extract vs
    // reroll/replace). A background attempt can change the block after that
    // confirmation, so refuse instead of silently applying another mode or
    // replacing a result the user never saw.
    if (
      options.expectedExplicitBlock !== undefined &&
      (options.expectedExplicitBlock.mode !== resolved ||
        target.attempt !== options.expectedExplicitBlock.attempt)
    ) {
      const message =
        "Extract could not start: the block's state changed while you were confirming; " +
        "nothing was replaced. Re-run the command to review its current state.";
      try {
        options.ctx.ui.notify(message, "warning");
      } catch {
        // UI disposal must not affect queue processing.
      }
      return { processed, failed, paused: true, lastError: message };
    }
    const runnable =
      target.status !== "running" &&
      target.redo_pending !== "recovery" &&
      (operation === "reroll" || target.status !== "complete");
    if (!runnable) {
      const message = "Extract could not start: the named block is not runnable";
      try {
        options.ctx.ui.notify(message, "warning");
      } catch {
        // UI disposal must not affect queue processing.
      }
      return { processed, failed, paused: true, lastError: message };
    }
    // An unextracted run extracts in source order only: later runs need its
    // memories for dedupe and causal targets.
    if (operation !== "reroll" && headBlock(queue)?.block_id !== target.block_id) {
      const message = "Extract could not start: earlier run(s) are still unextracted";
      try {
        options.ctx.ui.notify(message, "warning");
      } catch {
        // UI disposal must not affect queue processing.
      }
      return { processed, failed, paused: true, lastError: message };
    }
    // A blocked target is rechecked below; enroll first so an unset selection
    // (the state that blocked it as method-changed) is recorded before that
    // recheck reads it.
    options.enrollBeforeAttempt?.();
    if (target.status === "blocked" && !(await blockedBlockRecoverable(options, target))) {
      return {
        processed,
        failed,
        paused: true,
        ...(target.error ? { lastError: target.error } : {}),
      };
    }
    try {
      await runBlock(options, target, queue.extraction_id, operation);
      processed += 1;
    } catch (error) {
      if (operation === "reroll") {
        // Persist the intent before the terminal transition so a crash between
        // the two still retries as a reroll rather than appending a block.
        persistRedoIntent(sessionId, target.block_id, options.claim);
      }
      if (options.signal?.aborted) {
        return { processed, failed, paused: true, lastError: "interrupted; will resume" };
      }
      if (isPauseError(error)) {
        pauseRunningBlock(options, target.block_id);
        return { processed, failed, paused: true, lastError: "extraction paused" };
      }
      const failure = recordBlockFailure(options, target, error, operation);
      if (operation === "reroll") {
        // A guard/source blocker can fire before the reroll opens an attempt, so
        // the committed block is still `complete`. Leaving that state would strand
        // the redo intent: `complete` blocks are never picked up again. Return the
        // block to the schedulable queue with its redo intent intact; its committed
        // block and memories are untouched, and the queue resumes the reroll as
        // soon as the blocker clears.
        const stranded = loadLiveQueue(sessionId).blocks.find(
          (candidate) => candidate.block_id === target.block_id
        );
        if (stranded?.status === "complete" && stranded.redo_pending === "redo") {
          try {
            requeuePendingRedo(sessionId, target.block_id, {
              ...(options.claim ? { claim: options.claim } : {}),
            });
          } catch {
            // The block stays committed; the intent is retried by the next redo.
          }
        }
      }
      return { processed, failed: failed + 1, paused: true, lastError: failure };
    }
    // Exactly one block per explicit request; the rest waits for the resume.
    return { processed, failed, paused: false };
  }

  while (true) {
    const queue = loadLiveQueue(sessionId);
    const head = headBlock(queue);
    if (!head) break;
    if (head.status === "failed") {
      if (!retryAvailable) {
        return {
          processed,
          failed,
          paused: true,
          ...(head.error ? { lastError: head.error } : {}),
        };
      }
      retryAvailable = false;
    }
    // Enroll before the blocked recheck reads the source selection: an
    // already-blocked head whose reason is method-changed because the
    // selection was unset must enroll here or it can never become recoverable.
    options.enrollBeforeAttempt?.();
    if (head.status === "blocked") {
      // Blocked is not terminal. Recheck its guards; only a still-present
      // blocker pauses the queue.
      if (!(await blockedBlockRecoverable(options, head))) {
        return {
          processed,
          failed,
          paused: true,
          ...(head.error ? { lastError: head.error } : {}),
        };
      }
    }
    // Resolve this block's operation once, before its attempt opens; every
    // guard and the commit below read this value.
    const operation = resolveLiveOperationMode(head, liveAcceptedBlockIds(sessionId));
    try {
      const outcome = await runBlock(options, head, queue.extraction_id, operation);
      if (outcome.committed) {
        processed += 1;
        // A successful retry re-arms the gate so later failed blocks also retry.
        retryAvailable = options.retryFailed === true;
      } else {
        failed += 1;
        lastError = outcome.error;
        return { processed, failed, paused: true, ...(lastError ? { lastError } : {}) };
      }
    } catch (error) {
      // A graceful pause (session switch/reload/shutdown) must not permanently
      // fail the block: leave it running so the next recovery reconciles it back
      // to reserved and resumes it in order.
      if (options.signal?.aborted) {
        return { processed, failed, paused: true, lastError: "interrupted; will resume" };
      }
      if (isPauseError(error)) {
        pauseRunningBlock(options, head.block_id);
        return { processed, failed, paused: true, lastError: "extraction paused" };
      }
      const failure = recordBlockFailure(options, head, error, operation);
      return { processed, failed: failed + 1, paused: true, lastError: failure };
    }
  }
  return { processed, failed, paused: false };
}

function readAnchor(sessionId: string, blockId: string): string {
  try {
    return readLiveDescriptor(sessionId, blockId).current_anchor_entry_id;
  } catch {
    return blockId;
  }
}

/**
 * Chronologically sortable block id from the local creation time plus a stable
 * suffix derived from the settled end entry. Retries reuse the same folder.
 */
export function liveBlockIdFor(
  sessionId: string,
  endEntryId: string,
  now: Date = new Date()
): string {
  const digest = createHash("sha256")
    .update(`${sessionId}\u0000${endEntryId}`, "utf8")
    .digest("hex")
    .slice(0, 8);
  return `${localTimestamp(now)}-${digest}`;
}
