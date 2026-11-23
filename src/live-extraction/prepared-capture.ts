/**
 * Guarded capture of the prepared MAIN-request prefix.
 *
 * `before_provider_request` runs before later handlers and provider injection,
 * so it cannot prove the final body. This module patches the active host
 * `AgentSession` binding and runtime-rebuild lifecycle, wraps `agent.streamFunction`
 * and, for main requests only, wraps `options.onPayload` to observe the complete
 * handler chain. The wrapper never changes the return value, reruns handlers, or
 * mutates the request/response.
 *
 * Capture is per physical owner (`sessionManager.getSessionId()`); the wrapper is
 * installed on every binding but stores only for an enabled owner. Compaction and
 * summaries call `streamFunction` without `onPayload`, and direct
 * `ModelRegistry.streamSimple` calls never reach it, so neither captures. The SDK
 * cache warmer is fenced by restoring the original callback on a cloned request.
 *
 * The patch lives under its own `Symbol.for` global broker, shared across reloads
 * and module copies so an independent capture wrapper can coexist. `session_shutdown`
 * never unpatches it. The settled-run `scope` is attached by the parent lane.
 */

import type { AssistantMessage } from "@earendil-works/pi-ai";
import { AgentSession } from "@earendil-works/pi-coding-agent";

/** Provider/model identity for one captured request. */
export interface LivePreparedModel {
  provider: string;
  id: string;
  api: string;
}

/** Settled-run bounds attached by the parent lane, never by this module. */
export interface LivePreparedScope {
  sessionId: string;
  startEntryId: string;
  endEntryId: string;
  nativeEntryIds: string[];
}

/**
 * Frozen prepared body plus the paired final assistant.
 *
 * `sourceSessionId` is the physical owner; `sessionId` is the logical
 * `options.sessionId` (absent when omitted). The top level stays mutable so the
 * parent can attach `scope`; payload and assistant are frozen.
 */
export interface LivePreparedPrefixSnapshot {
  version: 1;
  model: LivePreparedModel;
  sourceSessionId: string;
  sessionId?: string;
  /**
   * Paired allowlisted conversation id. Restores the routing header on cold
   * replays (after a reload) so the provider keeps its prompt-cache namespace.
   */
  conversationId?: string;
  payload: Record<string, unknown>;
  capturedAt: string;
  finalAssistant?: AssistantMessage;
  scope?: LivePreparedScope;
}

/** Whether an owner can rely on a prepared snapshot, and why not if it cannot. */
export interface LivePreparedCaptureStatus {
  available: boolean;
  reason?: string;
}

/** Installation outcome for the active host binding. */
export interface LivePreparedCaptureInstallResult {
  installed: boolean;
  reason?: string;
}

/* ------------------------------------------------------------------ */
/* host shapes (structural; no SDK source changes)                     */
/* ------------------------------------------------------------------ */

type PreparedOnPayload = (this: unknown, payload: unknown, model: unknown) => unknown;

interface HostStreamOptions {
  onPayload?: PreparedOnPayload;
  sessionId?: string;
  [key: string]: unknown;
}

interface HostStream {
  result?: () => Promise<unknown>;
  [key: string]: unknown;
}

type HostStreamFn = (
  this: HostAgent,
  model: unknown,
  context: unknown,
  options?: HostStreamOptions
) => HostStream | Promise<HostStream>;

interface HostAgent {
  streamFunction?: HostStreamFn;
  [key: string]: unknown;
}

interface HostSessionManager {
  getSessionId?: () => string;
}

interface HostCacheWarmer {
  start?: (...args: unknown[]) => unknown;
}

interface HostSession {
  agent?: HostAgent;
  sessionManager?: HostSessionManager;
  _cacheWarmer?: HostCacheWarmer;
  bindExtensions?: (this: HostSession, ...args: unknown[]) => Promise<unknown>;
  _buildRuntime?: (this: HostSession, ...args: unknown[]) => unknown;
}

interface HostCtor {
  prototype?: HostSession;
}

/* ------------------------------------------------------------------ */
/* global broker                                                       */
/* ------------------------------------------------------------------ */

interface OwnerState {
  enabled: boolean;
  /** Bumped on clear and on each new MAIN request so stale results are ignored. */
  epoch: number;
  latest?: LivePreparedPrefixSnapshot;
  degradedReason?: string;
}

interface PendingCapture {
  model: LivePreparedModel;
  sourceSessionId: string;
  sessionId?: string;
  captured: boolean;
  open: boolean;
  epoch: number;
  payload?: Record<string, unknown>;
  degraded?: string;
}

