/**
 * Human-readable transcript of one extraction attempt: `attempt.md`.
 *
 * The file is derived from what the attempt already persisted: the extraction
 * model's thinking verbatim, its tool calls with full arguments, the tool
 * results, and the resulting records. Nothing is truncated — `output.json`
 * holds the same data as JSON. It is a human view, never recovery state.
 */

import { formatLocalTime } from "../extraction-usage";
import type { LiveRequestRecord } from "./backend";
import type { LiveExtractionMetrics } from "./display-types";
import { demotedLines, demoteHeadings, fenced } from "./markdown";
import { formatLiveRef } from "./memory-model";
import { formatLiveExtractionStats } from "./stats-format";
import type { LiveMemory, LiveMemoryRef, LiveToolResult } from "./types";

/**
 * `in-progress` marks a transcript rewritten mid-attempt: a crash leaves it
 * behind, so it must never be mistaken for the attempt's final outcome.
 */
export type LiveAttemptReportStatus = "complete" | "failed" | "blocked" | "in-progress";

const STATUS_LABELS: Record<LiveAttemptReportStatus, string> = {
  complete: "complete",
  failed: "failed",
  blocked: "blocked",
  "in-progress": "in progress",
};

export interface LiveAttemptReportInput {
  /** ISO instant the transcript was written; rendered in local time. */
  generatedAt?: string;
  sessionId: string;
  blockId: string;
  attempt: number;
  status: LiveAttemptReportStatus;
  model?: string;
  sourceStart?: string;
  sourceEnd?: string;
  records: readonly LiveRequestRecord[];
  /**
   * Frozen extraction task; rendered before the model's output with its
   * headings demoted so its own outline cannot take over the transcript's.
   */
  task?: { main: string; reprompt?: string };
  result?: LiveToolResult;
  /** Prior memory set: the `was:` line of updates and the text of removals. */
  priorMemories?: readonly LiveMemory[];
  error?: string;
  /** How the request preserved the wire prefix; rendered for cache forensics. */
  prefixReuse?: "replayed-body" | "tail-delta" | "consolidated" | "shortened";
  /** Per-attempt request metrics; rendered as the UI's stats lines. */
  metrics?: LiveExtractionMetrics;
}

function wasValue(value: string | null | readonly string[] | undefined): string {
  if (value === null || value === undefined) return "";
  return Array.isArray(value) ? value.join(", ") : String(value);
}

/**
 * Old values of the fields an update actually changed, one line each: `was:`
 * for the fact, `was <field>:` for the rest. Unchanged fields are omitted so
 * the lines stay a diff. Unindented; the caller indents.
 */
export function wasLinesOf(before: LiveMemory, after: LiveMemory): string[] {
  const lines: string[] = [];
  const record = (label: string, oldValue: string, newValue: string): void => {
    if (oldValue === newValue) return;
    const shown = oldValue === "" ? "(none)" : oldValue;
    lines.push(label === "" ? `was: ${shown}` : `was ${label}: ${shown}`);
  };
  record("", wasValue(before.what), wasValue(after.what));
  record("hindsight_text", wasValue(before.hindsight_text), wasValue(after.hindsight_text));
  // Temporal fields render in the same block, so a correction that only moves
  // the time still shows the previous wording. Causal relations and source
  // refs are deliberately excluded: they render as refs/citations and their
  // history lives in `changes`.
  for (const name of [
    "context",
    "when",
    "where",
    "significance",
    "start",
    "end",
    "occurred_start",
    "occurred_end",
    "possible_earliest",
    "possible_latest",
  ] as const) {
    record(name, wasValue(before[name]), wasValue(after[name]));
  }
  for (const name of ["entities", "labels", "supporting_items"] as const) {
    record(name, wasValue(before[name]), wasValue(after[name]));
  }
  return lines;
}

const PREFIX_REUSE_NOTES: Record<NonNullable<LiveAttemptReportInput["prefixReuse"]>, string> = {
  "replayed-body": "replayed captured body (wire prefix preserved)",
  "tail-delta": "context reconstruction with tail delta (cache reuse depends on re-serialization)",
  consolidated: "consolidated declarations (not wire-identical — cache reuse forfeited)",
  shortened: "shortened prefix (cache miss expected)",
};

/** Full thinking text of one assistant response; never truncated. */
export function thinkingOf(response: LiveRequestRecord["response"]): string {
  const parts: string[] = [];
  for (const block of response?.content ?? []) {
    if (
      block.type === "thinking" &&
      typeof block.thinking === "string" &&
      block.thinking.length > 0
    ) {
      parts.push(block.thinking);
    }
  }
  return parts.join("\n\n");
}

