/**
 * Live-extraction public context capture and frozen-prefix reconstruction.
 *
 * At each settled foreground run the extraction queue needs the exact
 * request-time effective prefix, the physical foreground model, safe request
 * options, and a JSON-safe descriptor. This module observes the public
 * request-time hooks, freezes that state at settlement, and reconstructs a saved
 * prefix from the source session file without touching the parent session or
 * starting another `AgentSession`.
 *
 * Pi 1.0.4 exposes the full request transcript through `context_with_system` and
 * the prepared loadout through `before_agent_start.systemPromptOptions`. The
 * frozen capture keeps the request-time model/thinking level rather than reading
 * a newer context at settlement, applies the prepared hidden-declaration and
 * forced-prompt projection, and appends the run's final native assistant when the
 * request-time transcript does not already contain it.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  type Api,
  type Context,
  getCurrentSystemMessage,
  getDeclaredTools,
  getSystemMessageText,
  type Message,
  type Model,
} from "@earendil-works/pi-ai";
import {
  buildSessionProjection,
  convertToLlm,
  type ExtensionAPI,
  type ExtensionContext,
  type ModelRegistry,
  migrateSessionEntries,
  type NormalizedBuildSystemPromptOptions,
  parseSessionEntries,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type { LiveStreamOptions } from "./backend";
import type { LiveRequestMetadata, SafeJsonRecord } from "./descriptor";
import {
  applyForcedSystemPrompt,
  applyLiveProjection,
  detectToolAdditionCapability,
  type LiveRequestProjection,
  normalizeLiveProjection,
  UNKNOWN_LIVE_PROJECTION,
} from "./prefix";
import type { LivePreparedPrefixSnapshot } from "./prepared-capture";
import { mergeResolvedControlOptions, readLiveResolvedOptions } from "./resolved-options";
import {
  type CapturedRoutingHeader,
  captureRoutingHeader,
  readRoutingConversationId,
} from "./routing";

/** Extensible agent message type, derived without a pi-agent-core dependency. */
export type LiveAgentMessage = Parameters<typeof convertToLlm>[0][number];

/** Public request-time context event, compatible with `context_with_system`. */
export interface LiveContextEvent {
  messages: LiveAgentMessage[];
}

/** Frozen settled-run bounds owned by the parent runtime/source lane. */
export interface LiveFrozenBounds {
  sessionId: string;
  startEntryId: string;
  endEntryId: string;
  anchorEntryId?: string;
  nativeEntryIds: string[];
}

/** Content-free capture-time gates observed on the routing header hook. */
export interface LiveRoutingProbe {
  /** Our `before_provider_headers` handler ran this turn. */
  headersHook: boolean;
  /** The allowlisted header was present at our hook at least once. */
  headerAtHook: boolean;
  /**
   * The allowlisted header was present in the final assembled map at the
   * payload stage at least once; independent of `headerAtHook`, so a later
   * handler's injection shows up as hook=no/pairing=yes.
   */
  headerAtPairing: boolean;
  /** A physical model was available at the most informative hook call. */
  modelAtHook: boolean;
  /** A source session id was available at the most informative hook call. */
  sessionAtHook: boolean;
  /** The payload pairing turned an observation into a capture. */
  paired: boolean;
}

/** Immutable captured prefix plus the safe request metadata for one queued block. */
export interface LiveFrozenCapture {
  context: Context;
  model: Model<Api>;
  streamOptions: LiveStreamOptions;
  registry: ModelRegistry;
  metadata: LiveRequestMetadata;
  /** Fidelity/cache notes; empty means the capture is exact for this SDK. */
  warnings: string[];
  /**
   * Allowlisted foreground routing header capture; never logged. Its value
   * pairs into the prepared snapshot as `conversationId` only.
   */
  routingHeader?: CapturedRoutingHeader;
  /**
   * Content-free booleans from this run's routing hooks; never header values.
   * Present even when the capture failed, so a lost header can be located.
   */
  routingProbe?: LiveRoutingProbe;
  /**
   * Exact prepared provider body captured for this run, when capture succeeded.
   * In RAM only; the durable copy is written per block at settlement.
   */
  preparedPrefix?: LivePreparedPrefixSnapshot;
}

