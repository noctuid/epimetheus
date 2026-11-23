/**
 * Live extraction display contract, record model, and record-set semantics.
 *
 * This module is the one home for the display-record rules: the model and its
 * normalization, plus the merge/dedupe/precedence decisions that pick which
 * record wins for a block or attempt. It contains no runtime behavior beyond
 * pure helpers so every consumer can depend on it without pulling in Pi's
 * terminal UI or the local-disk display store.
 *
 * Persistence rules:
 * - Records are stored as model-invisible `custom` session entries
 *   ({@link LIVE_EXTRACTION_ENTRY_TYPE}), never as `custom_message` entries.
 * - The first native entry for an `block_id` is the only visible UI anchor; every
 *   later append for the same `block_id` updates that anchor in place.
 * - `session_id` names the source session whose memories the block produces.
 *   `generation_session_id` names the physical session that ran the attempt, so
 *   a cloned/imported record never counts toward another session's usage.
 */

import type { SessionEntry } from "@earendil-works/pi-coding-agent";

/** Version carried by every persisted live-extraction record. */
export const LIVE_EXTRACTION_STATE_VERSION = 1;
export type LiveExtractionStateVersion = typeof LIVE_EXTRACTION_STATE_VERSION;

/** Model-invisible custom session-entry type owned by live extraction. */
export const LIVE_EXTRACTION_ENTRY_TYPE = "hindsight-extraction";

/** Lifecycle of one queued extraction block attempt. */
export type LiveExtractionStatus = "queued" | "running" | "complete" | "failed" | "blocked";

/** Provider usage normalized to the fields this report sums. */
export interface LiveExtractionUsage {
  /** Uncached prompt input tokens. */
  input: number;
  /** Generated output tokens. */
  output: number;
  /** Tokens read from the prompt cache. */
  cacheRead: number;
  /** Tokens written to the prompt cache. */
  cacheWrite: number;
  /** Provider-reported total tokens; absent when the provider did not report it. */
  totalTokens?: number;
  /** SDK cost estimate in USD; absent when no price/usage was available. */
  cost?: number;
}

/** One provider request made while generating a block. */
export interface LiveExtractionRequestMetrics {
  /** 1-based request sequence within the attempt; dedupes replayed updates. */
  request_seq: number;
  /** Provider usage for this request; `undefined` means unknown, never zero. */
  usage?: LiveExtractionUsage;
  durationMs?: number;
  /** Dispatch -> first streamed content token; absent when events were not seen. */
  ttftMs?: number;
  /** First streamed content token -> response end (the decode window). */
  decodeMs?: number;
  /** Tool calls the extraction model made in this response. */
  toolCalls?: number;
  /** Provider stop reason for this response, when one exists. */
  stopReason?: string;
}

/**
 * Measured prompt-cache activity. Only present when a comparable baseline was
 * observed; a bare `cacheRead > 0` never establishes a full hit.
 */
export interface LiveExtractionCacheComparison {
  reusableTokens: number;
  missedTokens: number;
}

/** Per-attempt accounting and generated-text sizing. */
export interface LiveExtractionMetrics {
  /** Every provider request made for this attempt, in order. */
  requests: readonly LiveExtractionRequestMetrics[];
  /** Measured comparison against a comparable baseline only. */
  cacheComparison?: LiveExtractionCacheComparison;
  /**
   * How the request preserved the foreground wire prefix: an exact captured
   * body replay, a tail system-delta, a consolidated (non-wire-identical)
   * prefix, or a deliberately shortened retry.
   */
  prefixReuse?: "replayed-body" | "tail-delta" | "consolidated" | "shortened";
  /** Estimated tokens of the generated memory text, distinct from billed usage. */
  estimatedMemoryTokens?: number;
  /** Model context window, when known; sizes the peak-context percentage. */
  contextWindow?: number;
}