function json(value: unknown): string {
  return JSON.stringify(value, null, 2) ?? String(value);
}

/**
 * One record with every field the model set, source refs included. Field
 * values are model-authored and may span lines, so their headings are demoted
 * below the transcript's sections; the list indentation is left alone.
 */
function memoryLines(memory: LiveMemory): string[] {
  const lines = [
    `- [${memory.fact_type}] ${memory.what}`,
    `  hindsight_text: ${memory.hindsight_text}`,
  ];
  const field = (name: string, value: string | null): void => {
    if (typeof value === "string" && value.length > 0) lines.push(`  ${name}: ${value}`);
  };
  field("context", memory.context);
  field("when", memory.when);
  field("where", memory.where);
  field("significance", memory.significance);
  field("start", memory.start);
  field("end", memory.end);
  field("occurred_start", memory.occurred_start);
  field("occurred_end", memory.occurred_end);
  field("possible_earliest", memory.possible_earliest);
  field("possible_latest", memory.possible_latest);
  if (memory.entities.length > 0) lines.push(`  entities: ${memory.entities.join(", ")}`);
  if (memory.labels.length > 0) lines.push(`  labels: ${memory.labels.join(", ")}`);
  if (memory.supporting_items.length > 0) {
    lines.push(`  supporting_items: ${memory.supporting_items.join(", ")}`);
  }
  lines.push(
    `  source_refs: ${memory.source_refs
      .map((ref) => `${ref.chunk_id}#${ref.content_index}`)
      .join(", ")}`
  );
  const causedBy = memory.causal_relations
    .map((relation) => formatLiveRef(relation.target_memory_ref))
    .join(", ");
  if (causedBy) lines.push(`  caused_by: ${causedBy}`);
  return demotedLines(lines, 4);
}

/** Tri-state gate rendering: a gate a cold process never observed is `n/a`. */
function gate(value: boolean | undefined): string {
  if (value === undefined) return "n/a";
  return value ? "yes" : "no";
}

/** One compact cache-debug line per request: wire facts plus provider usage. */
function cacheDebugLine(record: LiveRequestRecord): string {
  const wire = record.cacheDebug;
  const parts = [`#${record.request_seq}`];
  if (wire === undefined) {
    parts.push("wire=unobserved");
  } else {
    if (wire.prefixReuse) parts.push(wire.prefixReuse);
    parts.push(`routing_observed=${wire.routingHeaderObserved ? "yes" : "no"}`);
    parts.push(`routing=${wire.routingHeader ? `present(${wire.routingHeaderSource})` : "absent"}`);
    // Capture-time gates locate a header lost on our side of the hook: whether
    // our handler saw it, and whether the final assembly carried it.
    parts.push(`headers_hook=${gate(wire.routingHeadersHook)}`);
    parts.push(`header_at_hook=${gate(wire.routingHeaderAtHook)}`);
    parts.push(`header_at_pairing=${gate(wire.routingHeaderAtPairing)}`);
    parts.push(`model_at_hook=${gate(wire.routingModelAtHook)}`);
    parts.push(`session_at_hook=${gate(wire.routingSessionAtHook)}`);
    parts.push(`paired=${gate(wire.routingPaired)}`);
    // Replay gates explain a capture that was observed but refused.
    parts.push(`session_match=${gate(wire.routingSessionMatch)}`);
    parts.push(`model_match=${gate(wire.routingModelMatch)}`);
    parts.push(`cache_key=${wire.promptCacheKey ? "yes" : "no"}`);
    parts.push(`session=${wire.sessionId ? "yes" : "no"}`);
    if (wire.messagesSha256 === undefined) {
      parts.push("msgs_sha256=none");
    } else {
      parts.push(`msgs_sha256=${wire.messagesSha256}`);
      parts.push(`body=${wire.bodyBytes ?? 0}B`);
    }
  }
  const usage = record.usage;
  parts.push(
    usage === undefined
      ? "usage=unknown"
      : `usage=input=${usage.input} cacheRead=${usage.cacheRead} ` +
          `cacheWrite=${usage.cacheWrite} output=${usage.output} ` +
          `${record.usageReported ? "reported" : "unreported"}`
  );
  return `- ${parts.join(" · ")}`;
}