interface CaptureBroker {
  patchedPrototypes: WeakSet<object>;
  rebuiltPrototypes?: WeakSet<object>;
  installReason?: string;
  sessionIssues: Map<string, string>;
  owners: Map<string, OwnerState>;
  agentBindings: WeakMap<object, AgentBinding>;
  /** Physical owners whose agent was actually instrumented. */
  boundOwners: Set<string>;
  wrappedWarmers: WeakSet<object>;
  payloadOriginals: WeakMap<PreparedOnPayload, PreparedOnPayload>;
}

/** Mutable session reference so a reused agent follows a rebound session. */
interface AgentBinding {
  session: HostSession;
}

const BROKER_KEY = Symbol.for("epimetheus:live-prepared-capture:broker");
/** Marks a capture callback with the callback it wrapped, for warmer restoration. */
const ORIGINAL_KEY = Symbol.for("epimetheus:live-prepared-capture:original");

function getBroker(): CaptureBroker {
  const store = globalThis as Record<PropertyKey, unknown>;
  const existing = store[BROKER_KEY] as CaptureBroker | undefined;
  if (existing) return existing;
  const created: CaptureBroker = {
    patchedPrototypes: new WeakSet(),
    installReason: undefined,
    sessionIssues: new Map(),
    owners: new Map(),
    agentBindings: new WeakMap(),
    boundOwners: new Set(),
    wrappedWarmers: new WeakSet(),
    payloadOriginals: new WeakMap(),
  };
  store[BROKER_KEY] = created;
  return created;
}

/* ------------------------------------------------------------------ */
/* installation                                                        */
/* ------------------------------------------------------------------ */

/**
 * Patch the host binding and runtime-rebuild methods once. `hostCtor` is a unit
 * seam for fake hosts; production uses the imported class.
 */