/** Public capture surface returned by {@link createLiveCapture}. */
export interface LiveCapture {
  /** Record one request-time transcript before the next provider call. */
  observeContext(event: LiveContextEvent, ctx: ExtensionContext): void;
  /** Freeze the observed prefix, model, options, and safe descriptor metadata.
   * Call synchronously at `agent_settled` so the frozen leaf is this run's final
   * assistant response, not a newer session event. */
  freezeAtSettlement(ctx: ExtensionContext): LiveFrozenCapture;
  /** Drop per-run observations without touching the parent session. */
  reset(): void;
}

/** Optional safe request options merged into every frozen capture. */
export interface LiveCaptureOptions {
  streamOptions?: LiveStreamOptions;
  /**
   * Reads the resolved foreground generation controls observed for an owner
   * session, when the guarded boundary saw them. Defaults to the shared
   * {@link readLiveResolvedOptions} broker.
   */
  resolvedOptions?: (ownerSessionId: string) => LiveStreamOptions | undefined;
}

/** Typed capture failure; no parent session or provider state is mutated. */
export class LiveCaptureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LiveCaptureError";
  }
}

interface CaptureState {
  messages?: LiveAgentMessage[];
  model?: Model<Api>;
  thinkingLevel?: ExtensionContext["thinkingLevel"];
  systemPromptOptions?: NormalizedBuildSystemPromptOptions;
  toolSignature?: string;
  selectedTools?: string[];
  /** Latest header-hook observation, paired by the next payload hook. */
  pendingRoutingHeader?: CapturedRoutingHeader;
  /**
   * Reference to the assembled headers map, held transiently between the
   * header and payload hooks so a routing header injected by a later
   * `before_provider_headers` handler is still read. The map itself (which
   * carries credentials) is never cloned, spread, serialized, or read beyond
   * the allowlisted key; the reference is cleared at the payload stage, the
   * turn reset, and settlement freeze.
   */
  pendingHeaders?: Parameters<typeof captureRoutingHeader>[0];
  /**
   * Last headered observation of this turn, frozen at settlement. Headerless
   * auxiliary requests keep it; only the turn reset clears it.
   */
  mainRoutingHeader?: CapturedRoutingHeader;
  /** Whether our header hook ran this turn; never header values. */
  routingHookRan?: boolean;
  /** Whether the allowlisted header was present at our hook this turn. */
  routingHeaderAtHook?: boolean;
  /** Whether the final assembled map carried it at the payload stage this turn. */
  routingHeaderAtPairing?: boolean;
  /**
   * Model/session availability at the most informative header-hook call: a
   * headered call wins, so a later headerless auxiliary request cannot hide
   * why the capture was rejected.
   */
  routingHookModel?: boolean;
  routingHookSession?: boolean;
  /**
   * Resolved generation controls observed on the foreground request path. Undefined
   * means the boundary was not observed, which keeps the descriptor-carried set.
   */
  resolvedOptions?: LiveStreamOptions;
}

function cloneMessages(messages: readonly LiveAgentMessage[]): LiveAgentMessage[] {
  try {
    return structuredClone([...messages]);
  } catch {
    return messages.map((message) => ({ ...message }));
  }
}

/** Registered tool identity/exposure, immune to declaration-content changes. */
function toolSignature(pi: ExtensionAPI): string {
  return pi
    .getAllTools()
    .map((tool) => `${tool.name}:${tool.exposure}`)
    .sort()
    .join("|");
}

function sameToolSet(left: readonly string[] | undefined, right: readonly string[]): boolean {
  if (!left || left.length !== right.length) return false;
  const set = new Set(left);
  return right.every((name) => set.has(name));
}

