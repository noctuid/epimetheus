/**
 * Live-extraction request-prefix projection and memory-tool declaration append.
 *
 * A live extraction request replays the frozen foreground prefix and appends
 * pipeline-owned memory-tool declarations. This module owns the pure projection
 * helpers (hidden declarations, forced system prompt) and the declaration append.
 *
 * Pi 1.0.4 transcripts carry system/tool deltas in the message list. The captured
 * leading system message already holds the inherited prepared declarations, so
 * memory schemas are always appended as a tail `SystemMessage.toolsAdded` delta;
 * the request tool list is never rewritten. Providers that cannot anchor the
 * delta consolidate it into the earlier wire prefix, which is reported as cache
 * uncertainty rather than silently assumed.
 *
 * Pure helpers only: no execution, no I/O, and no companion-package import.
 */

import {
  type Api,
  type Context,
  getCurrentSystemMessage,
  getDeclaredTools,
  getSystemMessageText,
  type Message,
  type Model,
  type SystemMessage,
  type Tool,
} from "@earendil-works/pi-ai";
import { type LiveToolSchemaInfo, renderLiveToolSchemaText } from "./tools";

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

/* ------------------------------------------------------------------ */
/* memory-tool declaration append                                      */
/* ------------------------------------------------------------------ */

/** Typed prefix failure for invalid declarations. */
export class LivePrefixError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LivePrefixError";
  }
}

/** Whether the provider can anchor the appended declarations at the tail. */
export interface LiveToolAdditionCapability {
  /** Later declarations can be anchored without rewriting the earlier prefix. */
  anchoredAdditions: boolean;
  /** Provider API surface, for diagnostics. */
  api: string;
}

/** How the appended declarations reach the provider. */
export type LiveToolAdditionMode = "system-delta" | "consolidated-system";

/** Result of appending memory-tool declarations to a captured context. */
export interface LiveToolAdditionResult {
  context: Context;
  mode: LiveToolAdditionMode;
  /** True when the append may change the reusable prefix or its cache. */
  cacheUncertain: boolean;
  /** Human-readable uncertainty note; absent only for an anchored system delta. */
  warning?: string;
  /** Names of the declarations appended by this call. */
  declaredToolNames: string[];
}

/** Structural view of the mid-conversation capability flags. */
interface MidConversationCompat {
  supportsMidConvoSystemMessages?: boolean;
  supportsMidConvoToolAdditions?: boolean;
  supportsMidConvoToolChanges?: boolean;
  supportsAdditionalTools?: boolean;
  supportsToolSearch?: boolean;
}

function compatOf(model: Pick<Model<Api>, "compat">): MidConversationCompat {
  const compat: unknown = model.compat;
  return compat !== null && typeof compat === "object" ? (compat as MidConversationCompat) : {};
}

/**
 * Tool-addition flags that matter for one API family. Each family models
 * mid-conversation additions with a different flag, so an explicit `false` on
 * the relevant flag must not be overruled by another family's absent flag.
 */
function toolAdditionFlags(api: string): ReadonlyArray<keyof MidConversationCompat> {
  switch (api) {
    case "anthropic-messages":
      return ["supportsMidConvoToolChanges"];
    case "openai-responses":
    case "azure-openai-responses":
    case "openai-codex-responses":
      return ["supportsAdditionalTools", "supportsToolSearch"];
    default:
      return ["supportsMidConvoToolAdditions"];
  }
}

/**
 * Detect whether the model/provider can anchor appended tool declarations without
 * rewriting the earlier prefix. Capability comes from the model compatibility
 * flags; an absent flag is the consolidation fallback, not an error.
 */
export function detectToolAdditionCapability(
  model: Pick<Model<Api>, "api" | "compat">
): LiveToolAdditionCapability {
  const compat = compatOf(model);
  // An absent flag means the registry does not model the capability, not that
  // the provider lacks it: only an explicit `false` disables tail anchoring.
  // Treating absent as unsupported folds declarations into the wire prefix and
  // destroys prompt-cache reuse on providers that do support the tail delta.
  const anchoredAdditions =
    compat.supportsMidConvoSystemMessages !== false &&
    toolAdditionFlags(model.api).some((flag) => compat[flag] !== false);
  return { anchoredAdditions, api: model.api };
}