export function installLivePreparedCapture(
  hostCtor: unknown = AgentSession
): LivePreparedCaptureInstallResult {
  const broker = getBroker();
  const prototype = (hostCtor as HostCtor | undefined)?.prototype;
  if (prototype === null || typeof prototype !== "object") {
    return { installed: false, reason: "host AgentSession prototype unavailable" };
  }
  const originalBind = prototype.bindExtensions;
  if (typeof originalBind !== "function") {
    return { installed: false, reason: "AgentSession.prototype.bindExtensions unavailable" };
  }
  const rebuildError = installRuntimeRebuildCapture(prototype, broker);
  if (rebuildError) return { installed: false, reason: rebuildError };
  if (broker.patchedPrototypes.has(prototype)) {
    return { installed: true };
  }
  const patched = async function (this: HostSession, ...args: unknown[]) {
    try {
      instrumentSession(this, broker);
    } catch (error) {
      // Attribute a binding failure to the physical owner when one is readable.
      const owner = readSessionId(this);
      const reason = contentFreeReason(error);
      if (owner) broker.sessionIssues.set(owner, reason);
      else broker.installReason = reason;
    }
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

/** Reload rebuilds the existing session without calling bindExtensions again. */
function installRuntimeRebuildCapture(
  prototype: HostSession,
  broker: CaptureBroker
): string | undefined {
  // Populate lazily so an already-installed broker gains this hook on /reload.
  if (!broker.rebuiltPrototypes) broker.rebuiltPrototypes = new WeakSet();
  const rebuilt = broker.rebuiltPrototypes;
  if (rebuilt.has(prototype)) return undefined;
  const original = prototype._buildRuntime;
  if (original === undefined) return undefined;
  if (typeof original !== "function") return "AgentSession runtime rebuild unavailable";
  const patched = function (this: HostSession, ...args: unknown[]): unknown {
    const result = original.apply(this, args);
    try {
      instrumentSession(this, broker);
    } catch (error) {
      const owner = readSessionId(this);
      const reason = contentFreeReason(error);
      if (owner) broker.sessionIssues.set(owner, reason);
      else broker.installReason = reason;
    }
    return result;
  };
  try {
    prototype._buildRuntime = patched;
  } catch {
    return "AgentSession runtime rebuild is not writable";
  }
  rebuilt.add(prototype);
  return undefined;
}

function instrumentSession(session: HostSession, broker: CaptureBroker): void {
  const agent = session.agent;
  const streamFn = agent?.streamFunction;
  const ownerId = readSessionId(session);
  if (!agent || typeof streamFn !== "function") {
    if (ownerId) broker.sessionIssues.set(ownerId, "agent stream function unavailable");
    return;
  }
  const existing = broker.agentBindings.get(agent);
  if (existing) {
    // A reused agent must follow the session it is rebound to.
    existing.session = session;
  } else {
    const binding: AgentBinding = { session };
    try {
      agent.streamFunction = makeWrappedStreamFn(streamFn, agent, binding, broker);
    } catch {
      // A readonly stream function must not be recorded as wrapped, or a later
      // rebind would skip the retry.
      if (ownerId) broker.sessionIssues.set(ownerId, "agent stream function not writable");
      return;
    }
    broker.agentBindings.set(agent, binding);
  }
  if (ownerId) broker.boundOwners.add(ownerId);
  let warmer: HostCacheWarmer | undefined;
  try {
    warmer = session._cacheWarmer;
  } catch {
    if (ownerId) broker.sessionIssues.set(ownerId, "cache warmer shape incompatible");
    return;
  }
  if (warmer !== undefined && warmer !== null) {
    try {
      if (typeof warmer.start !== "function") {
        if (ownerId) broker.sessionIssues.set(ownerId, "cache warmer shape incompatible");
        return;
      }
      wrapWarmerStart(warmer, broker);
    } catch {
      if (ownerId) broker.sessionIssues.set(ownerId, "cache warmer shape incompatible");
      return;
    }
  }
  // A complete install supersedes this owner's earlier installation issue.
  if (ownerId) clearInstallIssue(ownerId, broker);
}

/**
 * Drop an owner's installation issue after a successful install. A degradation
 * copied from that same issue is dropped too; a later request failure stays.
 */
function clearInstallIssue(ownerId: string, broker: CaptureBroker): void {
  const issue = broker.sessionIssues.get(ownerId);
  broker.sessionIssues.delete(ownerId);
  const owner = broker.owners.get(ownerId);
  if (issue !== undefined && owner?.degradedReason === issue) {
    owner.degradedReason = undefined;
  }
}

function contentFreeReason(error: unknown): string {
  return error instanceof Error && error.name.length > 0 ? error.name : "capture error";
}

/* ------------------------------------------------------------------ */
/* owner lifecycle                                                     */
/* ------------------------------------------------------------------ */

/** Enable or disable capture for one physical owner session. Disabling clears its data. */
export function setLivePreparedCaptureEnabled(ownerSessionId: string, enabled: boolean): void {
  const broker = getBroker();
  if (!enabled) {
    broker.owners.delete(ownerSessionId);
    return;
  }
  const owner: OwnerState = { enabled: true, epoch: 0 };
  const issue = broker.sessionIssues.get(ownerSessionId);
  if (issue) owner.degradedReason = issue;
  broker.owners.set(ownerSessionId, owner);
}

/** Consume the stored latest MAIN prefix for an owner, returning a clone. */
export function takeLivePreparedPrefix(
  ownerSessionId: string
): LivePreparedPrefixSnapshot | undefined {
  const owner = getBroker().owners.get(ownerSessionId);
  if (!owner?.latest) return undefined;
  const snapshot = owner.latest;
  owner.latest = undefined;
  try {
    return cloneSnapshot(snapshot);
  } catch {
    owner.degradedReason = "snapshot clone failed";
    return undefined;
  }
}

/** Drop the stored prefix and degradation for one owner without changing its enabled state. */
export function clearLivePreparedCapture(ownerSessionId: string): void {
  const owner = getBroker().owners.get(ownerSessionId);
  if (!owner) return;
  // Invalidate any in-flight main request so its late result cannot repopulate
  // the store after this clear.
  owner.epoch += 1;
  owner.latest = undefined;
  owner.degradedReason = undefined;
}

/** Whether an owner can rely on an exact snapshot or must reconstruct. */
export function getLivePreparedCaptureStatus(ownerSessionId: string): LivePreparedCaptureStatus {
  const broker = getBroker();
  const owner = broker.owners.get(ownerSessionId);
  if (!owner?.enabled) {
    return { available: false, reason: "prepared capture disabled" };
  }
  if (owner.degradedReason) {
    return { available: false, reason: owner.degradedReason };
  }
  const issue = broker.sessionIssues.get(ownerSessionId);
  if (issue) {
    return { available: false, reason: issue };
  }
  // Global installation is never proof that this owner's agent is instrumented;
  // only the per-owner binding set is.
  if (!broker.boundOwners.has(ownerSessionId)) {
    return { available: false, reason: broker.installReason ?? "prepared capture not bound" };
  }
  return { available: true };
}

/* ------------------------------------------------------------------ */
/* main-request wrapping                                               */
/* ------------------------------------------------------------------ */

function readSessionId(session: HostSession): string | undefined {
  try {
    const id = session.sessionManager?.getSessionId?.();
    return typeof id === "string" && id.length > 0 ? id : undefined;
  } catch {
    return undefined;
  }
}

interface RequestContext {
  original: HostStreamFn;
  agent: HostAgent;
  binding: AgentBinding;
  broker: CaptureBroker;
  model: unknown;
  context: unknown;
  options?: HostStreamOptions;
}

function makeWrappedStreamFn(
  original: HostStreamFn,
  agent: HostAgent,
  binding: AgentBinding,
  broker: CaptureBroker
): HostStreamFn {
  return (model, context, options) =>
    runMainCapture({ original, agent, binding, broker, model, context, options });
}

function runMainCapture(request: RequestContext): HostStream | Promise<HostStream> {
  const { original, agent, binding, broker, model, context, options } = request;
  const session = binding.session;
  const onPayload = options?.onPayload;
  const ownerId = readSessionId(session);
  const owner = ownerId ? broker.owners.get(ownerId) : undefined;
  const issue = ownerId ? broker.sessionIssues.get(ownerId) : undefined;
  if (!owner?.enabled || issue !== undefined || typeof onPayload !== "function" || !ownerId) {
    return original.call(agent, model, context, options);
  }
  // A new MAIN request invalidates the prior turn's pending or stored capture.
  owner.epoch += 1;
  owner.latest = undefined;
  const record: PendingCapture = {
    model: safeModelSnapshot(model),
    sourceSessionId: ownerId,
    sessionId: typeof options?.sessionId === "string" ? options.sessionId : undefined,
    captured: false,
    open: true,
    epoch: owner.epoch,
  };
  const wrappedOnPayload = makeCaptureOnPayload(onPayload, record, options);
  broker.payloadOriginals.set(wrappedOnPayload, onPayload);
  const out = original.call(agent, model, context, { ...options, onPayload: wrappedOnPayload });
  return instrumentResult(out, owner, record);
}

function safeModelSnapshot(model: unknown): LivePreparedModel {
  const candidate = model as { provider?: unknown; id?: unknown; api?: unknown } | null;
  return {
    provider: typeof candidate?.provider === "string" ? candidate.provider : "",
    id: typeof candidate?.id === "string" ? candidate.id : "",
    api: typeof candidate?.api === "string" ? candidate.api : "",
  };
}

function makeCaptureOnPayload(
  original: PreparedOnPayload,
  record: PendingCapture,
  thisArg: unknown
): PreparedOnPayload {
  const wrapped = async function (this: unknown, payload: unknown, model: unknown) {
    const result = await original.call(thisArg, payload, model);
    if (record.open && !record.captured) {
      record.captured = true;
      try {
        record.payload = deepFreeze(
          structuredClone(result !== undefined ? result : payload)
        ) as Record<string, unknown>;
      } catch {
        record.degraded = "payload clone failed";
      }
    }
    return result;
  };
  Object.defineProperty(wrapped, ORIGINAL_KEY, { value: original, enumerable: false });
  return wrapped;
}

function instrumentResult(
  out: HostStream | Promise<HostStream>,
  owner: OwnerState,
  record: PendingCapture
): HostStream | Promise<HostStream> {
  if (isThenable(out)) {
    return out.then(
      (stream) => attachResult(stream, owner, record),
      (error) => {
        failCapture(owner, record, "stream setup rejected");
        throw error;
      }
    );
  }
  return attachResult(out, owner, record);
}

function attachResult(stream: HostStream, owner: OwnerState, record: PendingCapture): HostStream {
  const originalResult = stream.result;
  if (typeof originalResult !== "function") {
    failCapture(owner, record, "stream result unavailable");
    return stream;
  }
  const bound = originalResult.bind(stream);
  try {
    stream.result = () =>
      bound().then(
        (message) => {
          finishCapture(owner, record, message);
          return message;
        },
        (error) => {
          failCapture(owner, record, "stream result rejected");
          throw error;
        }
      );
  } catch {
    failCapture(owner, record, "stream result not patchable");
  }
  return stream;
}

function finishCapture(owner: OwnerState, record: PendingCapture, message: unknown): void {
  record.open = false;
  // A clear or a newer MAIN request invalidates this result.
  if (owner.epoch !== record.epoch) return;
  if (!record.captured || record.payload === undefined) {
    owner.latest = undefined;
    owner.degradedReason = record.degraded ?? "no provider payload";
    return;
  }
  const cloned = cloneAssistant(message);
  if (cloned.assistant === undefined) {
    // A snapshot without the paired final assistant is unusable for replay.
    owner.latest = undefined;
    owner.degradedReason = cloned.reason ?? "final assistant unavailable";
    return;
  }
  const snapshot: LivePreparedPrefixSnapshot = {
    version: 1,
    model: record.model,
    sourceSessionId: record.sourceSessionId,
    ...(record.sessionId !== undefined ? { sessionId: record.sessionId } : {}),
    payload: record.payload,
    finalAssistant: cloned.assistant,
    capturedAt: new Date().toISOString(),
  };
  if (!isPreparedSnapshot(snapshot)) {
    owner.latest = undefined;
    owner.degradedReason = "captured snapshot rejected";
    return;
  }
  owner.latest = snapshot;
  owner.degradedReason = record.degraded;
}

function cloneAssistant(message: unknown): { assistant?: AssistantMessage; reason?: string } {
  if (message === undefined || message === null) {
    return { reason: "final assistant unavailable" };
  }
  try {
    return { assistant: deepFreeze(structuredClone(message)) as AssistantMessage };
  } catch {
    return { reason: "final assistant clone failed" };
  }
}

function failCapture(owner: OwnerState, record: PendingCapture, reason: string): void {
  if (owner.epoch !== record.epoch) return;
  owner.latest = undefined;
  owner.degradedReason = reason;
}

function isThenable(value: unknown): value is Promise<HostStream> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isModelSnapshot(value: LivePreparedModel): boolean {
  return (
    typeof value.provider === "string" &&
    value.provider.length > 0 &&
    typeof value.id === "string" &&
    value.id.length > 0 &&
    typeof value.api === "string" &&
    value.api.length > 0
  );
}

function isPreparedSnapshot(value: LivePreparedPrefixSnapshot): boolean {
  return (
    value.version === 1 &&
    isModelSnapshot(value.model) &&
    typeof value.sourceSessionId === "string" &&
    value.sourceSessionId.length > 0 &&
    typeof value.capturedAt === "string" &&
    value.capturedAt.length > 0 &&
    isRecord(value.payload)
  );
}

function cloneSnapshot(snapshot: LivePreparedPrefixSnapshot): LivePreparedPrefixSnapshot {
  const clone = structuredClone(snapshot);
  deepFreeze(clone.model);
  deepFreeze(clone.payload);
  if (clone.finalAssistant !== undefined) deepFreeze(clone.finalAssistant);
  // The top level stays mutable so the parent lane can attach settled-run scope.
  return clone;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      deepFreeze(record[key]);
    }
    Object.freeze(value);
  }
  return value;
}