function reasoningFor(level: string | undefined): LiveStreamOptions["reasoning"] {
  if (level === undefined || level === "off") return undefined;
  return level as LiveStreamOptions["reasoning"];
}

/**
 * Keep only the request options that are safe to replay. Credentials, custom
 * headers, environment overrides, and provider metadata never enter the frozen
 * capture, and `toolChoice: "none"` is dropped so memory tools stay usable.
 */
/** Deep-copy a nested setting so the frozen capture never aliases a caller's object. */
function cloneSetting<T>(value: T): T {
  try {
    return structuredClone(value);
  } catch {
    return value;
  }
}

function safeStreamOptions(input: LiveStreamOptions | undefined): LiveStreamOptions {
  const safe: LiveStreamOptions = {};
  if (!input) return safe;
  if (input.cacheRetention !== undefined) safe.cacheRetention = input.cacheRetention;
  if (input.reasoning !== undefined) safe.reasoning = input.reasoning;
  if (input.maxTokens !== undefined) safe.maxTokens = input.maxTokens;
  if (input.temperature !== undefined) safe.temperature = input.temperature;
  if (input.transport !== undefined) safe.transport = input.transport;
  if (input.thinkingBudgets !== undefined) {
    safe.thinkingBudgets = cloneSetting(input.thinkingBudgets);
  }
  if (input.samplingParams !== undefined) {
    safe.samplingParams = cloneSetting(input.samplingParams);
  }
  if (input.toolChoice !== undefined && input.toolChoice !== "none") {
    safe.toolChoice = input.toolChoice;
  }
  return safe;
}

function observedResolvedOptions(
  ctx: ExtensionContext,
  read: (ownerSessionId: string) => LiveStreamOptions | undefined
): LiveStreamOptions | undefined {
  let ownerId: string | undefined;
  try {
    ownerId = ctx.sessionManager.getSessionId();
  } catch {
    // An unavailable session view keeps the descriptor-carried fallback.
    return undefined;
  }
  if (!ownerId) return undefined;
  const resolved = read(ownerId);
  return resolved && Object.keys(resolved).length > 0 ? resolved : undefined;
}

function hashPrompt(prompt: string | undefined): string {
  return createHash("sha256")
    .update(prompt ?? "", "utf8")
    .digest("hex");
}

function isJsonSafeValue(value: unknown): boolean {
  if (value === null) return true;
  switch (typeof value) {
    case "string":
    case "boolean":
      return true;
    case "number":
      return Number.isFinite(value);
    case "object": {
      if (Array.isArray(value)) return value.every((item) => isJsonSafeValue(item));
      return Object.values(value as Record<string, unknown>).every((item) => isJsonSafeValue(item));
    }
    default:
      return false;
  }
}

/**
 * Persist every safe request setting the descriptor can carry so a cold
 * reconstruction replays the foreground's generation controls, not only cache
 * retention. Non-JSON-safe values are dropped rather than serialized.
 */
function persistedStreamOptions(options: LiveStreamOptions): SafeJsonRecord {
  const record: SafeJsonRecord = {};
  const put = (key: string, value: unknown): void => {
    if (value === undefined || !isJsonSafeValue(value)) return;
    record[key] = value as SafeJsonRecord[string];
  };
  put("cacheRetention", options.cacheRetention);
  put("reasoning", options.reasoning);
  put("maxTokens", options.maxTokens);
  put("temperature", options.temperature);
  put("transport", options.transport);
  put("thinkingBudgets", options.thinkingBudgets);
  put("samplingParams", options.samplingParams);
  put("toolChoice", options.toolChoice);
  put("websocketConnectTimeoutMs", options.websocketConnectTimeoutMs);
  return record;
}

interface SavedSystemMetadata {
  forced?: boolean;
  force_prompt?: string;
}

function readSystemMetadata(metadata: LiveRequestMetadata): SavedSystemMetadata | undefined {
  const system = metadata.system;
  if (system === null || typeof system !== "object" || Array.isArray(system)) return undefined;
  const record = system as { forced?: unknown; force_prompt?: unknown };
  return {
    ...(record.forced === true ? { forced: true } : {}),
    ...(typeof record.force_prompt === "string" ? { force_prompt: record.force_prompt } : {}),
  };
}