/** One persisted live-extraction block attempt. */
export interface LiveDisplayRecord {
  version: LiveExtractionStateVersion;
  /** Source session whose memories this block produces. */
  session_id: string;
  /** Stable block identity; every attempt and update shares it. */
  block_id: string;
  /** Settled source-boundary entry id (the assistant message that triggered it). */
  source_anchor_entry_id: string;
  /**
   * Attempt identity. `0` is a reserved block that never started provider work;
   * real started attempts are 1-based and retries increment them.
   */
  attempt: number;
  status: LiveExtractionStatus;
  /**
   * Physical session that generated this attempt. Absent for legacy/in-session
   * records; a cloned/imported record keeps its original generator.
   */
  generation_session_id?: string;
  /** Display text for newly extracted memories. */
  memories: readonly string[];
  /** Display text for updated memories. */
  updated: readonly string[];
  /** Display text for removed memories. */
  removed: readonly string[];
  error?: string;
  metrics?: LiveExtractionMetrics;
  /** Soft-invalidated block: visible, excluded from imports, nothing deleted. */
  invalidated?: boolean;
  invalidated_at?: string;
  /**
   * This attempt ran as a recover-accepted run and adopted nothing. `attempt`
   * and `metrics` account for this run; the body is the accepted attempt's
   * records, rebuilt from committed history when no UI copy was ever
   * published, so a recovery never displays its discarded result.
   */
  adopted_nothing?: true;
  /**
   * The body was rebuilt from the immutable accepted attempt, so it is
   * authoritative even when empty. Present on a recovery record only when the
   * rebuild succeeded; absent means the body is missing and hydration keeps any
   * cached body as the best-effort fallback.
   */
  body_authoritative?: true;
  /** ISO timestamp of the latest update; orders same-attempt updates. */
  updated_at?: string;
}

/** Input for reserving a model-invisible pending anchor. */
export interface ReserveLiveExtractionInput {
  sessionId: string;
  blockId: string;
  sourceAnchorEntryId: string;
  generationSessionId?: string;
  /** Defaults to 0 (never started). Real started attempts are 1-based. */
  attempt?: number;
  status?: LiveExtractionStatus;
  updatedAt?: string;
}

/** Fields a later publish/update may replace; identity fields are preserved. */
export type LiveDisplayRecordPatch = Partial<
  Omit<LiveDisplayRecord, "version" | "session_id" | "block_id" | "source_anchor_entry_id">
>;

/**
 * Build the pending record the parent appends synchronously at `agent_settled`.
 * The reserved block has not started any provider work yet, so its attempt is
 * `0`; the first real started attempt is `1` and retries increment it. The
 * caller appends it with {@link LIVE_EXTRACTION_ENTRY_TYPE}; this function
 * performs no I/O.
 */
export function reserveLiveExtractionRecord(input: ReserveLiveExtractionInput): LiveDisplayRecord {
  const record: LiveDisplayRecord = {
    version: LIVE_EXTRACTION_STATE_VERSION,
    session_id: input.sessionId,
    block_id: input.blockId,
    source_anchor_entry_id: input.sourceAnchorEntryId,
    attempt: input.attempt ?? 0,
    status: input.status ?? "queued",
    memories: [],
    updated: [],
    removed: [],
  };
  if (input.generationSessionId !== undefined) {
    record.generation_session_id = input.generationSessionId;
  }
  if (input.updatedAt !== undefined) record.updated_at = input.updatedAt;
  return record;
}

const STATUSES: ReadonlySet<string> = new Set<LiveExtractionStatus>([
  "queued",
  "running",
  "complete",
  "failed",
  "blocked",
]);

/** Whether a value is one of the known {@link LiveExtractionStatus} values. */
export function isLiveExtractionStatus(value: unknown): value is LiveExtractionStatus {
  return typeof value === "string" && STATUSES.has(value);
}

const PREFIX_REUSE: ReadonlySet<string> = new Set<
  NonNullable<LiveExtractionMetrics["prefixReuse"]>
>(["replayed-body", "tail-delta", "consolidated", "shortened"]);

function isPrefixReuse(value: unknown): value is NonNullable<LiveExtractionMetrics["prefixReuse"]> {
  return typeof value === "string" && PREFIX_REUSE.has(value);
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  if (!value.every((item): item is string => typeof item === "string")) return undefined;
  return [...value];
}

