/**
 * Content-free facts about outgoing live-extraction provider bodies.
 *
 * A cache miss can mean three different things: the prompt-cache routing header
 * was lost, the provider reported no cache accounting, or the prefix really was
 * evicted. This module records only what separates those cases — the item-array
 * digest (`messagesSha256`), the body size, and the cache-routing flags. Raw
 * prompt text is never logged or persisted here, only the item array is hashed,
 * and header/routing values are never hashed.
 */

import { createHash } from "node:crypto";
import type { ExtractionUsageWireDebug } from "../extraction-usage";

/** Outgoing-body facts for one request; persisted in `usage.json`. */
export type LiveWireDebug = ExtractionUsageWireDebug;

/** Where a replayed routing header came from; `none` means nothing was sent. */
export type LiveRoutingHeaderSource = ExtractionUsageWireDebug["routingHeaderSource"];

/** Body keys holding the model-visible item array, in serializer order. */
const WIRE_ITEM_KEYS = ["messages", "input", "contents"] as const;

/** Digest facts the payload hook adds to a request's wire debug. */
export interface LiveWireBodyFacts {
  /** sha256 (hex) of the serialized item array only, when the body has one. */
  messagesSha256?: string;
  /** UTF-8 byte length of the serialized outgoing body. */
  bodyBytes: number;
  /** Whether the body carries a provider prompt-cache key. */
  promptCacheKey: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Measure one final provider body: the item array's digest, the body's byte
 * length, and prompt-cache-key presence. The body is only read, never changed.
 */
export function wireBodyFacts(payload: unknown): LiveWireBodyFacts {
  const facts: LiveWireBodyFacts = { bodyBytes: 0, promptCacheKey: false };
  if (!isRecord(payload)) return facts;
  facts.bodyBytes = Buffer.byteLength(JSON.stringify(payload) ?? "", "utf8");
  const cacheKey = payload.prompt_cache_key;
  facts.promptCacheKey =
    (typeof cacheKey === "string" && cacheKey.length > 0) || typeof cacheKey === "number";
  for (const name of WIRE_ITEM_KEYS) {
    const items = payload[name];
    if (!Array.isArray(items)) continue;
    facts.messagesSha256 = createHash("sha256")
      .update(JSON.stringify(items) ?? "")
      .digest("hex");
    break;
  }
  return facts;
}
