/**
 * Durable live-extraction block descriptor.
 *
 * The descriptor is the frozen, JSON-safe identity and provenance of one queued
 * settled-range extraction block. It records *where* the source lives and the
 * request settings needed to reconstruct the clone-like input, but never the
 * whole model context and never credentials. The caller freezes the public
 * context in RAM and passes only the safe projection recorded here.
 *
 * Security: {@link findUnsafeMetadataKeys} rejects credential/header snapshots
 * (`apiKey`, `authorization`, `headers`, tokens, cookies, ...) anywhere in the
 * descriptor's own fields or its request metadata, and
 * {@link assertValidLiveBlockDescriptor} fails closed.
 */

import { validateLiveSourceChunk } from "./source";
import type { LiveSourceChunk } from "./types";

/** Extraction method name for this pipeline. */
export const LIVE_EXTRACTION_METHOD = "main-agent-live" as const;
export type LiveExtractionMethod = typeof LIVE_EXTRACTION_METHOD;

/** JSON-safe scalar/array/object values. */
export type SafeJsonValue =
  | string
  | number
  | boolean
  | null
  | SafeJsonValue[]
  | { [key: string]: SafeJsonValue };

/** A JSON-safe object with no functions, undefined, bigint, or credentials. */
export type SafeJsonRecord = { [key: string]: SafeJsonValue };

/**
 * Frozen request metadata. Only the safe projection of the model/provider/api,
 * thinking/system/tool state, request options, and projection is persisted.
 * `runtime_projection` is the generic extension point the parent can augment.
 */
export interface LiveRequestMetadata {
  /** Model id used for the extraction request. */
  model: string;
  /** Provider id (e.g. `openai`, `vllm`). */
  provider: string;
  /** Provider API surface, when known. */
  api?: string;
  thinking?: SafeJsonValue;
  system?: SafeJsonValue;
  tool_state?: SafeJsonValue;
  request_options?: SafeJsonRecord;
  /** Safe runtime projection summary, never the entire model context. */
  projection?: SafeJsonRecord;
  /** Parent-owned extension point for additional safe runtime metadata. */
  runtime_projection?: SafeJsonRecord;
}

/** Durable identity/provenance of one queued live-extraction block. */
export interface LiveBlockDescriptor {
  method: LiveExtractionMethod;
  /** Source session whose memories the block produces. */
  session_id: string;
  /** Absolute path of the source session file used for recovery checks. */
  source_session_file: string;
  block_id: string;
  /** Live extraction that owns this block; assigned by the store on enqueue. */
  extraction_id: string;
  /** Initiating user-message entry id. */
  start_entry_id: string;
  /** `agent_settled` boundary entry id. */
  end_entry_id: string;
  /** Model-invisible UI anchor entry id reserved at settlement. */
  current_anchor_entry_id: string;
  /** Explicit eligible native entry ids for the frozen range, in order. */
  native_entry_ids: string[];
  cwd: string;
  bank_id: string;
  /**
   * SHA-256 identity of the authoritative source chunk stored beside the block.
   * The descriptor never duplicates the conversation itself.
   */
  source_chunk_id?: string;
  /** Input-only chunk passed to `enqueueLiveBlock`; never persisted. */
  source_chunk?: LiveSourceChunk;
  request: LiveRequestMetadata;
  created_at: string;
  /**
   * True only after a usable prepared-body sidecar was durably written for this
   * block. Absent means no exact body is available and the block reconstructs its
   * prefix from the source session. Never a substitute for the source guards.
   */
  prepared_snapshot?: true;
}

/** Minimal session view needed to verify a descriptor's source still exists. */
export interface DescriptorSessionView {
  headerId: string;
  entryIds: ReadonlySet<string>;
}

export type LiveDescriptorErrorCode = "invalid-argument" | "corrupt";

/** Typed failure from live descriptor validation. */
export class LiveDescriptorError extends Error {
  readonly code: LiveDescriptorErrorCode;

  constructor(code: LiveDescriptorErrorCode, message: string) {
    super(message);
    this.name = "LiveDescriptorError";
    this.code = code;
  }
}

const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const SHA256_RE = /^sha256:[0-9a-f]{64}$/;
// Path-safe local (or legacy UTC, `Z`) ISO stamp plus a unique suffix.
const EXTRACTION_ID_RE =
  /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}-[0-9]{2}-[0-9]{2}\.[0-9]{3}Z?-[A-Za-z0-9._-]+$/;