/** Markdown transcript of one attempt; deterministic for a fixed input. */
export function formatLiveAttemptReport(input: LiveAttemptReportInput): string {
  const lines: string[] = [
    `# Extraction run \`${input.blockId}\``,
    "",
    `- Session: \`${input.sessionId}\``,
    `- Attempt: ${input.attempt} · ${STATUS_LABELS[input.status]}`,
  ];
  if (input.generatedAt) {
    lines.push(`- Generated: ${formatLocalTime(input.generatedAt)}`);
  }
  if (input.model) lines.push(`- Model: ${input.model}`);
  if (input.prefixReuse) lines.push(`- Prefix: ${PREFIX_REUSE_NOTES[input.prefixReuse]}`);
  if (input.sourceStart && input.sourceEnd) {
    lines.push(`- Source: \`${input.sourceStart}\` … \`${input.sourceEnd}\``);
  }
  if (input.error) lines.push(`- Failure: ${input.error}`);

  if (input.task) {
    // The mission carries its own Markdown headings and is rendered verbatim
    // inside the request, so demote them below the transcript's subheadings.
    lines.push("", "## Extraction task", "", demoteHeadings(input.task.main, 4));
    if (input.task.reprompt) {
      lines.push("", "### Reprompt", "", demoteHeadings(input.task.reprompt, 4));
    }
  }

  if (input.metrics) {
    // Partial stats are a running attempt's, which the display calls `running`.
    const stats = formatLiveExtractionStats({
      metrics: input.metrics,
      status: input.status === "in-progress" ? "running" : input.status,
    });
    if (stats.length > 0) {
      lines.push("", "## Stats", "");
      for (const line of stats) lines.push(`- ${line}`);
    }
  }

  if (input.records.length === 0) {
    lines.push("", "No provider requests were made for this attempt.");
  } else {
    // Compact, grep-friendly prompt-cache forensics, one line per request.
    lines.push("", "## Cache debug", "");
    for (const record of input.records) lines.push(cacheDebugLine(record));
  }
  for (const record of input.records) {
    const meta = [`${(record.durationMs / 1000).toFixed(1)}s`];
    if (record.stopReason) meta.push(`stop: ${record.stopReason}`);
    if (record.errorMessage) meta.push(`error: ${record.errorMessage}`);
    lines.push("", `## Request ${record.request_seq}`, "", meta.join(" · "));

    const thinking = thinkingOf(record.response);
    if (thinking.length > 0) {
      lines.push("", "### Thinking", "", fenced(thinking));
    }
    if (record.output.text.length > 0) {
      lines.push("", "### Assistant", "", record.output.text);
    }
    if (record.output.toolCalls.length > 0) {
      lines.push("", "### Tool calls");
      for (const call of record.output.toolCalls) {
        lines.push(
          "",
          `#### ${call.name} (\`${call.id}\`)`,
          "",
          fenced(json(call.arguments), "json")
        );
      }
    }
    for (const result of record.toolResults ?? []) {
      lines.push(
        "",
        `#### ${result.name} → ${result.ok ? "ok" : "error"} (\`${result.tool_call_id}\`)`,
        "",
        fenced(json(result.content), "json")
      );
      if (result.details !== undefined) {
        lines.push("", "Details:", "", fenced(json(result.details), "json"));
      }
    }
  }

  if (input.result) {
    const find = (ref: LiveMemoryRef): LiveMemory | undefined =>
      input.result?.memories.find(
        (memory) => memory.ref.chunk_id === ref.chunk_id && memory.ref.memory_id === ref.memory_id
      );
    const prior = (ref: LiveMemoryRef): LiveMemory | undefined =>
      input.priorMemories?.find(
        (memory) => memory.ref.chunk_id === ref.chunk_id && memory.ref.memory_id === ref.memory_id
      );
    const section = (title: string, refs: readonly LiveMemoryRef[], was: boolean): void => {
      if (refs.length === 0) return;
      lines.push("", `## ${title}`);
      for (const ref of refs) {
        const memory = find(ref);
        const before = prior(ref);
        // Updates show the new record; removals show the record they removed.
        const shown = memory ?? before;
        lines.push("", ...(shown ? memoryLines(shown) : [`- ${formatLiveRef(ref)}`]));
        if (was && before && memory) {
          // Prior values are memory-authored too: same clamp as the record's.
          lines.push(...demotedLines(wasLinesOf(before, memory), 4).map((line) => `  ${line}`));
        }
      }
    };
    section("Created records", input.result.changes.created, false);
    section("Updated records", input.result.changes.updated, true);
    section("Removed records", input.result.changes.removed, false);
    if (
      input.result.changes.created.length === 0 &&
      input.result.changes.updated.length === 0 &&
      input.result.changes.removed.length === 0
    ) {
      lines.push("", "## Records", "", "No records changed in this attempt.");
    }
  }

  return `${lines.join("\n")}\n`;
}
