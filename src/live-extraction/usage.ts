/**
 * Live extraction usage aggregation and honest cache diagnostics.
 *
 * Everything here is pure and read-only: it never reads archives or config
 * files, calls a model, waits on the writer, or mutates its inputs. The runtime
 * gathers branch records and session entries; this module only classifies and
 * sums recorded provider requests.
 *
 * Accounting rules:
 * - Every recorded request is counted exactly once per scope (deduped by
 *   `request_seq`). A request with no usage object is `unknown`, never inferred
 *   as zero from text estimates. A usage object reporting zero tokens or cost is
 *   a known result and counts as `reported`.
 * - Terminal attempt updates are deduped, and retries are distinct attempts.
 * - `session` counts every top-level live-extraction entry recorded in the
 *   current session file whose generation session is the current session.
 *   Records copied/imported from another generation session, and records nested
 *   inside state or checkpoint payloads, are deliberately ignored.
 * - `branch` uses the active branch's latest attempt per block. `loadRecords`
 *   hydrate terminal updates persisted only on local disk for blocks already on
 *   the branch.
 */

import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  type ExtractionUsageModel,
  type ExtractionUsageRequest,
  normalizeExtractionUsage,
} from "../extraction-usage";
import type { LiveRequestRecord } from "./backend";
import {
  dedupeLiveExtractionAttempts,
  isNeverStartedLiveRecord,
  isTerminalLiveStatus,
  type LiveDisplayRecord,
  type LiveExtractionCacheComparison,
  type LiveExtractionMetrics,
  type LiveExtractionRequestMetrics,
  type LiveExtractionStatus,
  latestLiveExtractionRecords,
  liveExtractionRecordsFromEntries,
  normalizeLiveDisplayRecord,
} from "./display-types";

/** Recorded request and token totals for one generation scope. */
export interface LiveExtractionUsageTotals {
  /** Distinct blocks counted in this scope. */
  blocks: number;
  /** Terminal attempts (complete/failed/blocked) after deduplication. */
  attempts: number;
  /** Attempts still queued or running. */
  pending: number;
  /** Failed or blocked attempts. */
  failures: number;
  /** Deduplicated provider requests across the counted attempts. */
  requests: number;
  /** Requests carrying provider usage. */
  reported: number;
  /** Requests with no provider usage; never inferred as zero. */
  unknown: number;
  /** Requests with no known cost estimate; never inferred as zero. */
  costUnknown: number;
  /** Uncached prompt input tokens. */
  input: number;
  /** Generated output tokens. */
  output: number;
  /** Tokens read from the prompt cache. */
  cacheRead: number;
  /** Tokens written to the prompt cache. */
  cacheWrite: number;
  /** SDK cost estimate in USD; not necessarily the provider's billed amount. */
  cost: number;
  /** Summed request durations in milliseconds. */
  durationMs: number;
  /** Estimated tokens of generated memory text; distinct from billed usage. */
  estimatedMemoryTokens: number;
  /** Number of attempts carrying a measurable cache comparison. */
  cacheComparisons: number;
  /** Summed reusable baseline tokens across measured comparisons. */
  cacheReusableTokens: number;
  /** Summed missed reusable tokens across measured comparisons. */
  cacheMissedTokens: number;
}

/** One block's latest attempt and its per-request rows for the status report. */
export interface LiveExtractionBlockUsage {
  blockId: string;
  attempt: number;
  status: LiveExtractionStatus;
  requests: readonly LiveExtractionRequestMetrics[];
}

/** Branch-latest and all-recorded-attempt usage totals. */
export interface LiveExtractionUsageSummary {
  branch: LiveExtractionUsageTotals;
  session: LiveExtractionUsageTotals;
  /** Latest attempt per block, with per-request token rows. */
  blocks: readonly LiveExtractionBlockUsage[];
}

/** Inputs for {@link summarizeLiveExtractionUsage}. */
export interface SummarizeLiveExtractionUsageOptions {
  /** Active-branch records, all attempts; deduped to the latest per block. */
  branchRecords: readonly LiveDisplayRecord[];
  /** Every top-level session entry; nested checkpoint records are ignored. */
  sessionEntries: readonly SessionEntry[];
  /** Physical session id owning the current session file. */
  sessionId: string;
  /** Terminal records persisted only on local disk, for branch blocks. */
  loadRecords?: readonly LiveDisplayRecord[];
}