function isSafeSegment(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value !== "." &&
    value !== ".." &&
    SAFE_SEGMENT_RE.test(value)
  );
}

/**
 * Normalized credential/header keys that must never be persisted. Matching is
 * case-insensitive and ignores `_`/`-` so `apiKey`, `api_key`, and `API-KEY`
 * are all rejected.
 */
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
  "apikey",
  "authorization",
  "headers",
  "token",
  "authtoken",
  "bearertoken",
  "accesstoken",
  "refreshtoken",
  "secret",
  "clientsecret",
  "password",
  "credential",
  "credentials",
  "cookie",
  "setcookie",
]);

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[_-]/g, "");
}

/** Recursively find credential/header keys in a JSON-ish value. */
export function findUnsafeMetadataKeys(value: unknown, path = ""): string[] {
  const found: string[] = [];
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      found.push(...findUnsafeMetadataKeys(item, `${path}[${index}]`));
    });
    return found;
  }
  if (value === null || typeof value !== "object") return found;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const childPath = path ? `${path}.${key}` : key;
    if (FORBIDDEN_KEYS.has(normalizeKey(key))) {
      found.push(childPath);
      continue;
    }
    found.push(...findUnsafeMetadataKeys(child, childPath));
  }
  return found;
}

function isJsonSafe(value: unknown): boolean {
  if (value === null) return true;
  switch (typeof value) {
    case "string":
    case "boolean":
      return true;
    case "number":
      return Number.isFinite(value);
    case "object": {
      if (Array.isArray(value)) return value.every((item) => isJsonSafe(item));
      return Object.values(value as Record<string, unknown>).every((item) => isJsonSafe(item));
    }
    default:
      return false;
  }
}

/** Validate the safe frozen request metadata. */
export function validateLiveRequestMetadata(request: unknown): string[] {
  const errors: string[] = [];
  if (request === null || typeof request !== "object" || Array.isArray(request)) {
    return ["request must be an object"];
  }
  const record = request as Record<string, unknown>;
  if (typeof record.model !== "string" || record.model.length === 0) {
    errors.push("request.model must be a non-empty string");
  }
  if (typeof record.provider !== "string" || record.provider.length === 0) {
    errors.push("request.provider must be a non-empty string");
  }
  if (record.api !== undefined && (typeof record.api !== "string" || record.api.length === 0)) {
    errors.push("request.api must be a non-empty string when set");
  }
  if (!isJsonSafe(request)) {
    errors.push("request metadata must be JSON-safe");
  }
  for (const unsafe of findUnsafeMetadataKeys(request)) {
    errors.push(`request metadata must not contain credential/header key ${unsafe}`);
  }
  return errors;
}