/* ------------------------------------------------------------------ */
/* cache-warming fence                                                 */
/* ------------------------------------------------------------------ */

function wrapWarmerStart(warmer: HostCacheWarmer, broker: CaptureBroker): void {
  if (broker.wrappedWarmers.has(warmer)) return;
  const originalStart = warmer.start as (...args: unknown[]) => unknown;
  // Assign first; only record success so a readonly start can be retried.
  warmer.start = function (this: unknown, request: unknown, ...rest: unknown[]) {
    const restored = restoredWarmingRequest(request, broker);
    return originalStart.call(this, restored ?? request, ...rest);
  };
  broker.wrappedWarmers.add(warmer);
}

/**
 * Clone a warm request and restore wrapped capture callbacks. Returns undefined
 * when nothing needs restoring, so the SDK request is never mutated.
 */
function restoredWarmingRequest(
  request: unknown,
  broker: CaptureBroker
): Record<string, unknown> | undefined {
  if (!isRecord(request)) return undefined;
  const options = request.options;
  if (!isRecord(options)) return undefined;
  const onPayload = options.onPayload;
  if (typeof onPayload !== "function") return undefined;
  const original = unwrapCaptureCallback(onPayload as PreparedOnPayload, broker);
  if (!original) return undefined;
  return { ...request, options: { ...options, onPayload: original } };
}

/** Walk a capture-wrapper chain back to the first non-capture callback. */
function unwrapCaptureCallback(
  callback: PreparedOnPayload,
  broker: CaptureBroker
): PreparedOnPayload | undefined {
  let current = callback;
  let changed = false;
  const seen = new Set<PreparedOnPayload>();
  while (!seen.has(current)) {
    seen.add(current);
    const mapped = broker.payloadOriginals.get(current);
    const viaSymbol = (current as unknown as Record<PropertyKey, unknown>)[ORIGINAL_KEY];
    const next = mapped ?? (typeof viaSymbol === "function" ? viaSymbol : undefined);
    if (typeof next !== "function") break;
    current = next as PreparedOnPayload;
    changed = true;
  }
  return changed ? current : undefined;
}