/** A measured cache comparison with both sides present. */
function comparisonOf(
  metrics: LiveExtractionMetrics | undefined
): LiveExtractionCacheComparison | undefined {
  const comparison = metrics?.cacheComparison;
  if (!comparison) return undefined;
  const reusable = finiteNumber(comparison.reusableTokens);
  const missed = finiteNumber(comparison.missedTokens);
  // A zero-token baseline is not a measurable comparison.
  if (reusable === undefined || missed === undefined || reusable <= 0) return undefined;
  return { reusableTokens: reusable, missedTokens: missed };
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * Mirror cache-canary's display rounding: never print a nonzero miss as `0%`.
 */
export function missPercent(missed: number, reusable: number): string {
  if (missed === reusable) return "100%";
  const percent = (missed / reusable) * 100;
  if (percent < 0.1) return "<0.1%";
  if (percent >= 99.95) return "<100%";
  return `${Math.round(percent * 10) / 10}%`;
}

/**
 * Honest reuse diagnostics for one measured comparison. Without a measured
 * comparison the summary never claims a full reuse from a bare `cacheRead`.
 */
export function formatCacheComparison(comparison: LiveExtractionCacheComparison): string {
  const reusable = finiteNumber(comparison.reusableTokens) ?? 0;
  const missed = finiteNumber(comparison.missedTokens) ?? 0;
  const total = reusable.toLocaleString("en-US");
  if (missed === 0) {
    return `cache hit (full): ${total}/${total} reusable tokens read from cache (100% hit)`;
  }
  const kind = missed === reusable ? "full" : "partial";
  const fraction = `${missed.toLocaleString("en-US")}/${total}`;
  return `cache miss (${kind}): ${fraction} reusable tokens re-billed (${missPercent(missed, reusable)} miss)`;
}

/**
 * Cache summary for one attempt's metrics (pure; used by render and status).
 * Without a measured baseline the raw split still shows the miss honestly.
 */
/** Disclosure appended when the request did not keep the wire prefix intact. */
function prefixReuseNote(prefixReuse?: LiveExtractionMetrics["prefixReuse"]): string {
  if (prefixReuse === "consolidated") {
    return " · declarations consolidated into the wire prefix (not wire-identical — cache reuse forfeited)";
  }
  if (prefixReuse === "shortened") {
    return " · shortened prefix (cache miss expected)";
  }
  return "";
}

export function formatCacheSummary(metrics?: LiveExtractionMetrics): string {
  const suffix = prefixReuseNote(metrics?.prefixReuse);
  const comparison = comparisonOf(metrics);
  if (comparison) return formatCacheComparison(comparison) + suffix;
  let read = 0;
  let fresh = 0;
  let recorded = false;
  for (const request of metrics?.requests ?? []) {
    const usage = request.usage;
    if (!usage) continue;
    recorded = true;
    read += finiteNumber(usage.cacheRead) ?? 0;
    fresh += (finiteNumber(usage.input) ?? 0) + (finiteNumber(usage.cacheWrite) ?? 0);
  }
  const prompt = read + fresh;
  if (!recorded || prompt <= 0) return `cache unknown${suffix}`;
  return (
    `cache: ${read.toLocaleString("en-US")} of ${prompt.toLocaleString("en-US")} prompt tokens ` +
    `read from cache (${missPercent(fresh, prompt)} re-processed)` +
    suffix
  );
}

/** Cache summary for aggregated totals (pure; used by `/hindsight extract-status`). */
export function formatCacheTotals(totals: LiveExtractionUsageTotals): string {
  if (totals.cacheComparisons > 0) {
    return formatCacheComparison({
      reusableTokens: totals.cacheReusableTokens,
      missedTokens: totals.cacheMissedTokens,
    });
  }
  if (totals.cacheRead > 0) {
    return `cache read ${totals.cacheRead.toLocaleString("en-US")} tokens; reuse unknown`;
  }
  return "cache unknown";
}

/** Approximate generated-text size, distinct from billed request usage. */
export function estimateTextTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** Estimated memory text size for one record, preferring recorded estimates. */
export function estimateRecordMemoryTokens(record: LiveDisplayRecord): number {
  const recorded = finiteNumber(record.metrics?.estimatedMemoryTokens);
  if (recorded !== undefined) return Math.max(0, recorded);
  let total = 0;
  for (const line of [...record.memories, ...record.updated, ...record.removed]) {
    total += estimateTextTokens(line);
  }
  return total;
}

/** Whether a record's generation session is this physical session. */
function ownedBySession(record: LiveDisplayRecord, sessionId: string): boolean {
  const generator = record.generation_session_id;
  return generator === undefined || generator === sessionId;
}

/** Keep only records that pass the display-contract guard. */
function validRecords(records: readonly LiveDisplayRecord[]): LiveDisplayRecord[] {
  const valid: LiveDisplayRecord[] = [];
  for (const record of records) {
    const normalized = normalizeLiveDisplayRecord(record);
    if (normalized) valid.push(normalized);
  }
  return valid;
}

/** Merge local-disk terminal updates into branch records for known blocks. */
function includeHydration(
  records: readonly LiveDisplayRecord[],
  loadRecords: readonly LiveDisplayRecord[] | undefined
): LiveDisplayRecord[] {
  if (!loadRecords || loadRecords.length === 0) return [...records];
  const blockIds = new Set(records.map((record) => record.block_id));
  const hydrated = loadRecords.filter((record) => blockIds.has(record.block_id));
  return [...records, ...hydrated];
}

function emptyTotals(): LiveExtractionUsageTotals {
  return {
    blocks: 0,
    attempts: 0,
    pending: 0,
    failures: 0,
    requests: 0,
    reported: 0,
    unknown: 0,
    costUnknown: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0,
    durationMs: 0,
    estimatedMemoryTokens: 0,
    cacheComparisons: 0,
    cacheReusableTokens: 0,
    cacheMissedTokens: 0,
  };
}

function addUsage(
  totals: LiveExtractionUsageTotals,
  metrics: LiveExtractionMetrics | undefined
): void {
  const seenSequences = new Set<number>();
  for (const request of metrics?.requests ?? []) {
    if (seenSequences.has(request.request_seq)) continue;
    seenSequences.add(request.request_seq);
    totals.requests += 1;
    const duration = finiteNumber(request.durationMs);
    if (duration !== undefined) totals.durationMs += Math.max(0, duration);
    const usage = request.usage;
    const input = finiteNumber(usage?.input);
    const output = finiteNumber(usage?.output);
    const cacheRead = finiteNumber(usage?.cacheRead);
    const cacheWrite = finiteNumber(usage?.cacheWrite);
    // Any missing token bucket makes the whole request unknown, never zero.
    if (
      input === undefined ||
      output === undefined ||
      cacheRead === undefined ||
      cacheWrite === undefined
    ) {
      totals.unknown += 1;
      totals.costUnknown += 1;
      continue;
    }
    totals.reported += 1;
    totals.input += input;
    totals.output += output;
    totals.cacheRead += cacheRead;
    totals.cacheWrite += cacheWrite;
    const cost = finiteNumber(usage?.cost);
    if (cost === undefined) totals.costUnknown += 1;
    else totals.cost += cost;
  }
  const comparison = comparisonOf(metrics);
  if (comparison) {
    totals.cacheComparisons += 1;
    totals.cacheReusableTokens += comparison.reusableTokens;
    totals.cacheMissedTokens += comparison.missedTokens;
  }
}

function totalsFor(records: readonly LiveDisplayRecord[]): LiveExtractionUsageTotals {
  const totals = emptyTotals();
  const blocks = new Set<string>();
  for (const record of records) {
    blocks.add(record.block_id);
    if (isTerminalLiveStatus(record.status)) {
      totals.attempts += 1;
      if (record.status === "failed" || record.status === "blocked") totals.failures += 1;
    } else {
      totals.pending += 1;
    }
    totals.estimatedMemoryTokens += estimateRecordMemoryTokens(record);
    addUsage(totals, record.metrics);
  }
  totals.blocks = blocks.size;
  return totals;
}

/**
 * Summarize branch-latest and all-recorded-attempt live-extraction usage. Pure
 * and read-only; the caller owns all I/O and hydration.
 */
export function summarizeLiveExtractionUsage(
  options: SummarizeLiveExtractionUsageOptions
): LiveExtractionUsageSummary {
  const branchBase = validRecords(options.branchRecords).filter((record) =>
    ownedBySession(record, options.sessionId)
  );
  const sessionRecords = liveExtractionRecordsFromEntries(options.sessionEntries).filter((record) =>
    ownedBySession(record, options.sessionId)
  );
  const localRecords = validRecords(options.loadRecords ?? []).filter((record) =>
    ownedBySession(record, options.sessionId)
  );
  for (const record of localRecords) sessionRecords.push(record);
  // A never-started reservation is superseded by the real started attempt for
  // the same block; counting both would show a completed block as still pending.
  const startedBlockIds = new Set<string>();
  for (const record of sessionRecords) {
    if (record.attempt >= 1 && !isNeverStartedLiveRecord(record)) {
      startedBlockIds.add(record.block_id);
    }
  }
  const sessionCounted = sessionRecords.filter(
    (record) => !(isNeverStartedLiveRecord(record) && startedBlockIds.has(record.block_id))
  );
  // A terminal update may physically follow the active leaf but still belong to
  // this same physical session. Merge it for blocks already on the branch so the
  // branch scope never shows an in-flight record once its completion is saved.
  const branchBlockIds = new Set(branchBase.map((record) => record.block_id));
  const lateBranch = sessionCounted.filter((record) => branchBlockIds.has(record.block_id));
  const branchAll = includeHydration([...branchBase, ...lateBranch], localRecords);
  const branchLatest = latestLiveExtractionRecords(branchAll);
  return {
    branch: totalsFor(branchLatest),
    session: totalsFor(dedupeLiveExtractionAttempts(sessionCounted)),
    blocks: branchLatest.map((record) => ({
      blockId: record.block_id,
      attempt: record.attempt,
      status: record.status,
      requests: record.metrics?.requests ?? [],
    })),
  };
}

/* ------------------------------------------------------------------ */
/* shared usage report inputs                                          */
/* ------------------------------------------------------------------ */

/** Shared report model identity for the physical request model. */
export function usageModelOf(model: {
  provider: string;
  id: string;
  api?: string;
}): ExtractionUsageModel {
  const result: ExtractionUsageModel = { provider: model.provider, id: model.id };
  if (typeof model.api === "string" && model.api.length > 0) result.api = model.api;
  return result;
}

/**
 * Convert recorded live requests into dedupe-keyed shared usage requests. The
 * request id separates attempts (`attempt/request_seq`) so retries stay distinct
 * while a replayed update for one request is deduped. Missing usage stays
 * undefined and is counted as unknown, never zero.
 */
export function liveUsageRequests(
  attempt: number,
  records: readonly LiveRequestRecord[],
  model: ExtractionUsageModel
): ExtractionUsageRequest[] {
  return records.map((record) => {
    const request: ExtractionUsageRequest = {
      requestId: `${attempt}/${record.request_seq}`,
      attempt,
      model:
        record.response?.responseModel && record.response.responseModel !== model.id
          ? { ...model, responseModel: record.response.responseModel }
          : model,
    };
    const usage = normalizeExtractionUsage(record.usage);
    if (usage) request.usage = usage;
    request.usageReported = record.usageReported;
    // Content-free wire facts: no prompt text, header value, or conversation id.
    if (record.cacheDebug) request.cacheDebug = { ...record.cacheDebug };
    const durationMs = finiteNumber(record.durationMs);
    if (durationMs !== undefined) request.durationMs = Math.max(0, durationMs);
    // The provider SDK stamps the response at request start, so the end is the
    // start plus the measured duration.
    const startedAt = finiteNumber(record.response?.timestamp);
    if (startedAt !== undefined) {
      request.startedAt = new Date(startedAt).toISOString();
      if (durationMs !== undefined) {
        request.endedAt = new Date(startedAt + Math.max(0, durationMs)).toISOString();
      }
    }
    return request;
  });
}