/** The last native assistant message on the active branch, if any. */
function lastNativeAssistant(ctx: ExtensionContext): Message | undefined {
  const branch = ctx.sessionManager.getBranch();
  for (let index = branch.length - 1; index >= 0; index -= 1) {
    const entry = branch[index];
    if (entry?.type === "message" && entry.message.role === "assistant") {
      return convertToLlm([entry.message])[0];
    }
  }
  return undefined;
}

/**
 * Whether a captured final assistant is the run's raw last native assistant.
 *
 * Only the timestamp and content are compared. Provider routing can relabel a
 * response's api/provider/model, so those fields are deliberately ignored; a
 * mismatch means the capture belongs to an earlier tool round and must not be
 * persisted for this settled run.
 */
export function nativeAssistantMatches(
  captured: { timestamp?: unknown; content?: unknown } | undefined,
  ctx: Pick<ExtensionContext, "sessionManager">
): boolean {
  if (!captured) return false;
  const branch = ctx.sessionManager.getBranch();
  for (let index = branch.length - 1; index >= 0; index -= 1) {
    const entry = branch[index];
    if (entry?.type === "message" && entry.message.role === "assistant") {
      const raw = entry.message as { timestamp?: unknown; content?: unknown };
      if (captured.timestamp !== raw.timestamp) return false;
      return JSON.stringify(captured.content) === JSON.stringify(raw.content);
    }
  }
  return false;
}

/** Whether two messages are the same transcript entry, by identity timestamp. */
function isSameMessage(left: Message | undefined, right: Message | undefined): boolean {
  if (!left || !right) return false;
  return left.role === right.role && left.timestamp === right.timestamp;
}

/**
 * Create the live capture and register its public request-time hooks.
 *
 * `before_agent_start` resets per-run state and snapshots the prepared loadout,
 * `context_with_system` records the full request transcript with its
 * request-time model/thinking level, `before_provider_headers` observes the
 * allowlisted routing header plus its presence-only gates, and
 * `before_provider_request` re-reads that header from the final assembled map,
 * pairs it with the payload, and refreshes the request-time model/thinking level
 * and the resolved generation controls observed on the guarded request
 * boundary. Settlement freezing is left to the caller.
 *
 * Routing pairing: these payload hooks fire for every provider request in the
 * process, including headerless auxiliary calls (questions worker, other
 * extensions, subagents). So a turn keeps the last headered observation instead
 * of letting a headerless request in the same turn erase it; the per-turn reset
 * is what prevents an older turn's value from leaking into a newer one.
 */
