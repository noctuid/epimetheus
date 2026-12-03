/**
 * Live-extraction request-prefix projection.
 *
 * A live extraction request replays the frozen foreground prefix. This module
 * owns the pure projection helpers that rebuild the request-time head (hidden
 * declarations, forced system prompt); it never appends or rewrites tool
 * declarations, so the replayed prefix stays wire-identical.
 *
 * Pure helpers only: no execution, no I/O, and no companion-package import.
 */

import {
  getCurrentSystemMessage,
  getSystemMessageText,
  type Message,
  type SystemMessage,
} from "@earendil-works/pi-ai";

/* ------------------------------------------------------------------ */
/* projection                                                          */
/* ------------------------------------------------------------------ */

/** Replay metadata for request-time hidden declarations. */
export interface LiveRequestProjection {
  hiddenDeclarations: readonly string[];
  /** Whether the public hidden-tool snapshot still matches the captured loadout. */
  known: boolean;
  /** Why an unknown loadout cannot be replayed; older records may omit this. */
  reason?: "tool-loadout-changed" | "loadout-metadata-unavailable";
}

/** Projection metadata that is absent, unknown, or no longer trustworthy. */
export const UNKNOWN_LIVE_PROJECTION: LiveRequestProjection = {
  hiddenDeclarations: [],
  known: false,
};

/** Validate persisted projection metadata; malformed values are unknown. */
export function normalizeLiveProjection(value: unknown): LiveRequestProjection | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const record = value as { hiddenDeclarations?: unknown; known?: unknown; reason?: unknown };
  if (typeof record.known !== "boolean") return undefined;
  if (!Array.isArray(record.hiddenDeclarations)) return undefined;
  if (!record.hiddenDeclarations.every((name) => typeof name === "string")) return undefined;
  const reason =
    !record.known &&
    (record.reason === "tool-loadout-changed" || record.reason === "loadout-metadata-unavailable")
      ? record.reason
      : undefined;
  return {
    hiddenDeclarations: [...record.hiddenDeclarations],
    known: record.known,
    ...(reason ? { reason } : {}),
  };
}

/**
 * Strip hidden declarations from every system delta exactly as Pi's private
 * projection does: `toolsAdded`/`toolsRemoved` lose hidden names and empty tool
 * fields are dropped. Non-system messages are returned unchanged.
 */
export function filterHiddenDeclarations(
  messages: readonly Message[],
  hidden: ReadonlySet<string>
): Message[] {
  if (hidden.size === 0) return [...messages];
  return messages.map((message) => {
    if (message.role !== "system") return message;
    if (!message.toolsAdded && !message.toolsRemoved) return message;
    const { toolsAdded, toolsRemoved, ...rest } = message;
    const added = toolsAdded?.filter((tool) => !hidden.has(tool.name)) ?? [];
    const removed = toolsRemoved?.filter((tool) => !hidden.has(tool.name)) ?? [];
    return {
      ...rest,
      ...(added.length > 0 ? { toolsAdded: added } : {}),
      ...(removed.length > 0 ? { toolsRemoved: removed } : {}),
    };
  });
}

/** Apply trusted replay metadata; an unknown projection replays the raw transcript. */
export function applyLiveProjection(
  messages: readonly Message[],
  projection: LiveRequestProjection | undefined
): Message[] {
  if (!projection?.known) return [...messages];
  return filterHiddenDeclarations(messages, new Set(projection.hiddenDeclarations));
}

/**
 * Rebuild the live forced-prompt head Pi would send when a request-time handler
 * replaced the system prompt. A transcript without a system message, or whose
 * replayed prompt already equals the live prompt, is returned unchanged.
 */
export function applyForcedSystemPrompt(
  messages: readonly Message[],
  liveSystemPrompt: string | undefined
): { messages: Message[]; forced: boolean } {
  if (liveSystemPrompt === undefined) return { messages: [...messages], forced: false };
  const current = getCurrentSystemMessage(messages);
  if (!current || liveSystemPrompt === getSystemMessageText(current)) {
    return { messages: [...messages], forced: false };
  }
  const head: SystemMessage = {
    role: "system",
    content: liveSystemPrompt,
    ...(current.toolsAdded ? { toolsAdded: current.toolsAdded } : {}),
    timestamp: current.timestamp,
  };
  return {
    messages: [head, ...messages.filter((message) => message.role !== "system")],
    forced: true,
  };
}
