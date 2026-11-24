/**
 * Pure live-extraction run statistics: token/context/cost accounting and the
 * speed line. Shared by the UI block and the `attempt.md` transcript, so a
 * transcript never depends on a TUI renderer.
 *
 * Every figure is provider-reported; missing accounting is unknown, never 0.
 */

import type { LiveDisplayRecord } from "./display-types";

function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

/** Total request duration for an attempt, or `undefined` when none recorded. */
function totalDuration(record: Pick<LiveDisplayRecord, "metrics">): number | undefined {
  let total = 0;
  let recorded = false;
  for (const request of record.metrics?.requests ?? []) {
    const duration = request.durationMs;
    if (typeof duration === "number" && Number.isFinite(duration)) {
      total += Math.max(0, duration);
      recorded = true;
    }
  }
  return recorded ? total : undefined;
}

/** Requests with no provider usage: unknown, never a zero-usage request. */
function unknownRequestCount(record: Pick<LiveDisplayRecord, "metrics">): number {
  let unknown = 0;
  for (const request of record.metrics?.requests ?? []) {
    if (!request.usage) unknown += 1;
  }
  return unknown;
}

/**
 * SDK-estimated cost across reported requests (unknown when no request had
 * usage). Usage without a price stays unpriced: a missing cost is unknown, so
 * it neither contributes 0 nor lets the subtotal pass as the whole run.
 */
function reportedCost(
  record: Pick<LiveDisplayRecord, "metrics">
): { total: number; priced: number; unpriced: number } | undefined {
  let total = 0;
  let priced = 0;
  let unpriced = 0;
  for (const request of record.metrics?.requests ?? []) {
    const usage = request.usage;
    if (!usage) continue;
    const cost = usage.cost;
    if (typeof cost === "number" && Number.isFinite(cost)) {
      total += cost;
      priced += 1;
    } else {
      unpriced += 1;
    }
  }
  return priced + unpriced > 0 ? { total, priced, unpriced } : undefined;
}

/**
 * Summed provider token accounting across the run's requests. `input` is the
 * cache-inclusive total (uncached + cache reads + cache writes), so it can
 * never contradict the cache line: the cached figure is always part of it.
 */
function reportedTokenTotals(
  record: Pick<LiveDisplayRecord, "metrics">
): { input: number; cached: number; output: number } | undefined {
  let input = 0;
  let cached = 0;
  let output = 0;
  let recorded = false;
  for (const request of record.metrics?.requests ?? []) {
    const usage = request.usage;
    if (!usage) continue;
    recorded = true;
    input += Number.isFinite(usage.input) ? usage.input : 0;
    input += Number.isFinite(usage.cacheWrite) ? usage.cacheWrite : 0;
    cached += Number.isFinite(usage.cacheRead) ? usage.cacheRead : 0;
    input += Number.isFinite(usage.cacheRead) ? usage.cacheRead : 0;
    output += Number.isFinite(usage.output) ? usage.output : 0;
  }
  return recorded ? { input, cached, output } : undefined;
}

/** Largest cache-inclusive prompt across the run's requests, or undefined. */
function peakPromptTokens(record: Pick<LiveDisplayRecord, "metrics">): number | undefined {
  let peak = 0;
  let recorded = false;
  for (const request of record.metrics?.requests ?? []) {
    const usage = request.usage;
    if (!usage) continue;
    recorded = true;
    const prompt =
      (Number.isFinite(usage.input) ? usage.input : 0) +
      (Number.isFinite(usage.cacheRead) ? usage.cacheRead : 0) +
      (Number.isFinite(usage.cacheWrite) ? usage.cacheWrite : 0);
    if (prompt > peak) peak = prompt;
  }
  return recorded ? peak : undefined;
}

/**
 * Mean decode rate in tokens/s: Σ output over Σ decode windows (first content
 * token -> response end), pi-perf style. Falls back to Σ output over Σ request
 * time when no window was recorded (older records, sources without an event
 * surface).
 */
