/**
 * Live extraction — read-only `/hindsight extract-status` report formatting.
 *
 * `formatLiveExtractionStatus` is pure: it only reads the usage summary it is
 * handed. It never reads archives or config files, calls a model, performs a
 * health check, waits on the writer, or mutates its input. The runtime
 * assembles the details and owns all I/O.
 *
 * The report is concise plain text. Terminal controls are stripped from every
 * field so session ids and model-produced errors cannot operate the terminal.
 * Token totals are provider-reported only; missing provider accounting is
 * `unknown`, never inferred as zero. Cost is an SDK estimate, not a bill.
 */

import { displayLine, displayText } from "./terminal-text";
import {
  formatCacheTotals,
  type LiveExtractionUsageSummary,
  type LiveExtractionUsageTotals,
} from "./usage";

/** Everything `/hindsight extract-status` reports; assembled by the parent. */
export interface LiveExtractionStatusDetails {
  /** Physical session id owning the current session file. */
  sessionId: string;
  /** Branch-latest and all-recorded-attempt totals. */
  usage: LiveExtractionUsageSummary;
  /** Soft-invalidated memory blocks excluded from future imports. */
  invalidatedCount?: number;
}

function fmt(value: number): string {
  return Math.round(value).toLocaleString("en-US");
}

function plural(count: number, noun: string): string {
  return count === 1 ? noun : `${noun}s`;
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const seconds = Math.round(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function formatUsageCost(totals: LiveExtractionUsageTotals): string {
  // No request reported a cost: unknown, never an inferred zero.
  if (totals.costUnknown >= totals.requests) return "cost unknown";
  const partial = totals.costUnknown > 0 ? " (partial; some unknown)" : "";
  return `$${totals.cost.toFixed(4)}${partial}`;
}

function usageTotalsLines(
  label: string,
  totals: LiveExtractionUsageTotals,
  includeAttempts: boolean
): string[] {
  const counts = [
    `${totals.blocks} ${plural(totals.blocks, "block")}`,
    ...(includeAttempts ? [`${totals.attempts} ${plural(totals.attempts, "attempt")}`] : []),
    `${totals.pending} pending`,
    `${totals.failures} ${plural(totals.failures, "failure")}`,
    `${totals.requests} ${plural(totals.requests, "request")}`,
  ].join(" · ");
  const reported =
    totals.requests === 0
      ? "no provider calls recorded"
      : totals.reported === 0
        ? `0 reported · ${totals.unknown} unknown (no provider usage recorded)`
        : `${totals.reported} reported · ${totals.unknown} unknown`;
  const lines = [`  ${label}: ${counts} · ${reported}`];
  if (totals.requests > 0) {
    if (totals.reported === 0) {
      // Missing provider accounting is unknown, never an inferred zero.
      lines.push("    tokens: unknown · cost unknown");
    } else {
      const parts = [
        `total input ${fmt(totals.input + totals.cacheRead + totals.cacheWrite)}`,
        `cached input ${fmt(totals.cacheRead)}`,
        `output ${fmt(totals.output)}`,
      ];
      if (totals.cacheWrite > 0) parts.push(`cache writes ${fmt(totals.cacheWrite)}`);
      parts.push(formatUsageCost(totals));
      lines.push(`    tokens: ${parts.join(" · ")}`);
    }
    if (totals.durationMs > 0) lines.push(`    duration: ${formatDuration(totals.durationMs)}`);
    lines.push(`    cache: ${formatCacheTotals(totals)}`);
  }
  lines.push(
    `    generated memory text: ~${fmt(totals.estimatedMemoryTokens)} tokens (text size, not billed usage)`
  );
  return lines;
}

/**
 * Render the read-only live-extraction status report; sanitized, deterministic,
 * and non-mutating. Performs no network or health work.
 */
export function formatLiveExtractionStatus(details: LiveExtractionStatusDetails): string {
  const lines: string[] = [
    "Hindsight live extraction",
    `Session: ${displayLine(details.sessionId)}`,
    `Invalidated: ${details.invalidatedCount ?? 0}`,
    ...usageTotalsLines("Branch (latest per block)", details.usage.branch, true),
    ...usageTotalsLines("Session (all recorded attempts)", details.usage.session, true),
  ];
  return displayText(lines.join("\n"));
}
