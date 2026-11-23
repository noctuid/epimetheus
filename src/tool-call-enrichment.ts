import type { HindsightConfig } from "./config";
import { debugWarn } from "./debug-log";
import type { SessionEntry } from "./document";
import { prepareEntry } from "./prepare";

/**
 * Raw assistant tool call indexed by ID before content filtering.
 *
 * Copied onto the matching tool result under `_epimetheus.tool_call` so a
 * result keeps its call name/arguments even when the originating assistant
 * toolCall is filtered out of the document.
 */
export interface EpimetheusToolCall {
  id: string;
  name: string;
  arguments: unknown;
}

/** Derived parser metadata attached to formatted entries. */
export interface EpimetheusMetadata {
  tool_call?: EpimetheusToolCall;
}

/** Counts of retained tool results that were/were not enriched. */
interface ToolCallDiagnostics {
  matched: number;
  unmatched: number;
}

/**
 * Build the parser-owned result→call match for each raw entry.
 *
 * Walks all parsed entries in source order before any conversation/content
 * filtering, tracking the latest preceding raw assistant call per toolCallId.
 * A provider-reused ID therefore resolves to its latest preceding call, and a
 * result before any call (or whose latest preceding call is unusable) stays
 * unmatched. Keying by entry object preserves fork trimming and filtered-out
 * callers without extra bookkeeping.
 */
export function buildResultCallMatches(
  entries: SessionEntry[]
): Map<SessionEntry, EpimetheusToolCall> {
  const matches = new Map<SessionEntry, EpimetheusToolCall>();
  const latestById = new Map<string, EpimetheusToolCall | null>();

  for (const entry of entries) {
    if (entry.type !== "message") continue;
    const message = entry.message;
    if (!message) continue;

    if (message.role === "assistant") {
      const content = message.content;
      if (!Array.isArray(content)) continue;
      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        const candidate = block as {
          type?: unknown;
          id?: unknown;
          name?: unknown;
          arguments?: unknown;
        };
        if (candidate.type !== "toolCall") continue;
        // An empty/malformed id cannot associate a result with a call.
        if (typeof candidate.id !== "string" || candidate.id.length === 0) continue;
        // A valid id with an empty/malformed name or missing arguments shadows
        // any older call for that id so stale arguments are never attached.
        if (
          typeof candidate.name === "string" &&
          candidate.name.length > 0 &&
          "arguments" in candidate &&
          candidate.arguments !== undefined
        ) {
          latestById.set(candidate.id, {
            id: candidate.id,
            name: candidate.name,
            arguments: candidate.arguments,
          });
        } else {
          latestById.set(candidate.id, null);
        }
      }
      continue;
    }

    if (message.role === "toolResult") {
      const toolCallId = (message as { toolCallId?: unknown }).toolCallId;
      if (typeof toolCallId !== "string") continue;
      const toolCall = latestById.get(toolCallId);
      if (toolCall) matches.set(entry, toolCall);
    }
  }

  return matches;
}

/**
 * Format and enrich a slice of entries, filtering content and stripping fields.
 *
 * The parser owns the top-level `_epimetheus` namespace: any raw/forged value
 * is cleared on a clone, parser metadata is attached before `prepareEntry` so
 * configured strip filters still apply, and `entries` is never mutated.
 */
export function formatEntries(
  entries: SessionEntry[],
  config: Pick<HindsightConfig, "retainContent" | "strip" | "toolFilter">,
  resultCalls: Map<SessionEntry, EpimetheusToolCall>
): { messages: object[]; diagnostics: ToolCallDiagnostics } {
  const diagnostics: ToolCallDiagnostics = { matched: 0, unmatched: 0 };

  const messages = entries.map((entry) => {
    // Clone the top level so clearing/attaching metadata cannot mutate the
    // authoritative parsed entry.
    const clone: Record<string, unknown> = { ...entry };
    delete clone._epimetheus;

    if (entry.message?.role === "toolResult") {
      const toolCall = resultCalls.get(entry);
      if (toolCall) {
        clone._epimetheus = { tool_call: toolCall } satisfies EpimetheusMetadata;
        diagnostics.matched++;
      } else {
        // Preserve the result without invented/stale metadata; no bookkeeping.
        diagnostics.unmatched++;
      }
    }

    // Use prepareEntry for consistent handling with runtime message preparation.
    // Strip filters (including an explicit _epimetheus) apply after enrichment.
    return prepareEntry(clone, config);
  });

  return { messages, diagnostics };
}

/**
 * Emit a diagnostic when a retained tool result had no matching raw call.
 * Matched-only enrichment is routine and not logged.
 */
export function logToolCallDiagnostics(diagnostics: ToolCallDiagnostics): void {
  if (diagnostics.unmatched === 0) return;
  debugWarn(
    `Tool-result enrichment: ${diagnostics.matched} matched, ${diagnostics.unmatched} retained ` +
      `tool result(s) had no matching raw tool call`
  );
}