export function createLiveCapture(pi: ExtensionAPI, options: LiveCaptureOptions = {}): LiveCapture {
  const state: CaptureState = {};
  const readResolved = options.resolvedOptions ?? readLiveResolvedOptions;

  const observeContext = (event: LiveContextEvent, ctx: ExtensionContext): void => {
    state.messages = cloneMessages(event.messages);
    state.model = ctx.model;
    state.thinkingLevel = ctx.thinkingLevel;
  };

  pi.on("before_agent_start", (event) => {
    state.messages = undefined;
    state.model = undefined;
    state.thinkingLevel = undefined;
    state.systemPromptOptions = event.systemPromptOptions;
    state.toolSignature = toolSignature(pi);
    state.selectedTools = pi.getActiveTools();
    state.pendingRoutingHeader = undefined;
    state.pendingHeaders = undefined;
    state.mainRoutingHeader = undefined;
    state.routingHookRan = undefined;
    state.routingHeaderAtHook = undefined;
    state.routingHeaderAtPairing = undefined;
    state.routingHookModel = undefined;
    state.routingHookSession = undefined;
    state.resolvedOptions = undefined;
  });
  pi.on("context_with_system", (event, ctx) => {
    observeContext(event, ctx);
  });
  pi.on("before_provider_headers", (event, ctx) => {
    // Record only presence booleans (never header values), so a lost routing
    // header can be located at the hook instead of guessed at.
    const hasHeader = readRoutingConversationId(event.headers) !== undefined;
    const hasModel = Boolean(ctx.model);
    const sessionId = ctx.sessionManager.getSessionId();
    const hasSession = typeof sessionId === "string" && sessionId.length > 0;
    state.routingHookRan = true;
    if (hasHeader || state.routingHeaderAtHook !== true) {
      state.routingHeaderAtHook = state.routingHeaderAtHook === true || hasHeader;
      state.routingHookModel = hasModel;
      state.routingHookSession = hasSession;
    }
    // Read only the allowlisted header; missing/null/empty clears the pending
    // observation so a later absent-header request cannot replay a stale value.
    // The map reference is retained unread until the payload stage so a later
    // handler's injection is visible; it is never cloned, spread, or serialized.
    state.pendingRoutingHeader = captureRoutingHeader(event.headers, ctx.model, sessionId);
    state.pendingHeaders = event.headers;
  });
  pi.on("before_provider_request", (_event, ctx) => {
    state.model = ctx.model;
    state.thinkingLevel = ctx.thinkingLevel;
    // Every header handler has now run for this request: a later handler may
    // have injected, changed, or deleted the allowlisted header after our turn
    // in the dispatch, so this request's candidate always comes from the final
    // assembly — never from our superseded early observation.
    if (state.pendingHeaders !== undefined) {
      const headers = state.pendingHeaders;
      // Read the map once for presence and once for the scoped capture; both
      // touch only the allowlisted key. Presence is tracked separately from
      // `headerAtHook` so a late injection is visible without claiming our own
      // handler saw the header.
      if (readRoutingConversationId(headers) !== undefined) {
        state.routingHeaderAtPairing = true;
      }
      state.pendingRoutingHeader = captureRoutingHeader(
        headers,
        ctx.model,
        ctx.sessionManager.getSessionId()
      );
      // The credential-bearing map reference must not outlive this stage.
      state.pendingHeaders = undefined;
    }
    // This hook also runs for auxiliary provider requests in the same turn (the
    // questions worker, other extensions, subagents), which carry no routing
    // header. Keep the turn's last headered observation so those do not erase
    // the foreground value before settlement; the `before_agent_start` reset is
    // what drops it, so a new turn never replays the previous turn's value.
    if (state.pendingRoutingHeader !== undefined) {
      state.mainRoutingHeader = state.pendingRoutingHeader;
    }
    state.pendingRoutingHeader = undefined;
    // The guarded stream boundary observes once per provider request, so this
    // payload hook pairs the observation with the same request.
    state.resolvedOptions = observedResolvedOptions(ctx, readResolved);
  });

  const reset = (): void => {
    state.messages = undefined;
    state.model = undefined;
    state.thinkingLevel = undefined;
    state.systemPromptOptions = undefined;
    state.toolSignature = undefined;
    state.selectedTools = undefined;
    state.pendingRoutingHeader = undefined;
    state.pendingHeaders = undefined;
    state.mainRoutingHeader = undefined;
    state.routingHookRan = undefined;
    state.routingHeaderAtHook = undefined;
    state.routingHeaderAtPairing = undefined;
    state.routingHookModel = undefined;
    state.routingHookSession = undefined;
    state.resolvedOptions = undefined;
  };

  const projectionFor = (warnings: string[]): LiveRequestProjection => {
    const snapshot = state.systemPromptOptions;
    if (!snapshot) {
      warnings.push("tool-loadout metadata is unavailable; hidden declarations are not replayed");
      return { ...UNKNOWN_LIVE_PROJECTION, reason: "loadout-metadata-unavailable" };
    }
    if (
      state.toolSignature !== toolSignature(pi) ||
      !sameToolSet(state.selectedTools, pi.getActiveTools())
    ) {
      warnings.push(
        "active tools or registered tool identities changed since the captured loadout"
      );
      return { ...UNKNOWN_LIVE_PROJECTION, reason: "tool-loadout-changed" };
    }
    return { hiddenDeclarations: [...snapshot.hiddenTools], known: true };
  };

  const freezeAtSettlement = (ctx: ExtensionContext): LiveFrozenCapture => {
    // Settlement is a lifecycle edge: a turn whose payload hook never fired
    // must not leave the credential-bearing headers reference held.
    state.pendingHeaders = undefined;
    const warnings: string[] = [];
    const model = state.model ?? ctx.model;
    if (!model) throw new LiveCaptureError("live extraction requires a foreground model");
    if (!state.model) {
      warnings.push("request-time physical model was not observed; using the settlement model");
    }
    const thinking = state.thinkingLevel ?? ctx.thinkingLevel;

    const observed = state.messages !== undefined && state.messages.length > 0;
    let messages: Message[];
    if (observed) {
      messages = convertToLlm(state.messages ?? []);
    } else {
      warnings.push(
        "request-time context was not observed; reconstructing the prefix from the session projection"
      );
      messages = convertToLlm(ctx.sessionManager.buildSessionProjection().messages);
    }

    const projection = projectionFor(warnings);
    messages = applyLiveProjection(messages, projection);
    const forced = applyForcedSystemPrompt(messages, state.systemPromptOptions?.forceSystemPrompt);
    messages = forced.messages;
    if (forced.forced) {
      warnings.push("forced system prompt reconstructed from the captured request options");
    }

    if (observed) {
      const finalAssistant = lastNativeAssistant(ctx);
      if (finalAssistant && !isSameMessage(messages.at(-1), finalAssistant)) {
        messages = [...messages, finalAssistant];
      }
    }

    const currentSystem = getCurrentSystemMessage(messages);
    const effectiveSystemPrompt = currentSystem ? getSystemMessageText(currentSystem) : undefined;
    const context: Context = { messages };

    const sessionId = ctx.sessionManager.getSessionId();
    const streamOptions = mergeResolvedControlOptions(
      safeStreamOptions(options.streamOptions),
      safeStreamOptions(state.resolvedOptions)
    );
    if (sessionId) streamOptions.sessionId = sessionId;
    // The request-time observed reasoning is authoritative; the context/UI
    // thinking level only fills in when the boundary saw no value.
    const reasoning = reasoningFor(thinking);
    if (reasoning !== undefined && streamOptions.reasoning === undefined) {
      streamOptions.reasoning = reasoning;
    }

    const capability = detectToolAdditionCapability(model);
    const persistedOptions = persistedStreamOptions(streamOptions);
    // The resolved controls travel separately so a cold restore can layer them
    // over the descriptor-carried settings; older readers ignore the extra key.
    const resolvedOptions = persistedStreamOptions(safeStreamOptions(state.resolvedOptions));
    const metadata: LiveRequestMetadata = {
      model: model.id,
      provider: model.provider,
      ...(model.api ? { api: String(model.api) } : {}),
      ...(thinking ? { thinking } : {}),
      system: {
        forced: forced.forced,
        source: forced.forced ? "forced" : "transcript",
        prompt_hash: hashPrompt(effectiveSystemPrompt),
        prompt_length: (effectiveSystemPrompt ?? "").length,
        ...(forced.forced && state.systemPromptOptions?.forceSystemPrompt !== undefined
          ? { force_prompt: state.systemPromptOptions.forceSystemPrompt }
          : {}),
      },
      tool_state: {
        declared: getDeclaredTools(messages).map((tool) => tool.name),
        hidden: [...projection.hiddenDeclarations],
        additions: capability.anchoredAdditions ? "anchored" : "consolidated",
      },
      request_options: {
        ...(sessionId ? { session_id: sessionId } : {}),
        ...(streamOptions.cacheRetention ? { cache_retention: streamOptions.cacheRetention } : {}),
        ...(streamOptions.toolChoice ? { tool_choice: streamOptions.toolChoice } : {}),
        ...(Object.keys(persistedOptions).length > 0 ? { stream_options: persistedOptions } : {}),
        ...(Object.keys(resolvedOptions).length > 0
          ? { resolved_stream_options: resolvedOptions }
          : {}),
      },
      projection: {
        known: projection.known,
        ...(projection.reason ? { reason: projection.reason } : {}),
        hiddenDeclarations: [...projection.hiddenDeclarations],
      },
    };

    return {
      context: cloneContext(context),
      model,
      streamOptions,
      registry: ctx.modelRegistry,
      metadata,
      warnings,
      routingProbe: {
        headersHook: state.routingHookRan === true,
        headerAtHook: state.routingHeaderAtHook === true,
        headerAtPairing: state.routingHeaderAtPairing === true,
        modelAtHook: state.routingHookModel === true,
        sessionAtHook: state.routingHookSession === true,
        paired: state.mainRoutingHeader !== undefined,
      },
      ...(state.mainRoutingHeader
        ? {
            routingHeader: {
              ...state.mainRoutingHeader,
              model: { ...state.mainRoutingHeader.model },
            },
          }
        : {}),
    };
  };

  return { observeContext, freezeAtSettlement, reset };
}