/** Structural validation of a durable live block descriptor. */
export function validateLiveBlockDescriptor(descriptor: unknown): string[] {
  const errors: string[] = [];
  if (descriptor === null || typeof descriptor !== "object" || Array.isArray(descriptor)) {
    return ["descriptor must be an object"];
  }
  const record = descriptor as Record<string, unknown>;
  if (record.method !== LIVE_EXTRACTION_METHOD) {
    errors.push(`descriptor.method must be ${LIVE_EXTRACTION_METHOD}`);
  }
  if (!isSafeSegment(record.session_id)) {
    errors.push("descriptor.session_id must be a path-safe identifier");
  }
  if (typeof record.source_session_file !== "string" || record.source_session_file.length === 0) {
    errors.push("descriptor.source_session_file must be a non-empty path");
  }
  if (!isSafeSegment(record.block_id)) {
    errors.push("descriptor.block_id must be a path-safe identifier");
  }
  if (typeof record.extraction_id !== "string" || !EXTRACTION_ID_RE.test(record.extraction_id)) {
    errors.push("descriptor.extraction_id must be a valid extraction id");
  }
  for (const key of ["start_entry_id", "end_entry_id", "current_anchor_entry_id"] as const) {
    if (typeof record[key] !== "string" || (record[key] as string).length === 0) {
      errors.push(`descriptor.${key} must be a non-empty entry id`);
    }
  }
  const nativeEntryIds = record.native_entry_ids;
  if (!Array.isArray(nativeEntryIds) || nativeEntryIds.length === 0) {
    errors.push("descriptor.native_entry_ids must be a non-empty array");
  } else {
    const seen = new Set<string>();
    nativeEntryIds.forEach((id, index) => {
      if (typeof id !== "string" || id.length === 0) {
        errors.push(`descriptor.native_entry_ids[${index}] must be a non-empty string`);
      } else if (seen.has(id)) {
        errors.push(`descriptor.native_entry_ids[${index}] ${id} is duplicated`);
      } else {
        seen.add(id);
      }
    });
    for (const key of ["start_entry_id", "end_entry_id"] as const) {
      const id = record[key];
      if (typeof id === "string" && id.length > 0 && !seen.has(id)) {
        errors.push(`descriptor.${key} must be one of native_entry_ids`);
      }
    }
  }
  if (typeof record.cwd !== "string" || record.cwd.length === 0) {
    errors.push("descriptor.cwd must be a non-empty path");
  }
  if (typeof record.bank_id !== "string" || record.bank_id.length === 0) {
    errors.push("descriptor.bank_id must be a non-empty string");
  }
  if (typeof record.created_at !== "string" || record.created_at.length === 0) {
    errors.push("descriptor.created_at must be a non-empty timestamp");
  }
  if (record.prepared_snapshot !== undefined && record.prepared_snapshot !== true) {
    errors.push("descriptor.prepared_snapshot must be true when set");
  }
  if (record.source_chunk === undefined && record.source_chunk_id === undefined) {
    errors.push("descriptor.source_chunk_id is required");
  }
  if (
    record.source_chunk_id !== undefined &&
    (typeof record.source_chunk_id !== "string" || !SHA256_RE.test(record.source_chunk_id))
  ) {
    errors.push("descriptor.source_chunk_id must be sha256:<64 hex>");
  }
  if (record.source_chunk !== undefined) {
    if (record.source_chunk === null || typeof record.source_chunk !== "object") {
      errors.push("descriptor.source_chunk must be an object when set");
    } else {
      const chunk = record.source_chunk as LiveSourceChunk;
      errors.push(...validateLiveSourceChunk(chunk).map((error) => `source_chunk: ${error}`));
      if (typeof record.source_chunk_id === "string" && record.source_chunk_id !== chunk.chunk_id) {
        errors.push("descriptor.source_chunk_id must match source_chunk.chunk_id");
      }
    }
  }
  errors.push(...validateLiveRequestMetadata(record.request));
  // Credentials must not hide on the wrapper either, where the persisted
  // descriptor would write them. The request subtree is checked above, and the
  // input-only source chunk (arbitrary conversation content) is never persisted.
  for (const [key, value] of Object.entries(record)) {
    if (key === "request" || key === "source_chunk") continue;
    for (const unsafe of findUnsafeMetadataKeys({ [key]: value })) {
      errors.push(`descriptor metadata must not contain credential/header key ${unsafe}`);
    }
  }
  if (!isJsonSafe(descriptor)) {
    errors.push("descriptor must be JSON-safe");
  }
  return errors;
}

/** Throw if a descriptor is invalid. */
export function assertValidLiveBlockDescriptor(descriptor: unknown): void {
  const errors = validateLiveBlockDescriptor(descriptor);
  if (errors.length > 0) {
    throw new LiveDescriptorError("corrupt", `invalid live block descriptor: ${errors.join("; ")}`);
  }
}

/**
 * Verify a descriptor against the recovered source session: the header id must
 * match and every boundary/native entry id must still exist. A missing source
 * is an actionable recovery blocker, never permission to extract only the tail.
 */
export function validateDescriptorAgainstSession(
  descriptor: LiveBlockDescriptor,
  session: DescriptorSessionView
): string[] {
  const errors: string[] = [];
  if (descriptor.session_id !== session.headerId) {
    errors.push(
      `descriptor.session_id ${descriptor.session_id} does not match source header ${session.headerId}`
    );
  }
  for (const id of descriptor.native_entry_ids) {
    if (!session.entryIds.has(id)) {
      errors.push(`descriptor boundary entry ${id} is missing from the source session`);
    }
  }
  for (const key of ["start_entry_id", "end_entry_id", "current_anchor_entry_id"] as const) {
    const id = descriptor[key];
    if (!session.entryIds.has(id)) {
      errors.push(`descriptor.${key} ${id} is missing from the source session`);
    }
  }
  return errors;
}