function plainObject(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * Copy the usage buckets consumers sum. Missing token buckets make the request
 * unknown, so a partial object is dropped instead of being read as zero.
 */
function usageOf(value: unknown): LiveExtractionUsage | undefined {
  const usage = plainObject(value);
  if (!usage) return undefined;
  const input = finiteNumber(usage.input);
  const output = finiteNumber(usage.output);
  const cacheRead = finiteNumber(usage.cacheRead);
  const cacheWrite = finiteNumber(usage.cacheWrite);
  if (
    input === undefined ||
    output === undefined ||
    cacheRead === undefined ||
    cacheWrite === undefined
  ) {
    return undefined;
  }
  const normalized: LiveExtractionUsage = { input, output, cacheRead, cacheWrite };
  const totalTokens = finiteNumber(usage.totalTokens);
  if (totalTokens !== undefined) normalized.totalTokens = totalTokens;
  const cost = finiteNumber(usage.cost);
  if (cost !== undefined) normalized.cost = cost;
  return normalized;
}

/**
 * One request row, or `undefined` when it is not a record or its identity
 * (`request_seq`) is not a sequence number. Malformed optional fields are
 * stripped so the rest of the row still accounts.
 */
function requestMetricsOf(value: unknown): LiveExtractionRequestMetrics | undefined {
  const request = plainObject(value);
  if (!request) return undefined;
  const requestSeq = finiteNumber(request.request_seq);
  if (requestSeq === undefined || !Number.isSafeInteger(requestSeq)) return undefined;
  const normalized: LiveExtractionRequestMetrics = { request_seq: requestSeq };
  const durationMs = finiteNumber(request.durationMs);
  if (durationMs !== undefined) normalized.durationMs = durationMs;
  const ttftMs = finiteNumber(request.ttftMs);
  if (ttftMs !== undefined) normalized.ttftMs = ttftMs;
  const decodeMs = finiteNumber(request.decodeMs);
  if (decodeMs !== undefined) normalized.decodeMs = decodeMs;
  const toolCalls = finiteNumber(request.toolCalls);
  if (toolCalls !== undefined) normalized.toolCalls = toolCalls;
  if (typeof request.stopReason === "string") normalized.stopReason = request.stopReason;
  const usage = usageOf(request.usage);
  if (usage) normalized.usage = usage;
  return normalized;
}

/**
 * Optional metrics for hydration. Invalid metric data is stripped, never the
 * whole record: the display body stays visible and the accounting reads as
 * unknown, matching the "never infer zero" rule.
 */
function metricsOf(value: unknown): LiveExtractionMetrics | undefined {
  const metrics = plainObject(value);
  if (!metrics) return undefined;
  const requests: LiveExtractionRequestMetrics[] = [];
  if (Array.isArray(metrics.requests)) {
    for (const request of metrics.requests) {
      const normalized = requestMetricsOf(request);
      if (normalized) requests.push(normalized);
    }
  }
  const normalized: LiveExtractionMetrics = { requests };
  const comparison = plainObject(metrics.cacheComparison);
  if (comparison) {
    const reusableTokens = finiteNumber(comparison.reusableTokens);
    const missedTokens = finiteNumber(comparison.missedTokens);
    if (reusableTokens !== undefined && missedTokens !== undefined) {
      normalized.cacheComparison = { reusableTokens, missedTokens };
    }
  }
  if (isPrefixReuse(metrics.prefixReuse)) normalized.prefixReuse = metrics.prefixReuse;
  const estimatedMemoryTokens = finiteNumber(metrics.estimatedMemoryTokens);
  if (estimatedMemoryTokens !== undefined) {
    normalized.estimatedMemoryTokens = estimatedMemoryTokens;
  }
  const contextWindow = finiteNumber(metrics.contextWindow);
  if (contextWindow !== undefined) normalized.contextWindow = contextWindow;
  return normalized;
}

/** Whether a raw record already recorded at least one provider request. */
function hasStartedRequests(record: Record<string, unknown>): boolean {
  const metrics = record.metrics;
  if (!metrics || typeof metrics !== "object") return false;
  const requests = (metrics as { requests?: unknown }).requests;
  return Array.isArray(requests) && requests.length > 0;
}

/**
 * Grounded attempt for hydration. A valid non-negative integer is kept as-is.
 * An absent/legacy attempt is only grounded to `0` for a never-started queued
 * record (status queued and no provider requests); a real terminal attempt is
 * never remapped.
 */
function groundedAttempt(record: Record<string, unknown>): number | undefined {
  const attempt = record.attempt;
  if (typeof attempt === "number" && Number.isSafeInteger(attempt) && attempt >= 0) {
    return attempt;
  }
  if (record.status === "queued" && !hasStartedRequests(record)) return 0;
  return undefined;
}

/**
 * Minimal runtime guard for hydration from persisted entries or local-disk
 * records. Unknown fields are ignored; display arrays must be string arrays.
 * `attempt` 0 is valid (a reserved block that never started).
 */
export function isLiveDisplayRecord(value: unknown): value is LiveDisplayRecord {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    record.version === LIVE_EXTRACTION_STATE_VERSION &&
    typeof record.session_id === "string" &&
    typeof record.block_id === "string" &&
    typeof record.source_anchor_entry_id === "string" &&
    typeof record.attempt === "number" &&
    Number.isSafeInteger(record.attempt) &&
    record.attempt >= 0 &&
    isLiveExtractionStatus(record.status) &&
    stringArray(record.memories) !== undefined &&
    stringArray(record.updated) !== undefined &&
    stringArray(record.removed) !== undefined
  );
}

