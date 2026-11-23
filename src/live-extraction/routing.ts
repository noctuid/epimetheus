/**
 * Live-extraction provider routing-header capture and replay.
 *
 * Pi's public `before_provider_headers` hook exposes the assembled foreground
 * request headers. This module reads only the allowlisted
 * `X-NW-Conversation-ID` value, case-insensitively and exactly, so credential
 * headers (`Authorization`, `Cookie`, API keys) are never read, cloned, or
 * hashed. The live capture holds the assembled map's reference transiently
 * between the header and payload hooks (never a clone, spread, or serialized
 * copy) so a later handler's injection is visible; only the allowlisted key is
 * ever read from it, so credential getters are never invoked. A capture is
 * scoped to the physical provider/id/api and source session and is never
 * logged.
 *
 * Replay reconstructs the exact captured value only for the same physical
 * model and source session. A missing, empty, or mismatched capture stays
 * undefined and is never inferred from the logical session id. The public
 * header hook has no request identity, so a header observation can only be
 * paired with the latest payload observation, not guaranteed to the same
 * concurrent request.
 *
 * Persistence: the captured header dict is never written anywhere. Only the
 * paired conversation value is durable, in the block's private routing record
 * (`routing.json`) and, when a prepared body was captured, in its sidecar as
 * `conversationId`, so a reload or a new process still presents the same
 * prompt-cache namespace.
 */

import type { Api, Model, ProviderHeaders } from "@earendil-works/pi-ai";

/** Allowlisted routing header. Matched case-insensitively. */
export const ROUTING_HEADER = "X-NW-Conversation-ID";

/** Physical model identity that scopes one routing-header capture. */
export interface LiveRoutingModel {
  provider: string;
  id: string;
  api?: string;
}

/**
 * Allowlisted routing header capture. Never logged; only its value is persisted
 * beside the block and may pair into a prepared snapshot as `conversationId`.
 */
export interface CapturedRoutingHeader {
  value: string;
  sessionId: string;
  model: LiveRoutingModel;
}

/** Physical provider/id/api snapshot used to scope a capture or replay. */
export function routingModelOf(
  model: Pick<Model<Api>, "provider" | "id" | "api">
): LiveRoutingModel {
  return {
    provider: model.provider,
    id: model.id,
    ...(model.api ? { api: String(model.api) } : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Read the allowlisted routing header without touching any other header, so
 * credential getters are never invoked. Returns the exact non-empty string
 * value, or undefined for missing/null/empty values.
 */
export function readRoutingConversationId(headers: ProviderHeaders): string | undefined {
  if (!isRecord(headers)) return undefined;
  for (const name of Object.keys(headers)) {
    if (name.toLowerCase() !== ROUTING_HEADER.toLowerCase()) continue;
    const value = headers[name];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

/**
 * Capture the allowlisted header scoped to the physical model and source
 * session. Returns undefined for a missing/empty header or without a model and
 * session id; it never derives a value from the session id.
 */
export function captureRoutingHeader(
  headers: ProviderHeaders,
  model: Pick<Model<Api>, "provider" | "id" | "api"> | undefined,
  sessionId: string | undefined
): CapturedRoutingHeader | undefined {
  if (!model || !sessionId) return undefined;
  const value = readRoutingConversationId(headers);
  if (value === undefined) return undefined;
  return { value, sessionId, model: routingModelOf(model) };
}

function sameModel(left: LiveRoutingModel, right: LiveRoutingModel): boolean {
  return left.provider === right.provider && left.id === right.id && left.api === right.api;
}

/** Content-free scope gates for one routing capture against a replay target. */
export interface RoutingReplayScope {
  sessionMatch: boolean;
  modelMatch: boolean;
}

/**
 * Compare a capture's scope with the replay session/model without touching the
 * value, so a refused replay can be attributed to its gate. Undefined when
 * there is no capture to compare.
 */
export function routingReplayScope(
  capture: CapturedRoutingHeader | undefined,
  model: Pick<Model<Api>, "provider" | "id" | "api">,
  sessionId: string | undefined
): RoutingReplayScope | undefined {
  if (capture === undefined) return undefined;
  return {
    sessionMatch: capture.sessionId === sessionId,
    modelMatch: sameModel(capture.model, routingModelOf(model)),
  };
}

/**
 * Rebuild the canonical routing header for an auxiliary replay. Returns the
 * exact captured value only for the same source session and physical model;
 * never copies credentials and never infers a value from the session id.
 * Cold/historical requests have no capture and stay undefined.
 */
export function getReplayRoutingHeaders(
  capture: CapturedRoutingHeader | undefined,
  model: Pick<Model<Api>, "provider" | "id" | "api">,
  sessionId: string | undefined
): ProviderHeaders | undefined {
  if (capture === undefined) return undefined;
  if (capture.value.length === 0) return undefined;
  if (capture.sessionId !== sessionId) return undefined;
  if (!sameModel(capture.model, routingModelOf(model))) return undefined;
  return { [ROUTING_HEADER]: capture.value };
}

/**
 * Rebuild the routing capture from a prepared snapshot's paired value. The
 * snapshot is scoped to its source session and physical model, so the regular
 * replay checks still apply; a snapshot without the value stays undefined.
 */
export function routingHeaderFromSnapshot(snapshot: {
  conversationId?: string;
  sourceSessionId: string;
  model: LiveRoutingModel;
}): CapturedRoutingHeader | undefined {
  const value = snapshot.conversationId;
  if (typeof value !== "string" || value.length === 0) return undefined;
  return { value, sessionId: snapshot.sourceSessionId, model: snapshot.model };
}