function toToolDeclaration(schema: LiveToolSchemaInfo): Tool {
  if (typeof schema.name !== "string" || schema.name.length === 0) {
    throw new LivePrefixError("memory tool declaration requires a non-empty name");
  }
  if (typeof schema.description !== "string" || schema.description.length === 0) {
    throw new LivePrefixError(`memory tool ${schema.name} requires a non-empty description`);
  }
  return {
    name: schema.name,
    description: schema.description,
    parameters: schema.parameters as Tool["parameters"],
  };
}

/**
 * Short execution policy carried with the appended memory-tool declarations.
 *
 * The extraction request is not a foreground turn: the inherited task and any
 * tool orchestration are inactive, and only the local Hindsight memory tools may
 * run — directly, or through the `codemode` script executor. This is guidance,
 * not the execution barrier; the direct-loop dispatcher still rejects every
 * non-allowlisted call.
 */
export const LIVE_MEMORY_TOOL_POLICY =
  "This request extracts memories and nothing else. Use only the Hindsight memory tools: call them directly by name exactly as specified in the tool schemas below." +
  " Any function list you were shown belongs to the foreground conversation and is entirely inert here: whatever appears in it, calling it only fails and wastes a request." +
  " Ignore that list completely; the five schemas below plus the `codemode` script executor are the only tools that exist for this request.";

/**
 * Append pipeline-owned memory-tool declarations and the short execution policy
 * as a tail system delta.
 *
 * The captured leading system message keeps the inherited prepared declarations
 * untouched; only a new trailing `SystemMessage` is added. Only an explicit
 * capability `false` consolidates the policy text and declarations into the
 * earlier wire prefix, which makes the inherited message prefix no longer
 * wire-identical and forfeits prompt-cache reuse; the caller is told honestly.
 * The context is shallow-copied and `Context.tools` is never mutated.
 */
export function appendMemoryToolDeclarations(
  context: Context,
  tools: readonly LiveToolSchemaInfo[],
  options: {
    model: Pick<Model<Api>, "api" | "compat">;
    /** Explicit capability override; defaults to the model compatibility flags. */
    capability?: LiveToolAdditionCapability;
    now?: () => number;
  }
): LiveToolAdditionResult {
  if (tools.length === 0) {
    throw new LivePrefixError("at least one memory tool declaration is required");
  }
  const capability = options.capability ?? detectToolAdditionCapability(options.model);
  const declared = tools.map(toToolDeclaration);
  const alreadyDeclared = new Set(getDeclaredTools(context.messages).map((tool) => tool.name));
  const toAppend = declared.filter((tool) => !alreadyDeclared.has(tool.name));
  const mode: LiveToolAdditionMode = capability.anchoredAdditions
    ? "system-delta"
    : "consolidated-system";
  if (toAppend.length === 0) {
    return {
      context: { ...context, messages: [...context.messages] },
      mode,
      cacheUncertain: false,
      declaredToolNames: [],
    };
  }

  const now = options.now ?? Date.now;
  const messages: Message[] = [
    ...context.messages,
    {
      role: "system",
      // The schemas ride the delta's text: system-delta rendering never emits
      // `toolsAdded`, and the prepared replay preserves the captured tool list,
      // so text is the one channel that always reaches the model.
      content: `${LIVE_MEMORY_TOOL_POLICY}\n\n${renderLiveToolSchemaText(tools)}`,
      toolsAdded: toAppend,
      timestamp: now(),
    },
  ];
  const cacheUncertain = !capability.anchoredAdditions;
  return {
    context: { ...context, messages },
    mode,
    cacheUncertain,
    ...(cacheUncertain
      ? {
          warning:
            "provider consolidates the appended system delta (policy and tool declarations) into the earlier wire prefix; the inherited message prefix is not wire-identical and prompt-cache reuse is uncertain",
        }
      : {}),
    declaredToolNames: toAppend.map((tool) => tool.name),
  };
}