/** A recovery disclosure is a bare flag; any other value is stripped. */
function trueFlag(value: unknown): true | undefined {
  return value === true ? true : undefined;
}

/**
 * Normalize a hydrated record so downstream code can treat its display arrays
 * as plain mutable arrays and trust optional `metrics` shape. Returns
 * `undefined` for invalid input. An absent attempt is grounded only when the
 * status shows never-started queued work. Invalid optional metrics (and
 * malformed recovery flags) are stripped rather than rejecting an otherwise
 * valid record.
 */
export function normalizeLiveDisplayRecord(value: unknown): LiveDisplayRecord | undefined {
  if (!value || typeof value !== "object") return undefined;
  let record = value as Record<string, unknown>;
  // Legacy alias: pre-rename native session entries spelled the block id
  // `item_id`. Kept so those anchors stay visible; removable once no session
  // with pre-rename native entries matters anymore.
  if (typeof record.block_id !== "string" && typeof record.item_id === "string") {
    record = { ...record, block_id: record.item_id };
  }
  const attempt = groundedAttempt(record);
  if (attempt === undefined) return undefined;
  const candidate: unknown = attempt === record.attempt ? record : { ...record, attempt };
  if (!isLiveDisplayRecord(candidate)) return undefined;
  const memories = stringArray(candidate.memories);
  const updated = stringArray(candidate.updated);
  const removed = stringArray(candidate.removed);
  if (!memories || !updated || !removed) return undefined;
  const {
    metrics: rawMetrics,
    adopted_nothing: rawAdoptedNothing,
    body_authoritative: rawBodyAuthoritative,
    ...rest
  } = candidate;
  const normalized: LiveDisplayRecord = {
    ...rest,
    memories,
    updated,
    removed,
  };
  const metrics = metricsOf(rawMetrics);
  if (metrics) normalized.metrics = metrics;
  if (trueFlag(rawAdoptedNothing)) normalized.adopted_nothing = true;
  if (trueFlag(rawBodyAuthoritative)) normalized.body_authoritative = true;
  return normalized;
}

/** Whether a status is terminal (no further automatic progress). */
export function isTerminalLiveStatus(status: LiveExtractionStatus): boolean {
  return status === "complete" || status === "failed" || status === "blocked";
}

/**
 * Extract top-level live-extraction records from session entries. Records nested
 * in compaction/checkpoint payloads are never top-level `custom` entries and are
 * therefore ignored.
 */
export function liveExtractionRecordsFromEntries(
  entries: readonly SessionEntry[]
): LiveDisplayRecord[] {
  const records: LiveDisplayRecord[] = [];
  for (const entry of entries) {
    if (entry.type !== "custom" || entry.customType !== LIVE_EXTRACTION_ENTRY_TYPE) continue;
    const normalized = normalizeLiveDisplayRecord(entry.data);
    if (normalized) records.push(normalized);
  }
  return records;
}