function cloneContext(context: Context): Context {
  const clone: Context = { messages: structuredClone(context.messages) };
  if (context.systemPrompt !== undefined) clone.systemPrompt = context.systemPrompt;
  if (context.tools !== undefined) clone.tools = context.tools.map((tool) => ({ ...tool }));
  return clone;
}

/** Result of reconstructing a saved prefix from the source session file. */
export interface ReconstructedSavedPrefix {
  context: Context;
  /** `exact` only when the saved metadata replayed fully; `blocked` when a saved
   * runtime-only transformation cannot be restored. */
  fidelity: "exact" | "degraded" | "blocked";
  warnings: string[];
}

/** One prior settled run's source range, used to select a shortened tail. */
export interface ShortenedPriorRange {
  blockId: string;
  entryIds: string[];
}

/** Shortened-prefix selection inputs: a size budget and the prior runs to fill it. */
export interface LiveShortenedPrefix {
  /** Estimated character budget for retained prior runs (never a dispatch gate). */
  budgetChars: number;
  /** Prior settled runs' ranges, oldest first. */
  priorRanges: readonly ShortenedPriorRange[];
}

/**
 * Choose where a shortened prefix starts, against the projected chain only.
 * The current run's range is always kept in full; whole prior runs are kept
 * newest-first while their estimated size still fits the budget, and
 * everything older is dropped. A run with nothing on the projection (an
 * abandoned branch) never counts. Returns the id of the oldest retained entry,
 * or undefined when no prior run fits.
 */
