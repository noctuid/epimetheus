/**
 * Guarded capture of the fully-resolved foreground request options.
 *
 * Pi's public hooks never expose the sampler settings the foreground request
 * actually carries: `before_agent_start` sees only the loadout, the logical
 * context has no `temperature`/`maxTokens`/`samplingParams`, and
 * `before_provider_request` hands over the serialized provider payload. The one
 * boundary that carries the resolved options is the agent's `streamFunction`,
 * which `pi-agent-core`'s loop calls once per provider request with the
 * resolved options object (`...config`, resolved api key, run signal).
 *
 * This module owns the narrowest instrumentation of that boundary:
 *
 * - The session binding/rebuild hook installs one observer per agent.
 * - The observed stream function is a thin pass-through that hands the resolved
 *   options to the observer and then calls the host's original function with the
 *   *same* receiver, model, context, and options object.
 * - Only {@link RESOLVED_CONTROL_KEYS} survive; credentials, headers, env,
 *   signals, and callbacks are dropped before anything is stored.
 *
 * Every step degrades silently. A host with a different `streamFunction` shape,
 * an unwritable stream function, or a missing `bindExtensions` yields
 * `installed: false`, no observation, and the capture keeps the
 * descriptor-carried settings it already had (the pre-existing cold path).
 */

import { AgentSession } from "@earendil-works/pi-coding-agent";
import type { LiveStreamOptions } from "./backend";

/** Marks an observed stream function with the observer it drives. */
const OBSERVER_KEY = Symbol.for("epimetheus:live-resolved-options:observer");
const BROKER_KEY = Symbol.for("epimetheus:live-resolved-options:broker");
const PATCH_KEY = Symbol.for("epimetheus:live-resolved-options:patch");

/**
 * Request-option keys safe to replay and known to carry generation controls.
 * Everything else the agent loop forwards is excluded before an observation is
 * stored, so no credential can reach the frozen descriptor.
 */
const RESOLVED_CONTROL_KEYS = [
  "temperature",
  "maxTokens",
  "samplingParams",
  "reasoning",
  "thinkingBudgets",
  "transport",
  "cacheRetention",
  "websocketConnectTimeoutMs",
] as const;

type ResolvedOptionsObserver = (options: Readonly<Record<string, unknown>>) => void;

type HostStreamFunction = (
  this: unknown,
  model: unknown,
  context: unknown,
  options?: unknown
) => unknown;

interface MarkedStreamFunction {
  [OBSERVER_KEY]?: ResolvedOptionsObserver;
}

/** Installation outcome for one host boundary. */
export interface LiveResolvedOptionsInstallResult {
  installed: boolean;
  reason?: string;
}

interface ResolvedOptionsBroker {
  /** Latest allowlisted observation per physical owner session id. */
  observed: Map<string, LiveStreamOptions>;
  /** Agents already carrying an observer, keyed by identity. */
  boundAgents: WeakSet<object>;
}

function getBroker(): ResolvedOptionsBroker {
  const store = globalThis as Record<PropertyKey, unknown>;
  const existing = store[BROKER_KEY] as ResolvedOptionsBroker | undefined;
  if (existing) return existing;
  const created: ResolvedOptionsBroker = { observed: new Map(), boundAgents: new WeakSet() };
  store[BROKER_KEY] = created;
  return created;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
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

/** Deep-copy a JSON-safe value so a snapshot never aliases its source. */
function cloneJsonSafeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => cloneJsonSafeValue(item));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        key,
        cloneJsonSafeValue(item),
      ])
    );
  }
  return value;
}

/**
 * Keep only the allowlisted generation controls from a resolved options object.
 * Unknown, non-JSON-safe, and credential-bearing values are dropped, and what
 * remains is copied so the projection is a snapshot rather than an alias.
 */
export function resolvedControlOptions(
  options: Readonly<Record<string, unknown>> | undefined
): LiveStreamOptions {
  const safe: LiveStreamOptions = {};
  if (!options) return safe;
  const record = options as Record<string, unknown>;
  for (const key of RESOLVED_CONTROL_KEYS) {
    const value = record[key];
    if (value === undefined || !isJsonSafeValue(value)) continue;
    Object.assign(safe, { [key]: cloneJsonSafeValue(value) });
  }
  return safe;
}

/**
 * Merge observed resolved controls over the descriptor-carried options.
 * Observed keys win because they are what the foreground actually requested;
 * every key the boundary never saw keeps the descriptor value.
 */