function requestCount(record: LiveDisplayRecord): number {
  return record.metrics?.requests.length ?? 0;
}

/**
 * A reserved/queued record that never made a provider request. Its `attempt`
 * may be `0` (current reservation) or a legacy `1`; either way it is not an
 * actual generation attempt and never carries calls, cost, or unknown usage.
 * A real terminal record is never treated as never-started.
 */
export function isNeverStartedLiveRecord(record: LiveDisplayRecord): boolean {
  return record.status === "queued" && requestCount(record) === 0;
}

/** Prefer the later attempt, then terminal over in-flight, then newest update. */
export function preferLiveExtractionRecord(
  candidate: LiveDisplayRecord,
  current: LiveDisplayRecord
): boolean {
  if (candidate.attempt !== current.attempt) return candidate.attempt > current.attempt;
  const candidateTerminal = isTerminalLiveStatus(candidate.status);
  const currentTerminal = isTerminalLiveStatus(current.status);
  if (candidateTerminal !== currentTerminal) return candidateTerminal;
  const candidateUpdated = candidate.updated_at ?? "";
  const currentUpdated = current.updated_at ?? "";
  if (candidateUpdated !== currentUpdated) return candidateUpdated > currentUpdated;
  return requestCount(candidate) > requestCount(current);
}

/** Whether a record's display body shows any memories. */
function hasLiveDisplayBody(record: LiveDisplayRecord): boolean {
  return record.memories.length + record.updated.length + record.removed.length > 0;
}

/**
 * The record to keep for one block when `incoming` follows `existing`.
 *
 * A later attempt wins on status, attempt, and accounting, but a reroll that is
 * still running or has failed carries no memories of its own: it keeps the last
 * committed body so a redo never blanks the displayed document. A recovery
 * (`adopted_nothing`) is the same only while its body is missing: the accepted
 * attempt could not be rebuilt, so the cached copy is the best remaining
 * fallback. A recovery body rebuilt from the immutable accepted attempt is
 * authoritative and wins over the cached copy, which is only a derived view,
 * including when that authoritative body is empty. Callers persist or render
 * the returned record, so the rule holds for live updates and for a reload that
 * only has the saved copy.
 */
export function mergeLiveDisplayRecord(
  incoming: LiveDisplayRecord,
  existing: LiveDisplayRecord | undefined
): LiveDisplayRecord {
  if (existing === undefined) return incoming;
  if (!preferLiveExtractionRecord(incoming, existing)) return existing;
  // A bodyless update keeps the committed body instead of blanking the
  // document: a reroll that is still running or failed, or a recovery whose
  // accepted body could not be rebuilt. An authoritative recovery body is not
  // bodyless, even when empty, and wins outright.
  const keepsExistingBody =
    !hasLiveDisplayBody(incoming) &&
    (incoming.adopted_nothing === true
      ? incoming.body_authoritative !== true
      : incoming.status !== "complete");
  if (hasLiveDisplayBody(existing) && keepsExistingBody) {
    return {
      ...incoming,
      memories: existing.memories,
      updated: existing.updated,
      removed: existing.removed,
    };
  }
  return incoming;
}

/** Keep one latest attempt per block. */
export function latestLiveExtractionRecords(
  records: readonly LiveDisplayRecord[]
): LiveDisplayRecord[] {
  const byBlock = new Map<string, LiveDisplayRecord>();
  for (const record of records) {
    const existing = byBlock.get(record.block_id);
    if (!existing || preferLiveExtractionRecord(record, existing))
      byBlock.set(record.block_id, record);
  }
  return [...byBlock.values()];
}

/** Keep one latest update per (block, attempt), deduping replayed updates. */
export function dedupeLiveExtractionAttempts(
  records: readonly LiveDisplayRecord[]
): LiveDisplayRecord[] {
  const byAttempt = new Map<string, LiveDisplayRecord>();
  for (const record of records) {
    const key = `${record.block_id}\u0000${record.attempt}`;
    const existing = byAttempt.get(key);
    if (!existing || preferLiveExtractionRecord(record, existing)) byAttempt.set(key, record);
  }
  return [...byAttempt.values()];
}