export function chooseShortenedCut(options: {
  groups: readonly { id: string; chars: number }[];
  currentStartIndex: number;
  priorRanges: readonly ShortenedPriorRange[];
  budgetChars: number;
}): string | undefined {
  const groupIndex = new Map<string, number>();
  options.groups.forEach((group, index) => {
    groupIndex.set(group.id, index);
  });
  let used = 0;
  let cut: number | undefined;
  for (let i = options.priorRanges.length - 1; i >= 0; i--) {
    const range = options.priorRanges[i];
    if (!range) continue;
    const indexes = range.entryIds
      .map((id) => groupIndex.get(id))
      .filter((index): index is number => index !== undefined);
    // Whole runs only, and only runs older than the current range.
    if (indexes.length === 0 || indexes.some((index) => index >= options.currentStartIndex)) {
      continue;
    }
    const runChars = indexes.reduce(
      (total, index) => total + (options.groups[index]?.chars ?? 0),
      0
    );
    if (used + runChars > options.budgetChars) break;
    used += runChars;
    cut = Math.min(...indexes);
  }
  return cut === undefined ? undefined : options.groups[cut]?.id;
}

/**
 * Reconstruct a saved prefix from the frozen source session file.
 *
 * Uses the public `buildSessionProjection` on the parsed source file, walking to
 * the frozen `endEntryId`; the parent session manager and active leaf are never
 * touched and the source file is never rewritten. A saved forced system prompt is
 * replayed; if it was not saved, reconstruction is blocked rather than
 * substituted with the current foreground state.
 */
