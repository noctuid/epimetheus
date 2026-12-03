/**
 * Source-map rendering for the extraction prompt.
 *
 * One line is `content_index`, kind, local ISO-8601 timestamp with offset, and
 * a bounded JSON-quoted excerpt. The same lines anchor the temporal bounds the
 * extractor supplies.
 */

import { formatLocalIso } from "../extraction-usage";
import type { LiveSourceEntry } from "./source";
import type { LiveSourceChunk } from "./types";

export const SOURCE_MAP_HEADER = "Source map for the current run:";
/** Width of the kind column, one space past the longest kind. */
const SOURCE_MAP_KIND_WIDTH = 12;
/** Width of the ISO-with-offset timestamp column. */
const SOURCE_MAP_TIMESTAMP_WIDTH = 25;
/** Maximum characters kept from one entry excerpt before the ellipsis. */
const SOURCE_MAP_EXCERPT_LIMIT = 240;
/** Maximum argument characters kept from one tool call before the ellipsis. */
const SOURCE_MAP_TOOL_ARG_LIMIT = 160;

/**
 * Bound a tool call to its name plus a bounded argument summary, keeping the
 * closing parenthesis so the excerpt still reads as a call.
 */
function toolCallExcerpt(text: string): string {
  const open = text.indexOf("(");
  if (open <= 0 || !text.endsWith(")")) return text;
  const args = text.slice(open + 1, -1);
  if (args.length <= SOURCE_MAP_TOOL_ARG_LIMIT) return text;
  return `${text.slice(0, open + 1)}${args.slice(0, SOURCE_MAP_TOOL_ARG_LIMIT)}...)`;
}

/**
 * One entry's local wall-clock ISO timestamp with the UTC offset — the shape
 * temporal bounds are submitted in. `undefined` when the entry has none.
 */
export function sourceMapTimestamp(chunk: LiveSourceChunk, index: number): string | undefined {
  const record = chunk.content[index] as Partial<LiveSourceEntry> | undefined;
  return typeof record?.timestamp === "string" && record.timestamp.length > 0
    ? formatLocalIso(record.timestamp)
    : undefined;
}

/** Render one source entry as a fixed-column map line. */
export function formatSourceMapLine(chunk: LiveSourceChunk, index: number): string {
  const entry = chunk.content[index];
  const record = entry as Partial<LiveSourceEntry> | undefined;
  const kind = typeof record?.kind === "string" ? record.kind : "unknown";
  const timestamp = sourceMapTimestamp(chunk, index) ?? "unknown";
  const text = typeof record?.text === "string" ? record.text : "";
  const excerpt = kind === "tool-call" ? toolCallExcerpt(text) : text;
  const bounded =
    excerpt.length > SOURCE_MAP_EXCERPT_LIMIT
      ? `${excerpt.slice(0, SOURCE_MAP_EXCERPT_LIMIT)}...`
      : excerpt;
  return (
    `[${index}]  ${kind.padEnd(SOURCE_MAP_KIND_WIDTH)}` +
    `${timestamp.padEnd(SOURCE_MAP_TIMESTAMP_WIDTH)}  ${JSON.stringify(bounded)}`
  );
}

/** Render the run's complete source map. */
export function buildSourceMapping(chunk: LiveSourceChunk): string {
  if (chunk.content.length === 0) return "(no eligible source content)";
  const lines = [SOURCE_MAP_HEADER];
  chunk.content.forEach((_entry, index) => {
    lines.push(formatSourceMapLine(chunk, index));
  });
  return lines.join("\n");
}
