/**
 * Durable per-block record of the observed allowlisted routing value.
 *
 * The captured `X-NW-Conversation-ID` value is normally RAM-only for the run
 * that observed it, and the prepared-body sidecar that can also pair it expires
 * with its redo grace window. This record keeps the value beside the block's
 * other state so a reload or a new process still replays the provider's
 * prompt-cache namespace.
 *
 * It stores exactly what {@link CapturedRoutingHeader} needs — the value, the
 * source session id, and the physical model scope — plus a version marker, so
 * the regular replay checks still apply. The header dictionary, credentials,
 * and every other header are never persisted, logged, or reported.
 */

import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { canonicalJson } from "../extraction/chunking";
import { isSafePathSegment } from "../extraction/store";
import type { CapturedRoutingHeader, LiveRoutingModel } from "./routing";
import { getLiveBlockDir } from "./store";

/** File name of the per-block routing record. */
export const ROUTING_RECORD_FILENAME = "routing.json";

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

/** Persisted shape; deliberately the smallest replayable capture. */
export interface LiveRoutingRecord {
  version: 1;
  conversation_id: string;
  source_session_id: string;
  model: LiveRoutingModel;
}

/** Typed, content-free failure from the routing record store. */
export class LiveRoutingRecordError extends Error {
  constructor(message: string) {
    super(`live routing record: ${message}`);
    this.name = "LiveRoutingRecordError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/** Structural validation of one routing record. */
export function validateLiveRoutingRecord(value: unknown): string[] {
  if (!isRecord(value)) return ["record must be an object"];
  const errors: string[] = [];
  if (value.version !== 1) errors.push("record version must be 1");
  if (!isNonEmptyString(value.conversation_id)) {
    errors.push("conversation_id must be a non-empty string");
  }
  if (!isNonEmptyString(value.source_session_id)) {
    errors.push("source_session_id must be a non-empty string");
  }
  const model = value.model;
  if (!isRecord(model)) {
    errors.push("model must be an object");
  } else {
    if (!isNonEmptyString(model.provider)) errors.push("model.provider must be a non-empty string");
    if (!isNonEmptyString(model.id)) errors.push("model.id must be a non-empty string");
    if (model.api !== undefined && !isNonEmptyString(model.api)) {
      errors.push("model.api must be a non-empty string when set");
    }
  }
  return errors;
}

/** Absolute path of an block's routing record. */
export function getLiveRoutingRecordPath(sessionId: string, blockId: string): string {
  if (!isSafePathSegment(sessionId)) throw new LiveRoutingRecordError("invalid session id");
  if (!isSafePathSegment(blockId)) throw new LiveRoutingRecordError("invalid block id");
  return join(getLiveBlockDir(sessionId, blockId), ROUTING_RECORD_FILENAME);
}

/**
 * Durably write an block's observed routing value. Atomic (same-directory temp
 * plus rename), owner-only, and a no-op-safe overwrite so a redo can refresh it.
 */
export function writeLiveRoutingRecord(
  sessionId: string,
  blockId: string,
  capture: CapturedRoutingHeader
): void {
  if (!isNonEmptyString(capture.value)) {
    throw new LiveRoutingRecordError("capture has no conversation value");
  }
  const record: LiveRoutingRecord = {
    version: 1,
    conversation_id: capture.value,
    source_session_id: capture.sessionId,
    model: {
      provider: capture.model.provider,
      id: capture.model.id,
      ...(capture.model.api !== undefined ? { api: capture.model.api } : {}),
    },
  };
  const errors = validateLiveRoutingRecord(record);
  if (errors.length > 0) throw new LiveRoutingRecordError(errors.join("; "));
  let path: string;
  try {
    path = getLiveRoutingRecordPath(sessionId, blockId);
  } catch {
    throw new LiveRoutingRecordError("invalid record path");
  }
  const dir = dirname(path);
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    mkdirSync(dir, { recursive: true, mode: DIR_MODE });
    // `mode` only applies on creation; enforce owner-only access for existing dirs.
    chmodSync(dir, DIR_MODE);
    writeFileSync(temp, `${canonicalJson(record)}\n`, { encoding: "utf8", mode: FILE_MODE });
    renameSync(temp, path);
  } catch {
    try {
      rmSync(temp, { force: true });
    } catch {
      // Best-effort temp cleanup only.
    }
    throw new LiveRoutingRecordError("could not write record");
  }
}

/** Result of reading an block's routing record. */
export interface LiveRoutingRecordRead {
  capture?: CapturedRoutingHeader;
  /** Content-free reason an unreadable record was ignored; absent when it is simply gone. */
  warning?: string;
}

/**
 * Read an block's routing record. A missing record is an expected absence; a
 * corrupt or unreadable one fails closed to no capture (with a content-free
 * warning). The value is only ever returned to the replay path.
 */
export function readLiveRoutingRecord(sessionId: string, blockId: string): LiveRoutingRecordRead {
  let path: string;
  try {
    path = getLiveRoutingRecordPath(sessionId, blockId);
  } catch {
    return { warning: "record path is unusable" };
  }
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    return { warning: "record is unreadable" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { warning: "record is malformed" };
  }
  const errors = validateLiveRoutingRecord(parsed);
  if (errors.length > 0) return { warning: "record failed validation" };
  const record = parsed as LiveRoutingRecord;
  return {
    capture: {
      value: record.conversation_id,
      sessionId: record.source_session_id,
      model: { ...record.model },
    },
  };
}