export function mergeResolvedControlOptions(
  base: LiveStreamOptions,
  resolved: LiveStreamOptions | undefined
): LiveStreamOptions {
  if (!resolved) return base;
  const merged: LiveStreamOptions = { ...base };
  for (const key of RESOLVED_CONTROL_KEYS) {
    const value = (resolved as Record<string, unknown>)[key];
    if (value !== undefined) Object.assign(merged, { [key]: value });
  }
  return merged;
}

/** Read the physical owner of a host session without mutating it. */
function readOwnerId(session: unknown): string | undefined {
  try {
    const manager = (session as { sessionManager?: { getSessionId?: () => unknown } } | undefined)
      ?.sessionManager;
    const id = manager?.getSessionId?.();
    return typeof id === "string" && id.length > 0 ? id : undefined;
  } catch {
    return undefined;
  }
}

function readStreamFunction(agent: unknown): HostStreamFunction | undefined {
  try {
    const streamFn = (agent as { streamFunction?: unknown } | undefined)?.streamFunction;
    return typeof streamFn === "function" ? (streamFn as HostStreamFunction) : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a stream function already carries an observer from this module. */
function isObserved(agent: unknown): boolean {
  const streamFn = readStreamFunction(agent);
  return (
    streamFn !== undefined && typeof (streamFn as MarkedStreamFunction)[OBSERVER_KEY] === "function"
  );
}

/**
 * Wrap a host stream function so each resolved request is observed before
 * dispatch. The original function keeps its receiver, model, context, and
 * options; the observer only reads the options object.
 */
function observeStreamFunction(
  streamFn: HostStreamFunction,
  observer: ResolvedOptionsObserver
): MarkedStreamFunction & HostStreamFunction {
  const wrapped = function (
    this: unknown,
    model: unknown,
    context: unknown,
    options?: unknown
  ): unknown {
    try {
      if (isRecord(options)) observer(options);
    } catch {
      // Observation is best-effort and must never affect the request.
    }
    return streamFn.call(this, model, context, options);
  };
  Object.defineProperty(wrapped, OBSERVER_KEY, { value: observer, enumerable: false });
  return wrapped;
}

/**
 * Install one passive observer on a host session's agent.
 *
 * Idempotent per agent and never throws. Returns `installed: false` with a
 * content-free reason when the host shape does not match, which keeps the
 * capture's descriptor-carried fallback.
 */
export function installLiveResolvedOptionsObserver(
  session: unknown,
  ownerSessionId?: string
): LiveResolvedOptionsInstallResult {
  const broker = getBroker();
  const agent = (session as { agent?: unknown } | undefined)?.agent;
  if (agent === null || typeof agent !== "object") {
    return { installed: false, reason: "agent unavailable" };
  }
  const ownerId = ownerSessionId ?? readOwnerId(session);
  if (!ownerId) return { installed: false, reason: "session identity unavailable" };
  const streamFn = readStreamFunction(agent);
  if (!streamFn) return { installed: false, reason: "agent stream function unavailable" };
  // A runtime rebuild can replace the stream function, so re-check the value
  // rather than trusting a previous binding.
  if (broker.boundAgents.has(agent) && isObserved(agent)) return { installed: true };
  broker.boundAgents.delete(agent);

  const observer: ResolvedOptionsObserver = (options) => {
    // Store the allowlisted projection only; credentials never enter the broker.
    broker.observed.set(ownerId, resolvedControlOptions(options));
  };
  try {
    (agent as { streamFunction?: unknown }).streamFunction = observeStreamFunction(
      streamFn,
      observer
    );
  } catch {
    return { installed: false, reason: "agent stream function not writable" };
  }
  broker.boundAgents.add(agent);
  return { installed: true };
}

/** Drop one owner's observation (new run or explicit reset). */
export function clearLiveResolvedOptions(ownerSessionId: string): void {
  getBroker().observed.delete(ownerSessionId);
}

/**
 * The latest resolved generation controls for one owner, if any were observed.
 * A copy is returned so a caller cannot mutate the stored observation.
 */
export function readLiveResolvedOptions(ownerSessionId: string): LiveStreamOptions | undefined {
  const observed = getBroker().observed.get(ownerSessionId);
  return observed ? (cloneJsonSafeValue(observed) as LiveStreamOptions) : undefined;
}

/* ------------------------------------------------------------------ */
/* cold restore                                                        */
/* ------------------------------------------------------------------ */

function savedControls(value: unknown): LiveStreamOptions | undefined {
  if (!isRecord(value)) return undefined;
  const safe = resolvedControlOptions(value);
  return Object.keys(safe).length > 0 ? safe : undefined;
}

/**
 * Generation controls recovered from a saved descriptor's request options.
 *
 * Controls resolved on the foreground request path are layered over the
 * descriptor-carried `stream_options`. A legacy descriptor has only the latter,
 * so the cold path restores exactly what it restored before this feature.
 */
export function savedResolvedOptions(
  requestOptions: Readonly<Record<string, unknown>> | undefined
): LiveStreamOptions | undefined {
  if (!isRecord(requestOptions)) return undefined;
  const carried = savedControls(requestOptions.stream_options);
  const resolved = savedControls(requestOptions.resolved_stream_options);
  if (!carried) return resolved;
  return mergeResolvedControlOptions(carried, resolved);
}

/* ------------------------------------------------------------------ */
/* host patch (single narrow boundary)                                 */
/* ------------------------------------------------------------------ */

interface HostSession {
  agent?: unknown;
  bindExtensions?: (this: HostSession, ...args: unknown[]) => Promise<unknown>;
  _buildRuntime?: (this: HostSession, ...args: unknown[]) => unknown;
}

interface PatchBroker {
  patchedPrototypes: WeakSet<object>;
  rebuiltPrototypes: WeakSet<object>;
}

function getPatchBroker(): PatchBroker {
  const store = globalThis as Record<PropertyKey, unknown>;
  const existing = store[PATCH_KEY] as PatchBroker | undefined;
  if (existing) return existing;
  const created: PatchBroker = {
    patchedPrototypes: new WeakSet(),
    rebuiltPrototypes: new WeakSet(),
  };
  store[PATCH_KEY] = created;
  return created;
}

/** Bind the observer for one host session; never throws. */
function observeSession(session: HostSession): void {
  try {
    installLiveResolvedOptionsObserver(session);
  } catch {
    // The capture keeps its descriptor-carried fallback.
  }
}

/**
 * Patch the host session binding and runtime rebuild once so every bound agent
 * observes its resolved request options.
 *
 * Returns `installed: false` with a content-free reason when the host shape does
 * not match (a Pi upgrade replacing `bindExtensions`, a missing prototype, an
 * unwritable method). In that case nothing is observed and cold restores keep
 * the descriptor-carried request settings that already existed.
 *
 * `hostCtor` is a unit seam for fake hosts; production uses `AgentSession`.
 */
export function installLiveResolvedOptionsCapture(
  hostCtor: unknown = AgentSession
): LiveResolvedOptionsInstallResult {
  const prototype = (hostCtor as { prototype?: HostSession } | undefined)?.prototype;
  if (prototype === null || typeof prototype !== "object") {
    return { installed: false, reason: "host AgentSession prototype unavailable" };
  }
  const originalBind = prototype.bindExtensions;
  if (typeof originalBind !== "function") {
    return { installed: false, reason: "AgentSession.prototype.bindExtensions unavailable" };
  }
  installRebuildHook(prototype);
  const broker = getPatchBroker();
  if (broker.patchedPrototypes.has(prototype)) return { installed: true };
  const patched = async function (this: HostSession, ...args: unknown[]) {
    observeSession(this);
    return originalBind.apply(this, args);
  };
  try {
    prototype.bindExtensions = patched;
  } catch {
    return { installed: false, reason: "AgentSession.prototype.bindExtensions is not writable" };
  }
  broker.patchedPrototypes.add(prototype);
  return { installed: true };
}

/** Reload rebuilds the existing session without calling `bindExtensions` again. */
function installRebuildHook(prototype: HostSession): void {
  const original = prototype._buildRuntime;
  if (typeof original !== "function") return;
  const broker = getPatchBroker();
  if (broker.rebuiltPrototypes.has(prototype)) return;
  const patched = function (this: HostSession, ...args: unknown[]): unknown {
    const result = original.apply(this, args);
    observeSession(this);
    return result;
  };
  try {
    prototype._buildRuntime = patched;
    broker.rebuiltPrototypes.add(prototype);
  } catch {
    // Without rebuild coverage a `/reload` keeps the descriptor fallback.
  }
}