export function reconstructSavedPrefix(
  ctx: Pick<ExtensionContext, "cwd">,
  sourceSessionFile: string,
  bounds: LiveFrozenBounds,
  metadata: LiveRequestMetadata,
  options?: { shortened?: LiveShortenedPrefix }
): ReconstructedSavedPrefix {
  const warnings: string[] = [];
  const fileEntries = parseSessionEntries(readFileSync(sourceSessionFile, "utf8"));
  const header = fileEntries.find((entry) => entry.type === "session");
  if (header && header.type === "session" && header.id !== bounds.sessionId) {
    warnings.push(
      `saved source header ${header.id} does not match frozen session ${bounds.sessionId}`
    );
  }
  if (header?.type === "session" && header.cwd && ctx.cwd && header.cwd !== ctx.cwd) {
    warnings.push(`saved source cwd ${header.cwd} differs from the current cwd ${ctx.cwd}`);
  }

  // Migration is in-memory only; the source file is never rewritten.
  migrateSessionEntries(fileEntries);
  const entries = fileEntries.filter((entry): entry is SessionEntry => entry.type !== "session");
  if (!entries.some((entry) => entry.id === bounds.endEntryId)) {
    warnings.push(`frozen end entry ${bounds.endEntryId} is missing from the saved source`);
  }

  const sessionProjection = buildSessionProjection(entries, bounds.endEntryId);
  let projected = sessionProjection.messages;
  if (options?.shortened) {
    // Selection and the cut both run against the projected chain: raw file
    // order spans every branch, so budget spent on an abandoned-branch run
    // would either keep the full context or cut at an entry the projection
    // never contains. The system declarations are the head and always survive.
    const groups = sessionProjection.entries.map((group) => ({
      id: group.sourceEntry.id,
      chars: JSON.stringify(group.sourceEntry).length,
    }));
    const currentStartIndex = groups.findIndex((group) => group.id === bounds.startEntryId);
    if (currentStartIndex < 0) {
      warnings.push("shortened prefix could not locate the current range; keeping the full prefix");
    } else {
      const cut =
        chooseShortenedCut({
          groups,
          currentStartIndex,
          priorRanges: options.shortened.priorRanges,
          budgetChars: options.shortened.budgetChars,
        }) ?? bounds.startEntryId;
      let offset = projected.length;
      let seen = 0;
      for (const group of sessionProjection.entries) {
        if (group.sourceEntry.id === cut) {
          offset = seen;
          break;
        }
        seen += group.messages.length;
      }
      const head = projected.filter((message) => (message as { role?: unknown }).role === "system");
      const before = projected.length;
      if (offset < before) {
        projected = [...head, ...projected.slice(offset)];
      }
      const dropped = before - projected.length;
      if (dropped > 0) {
        warnings.push(`shortened context: ${dropped} older prefix messages dropped`);
      }
    }
  }
  let messages = convertToLlm(projected) as Message[];
  const replay = normalizeLiveProjection(metadata.projection) ?? UNKNOWN_LIVE_PROJECTION;
  messages = applyLiveProjection(messages, replay);

  const system = readSystemMetadata(metadata);
  if (system?.forced) {
    if (system.force_prompt === undefined) {
      warnings.push(
        "a request-time forced system prompt was captured but not saved; reconstruction is blocked"
      );
      return { context: { messages }, fidelity: "blocked", warnings };
    }
    messages = applyForcedSystemPrompt(messages, system.force_prompt).messages;
  }

  const fidelity = warnings.length === 0 && replay.known ? "exact" : "degraded";
  return { context: { messages }, fidelity, warnings };
}