function decodeRate(record: Pick<LiveDisplayRecord, "metrics">): number | undefined {
  let out = 0;
  let decode = 0;
  let fallbackOut = 0;
  let fallbackMs = 0;
  for (const request of record.metrics?.requests ?? []) {
    const output = request.usage?.output ?? 0;
    if (output <= 0) continue;
    if ((request.decodeMs ?? 0) > 0) {
      out += output;
      decode += request.decodeMs as number;
    } else if (typeof request.durationMs === "number" && request.durationMs > 0) {
      fallbackOut += output;
      fallbackMs += request.durationMs;
    }
  }
  if (decode > 0 && out > 0) return (out / decode) * 1000;
  if (fallbackMs > 0 && fallbackOut > 0) return (fallbackOut / fallbackMs) * 1000;
  return undefined;
}

/**
 * Diagnostic lines (pure; testable): the source size and timing (messages/tool
 * calls, total time, mean ttft, decode rate) on their own line first, then the
 * token/context/cost accounting. All token counts are provider-reported sums
 * across the run's requests; the cost is the SDK's estimate and says so. Sums
 * are labeled partial when any request reported no usage; a subtotal over only
 * the priced requests is labeled partial too, and an entirely unpriced run
 * reports its cost as unknown.
 */
export function formatLiveExtractionStats(
  record: Pick<LiveDisplayRecord, "metrics" | "status">
): string[] {
  const fmt = (value: number): string => value.toLocaleString("en-US");
  const accounting: string[] = [];
  const totals = reportedTokenTotals(record);
  if (totals) {
    const cachedNote = totals.cached > 0 ? ` (${fmt(totals.cached)} cached)` : "";
    accounting.push(`in ${fmt(totals.input)}${cachedNote}`);
    accounting.push(`out ${fmt(totals.output)}`);
  }
  // How full the model's context got at the run's largest request.
  const peak = peakPromptTokens(record);
  if (peak !== undefined) {
    const window = record.metrics?.contextWindow;
    accounting.push(
      typeof window === "number" && window > 0
        ? `max context ${fmt(peak)}/${fmt(window)} (${Math.round((peak / window) * 100)}%)`
        : `max context ${fmt(peak)}`
    );
  }
  const cost = reportedCost(record);
  if (cost && cost.priced > 0) {
    // A partly priced subtotal must say so, or it reads as the run's full cost.
    const unpricedNote =
      cost.unpriced > 0
        ? ` (partial; ${cost.unpriced} of ${cost.priced + cost.unpriced} requests unpriced)`
        : "";
    accounting.push(`est. $${cost.total.toFixed(4)}${unpricedNote}`);
  } else if (cost || record.status === "failed" || record.status === "blocked") {
    accounting.push("cost unknown");
  }
  // Partial sums must say so, or the reported requests read as the whole run.
  const unknown = unknownRequestCount(record);
  const total = record.metrics?.requests?.length ?? 0;
  const partial =
    totals !== undefined && unknown > 0
      ? ` (partial; ${unknown} of ${total} requests unknown)`
      : "";

  // The extraction loop's own activity: provider requests (rounds) and the
  // memory operations the model requested as batch ops.
  const speed: string[] = [];
  const requests = record.metrics?.requests ?? [];
  if (requests.length > 0) {
    const toolCalls = requests.reduce((sum, request) => sum + (request.toolCalls ?? 0), 0);
    speed.push(
      `${requests.length} request${requests.length === 1 ? "" : "s"} · ` +
        `${toolCalls} memory op${toolCalls === 1 ? "" : "s"}`
    );
  }
  const duration = totalDuration(record);
  if (duration !== undefined) speed.push(formatDuration(duration));
  // Mean time to first streamed content token across timed requests.
  let ttftSum = 0;
  let ttftN = 0;
  for (const request of record.metrics?.requests ?? []) {
    if ((request.ttftMs ?? 0) > 0) {
      ttftSum += request.ttftMs as number;
      ttftN += 1;
    }
  }
  if (ttftN > 0) speed.push(`ttft ${formatDuration(ttftSum / ttftN)}`);
  const rate = decodeRate(record);
  if (rate !== undefined) speed.push(`${rate.toFixed(1)} tps`);

  return [
    ...(speed.length > 0 ? [speed.join(" · ")] : []),
    ...(accounting.length > 0 ? [accounting.join(" · ") + partial] : []),
  ];
}
