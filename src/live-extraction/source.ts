/**
 * Live-extraction source construction and validation.
 *
 * A live chunk is exactly one settled source range (initiating user message
 * through `agent_settled`). It carries the conversation as the agent saw it:
 * one entry per user/assistant text block, tool call, tool result, or thinking
 * block. The `retainContent` and `toolFilter` settings do not apply; only the
 * configured `strip` fields are honored. Tool calls and results stay separate
 * entries, and no call data is copied onto results.
 *
 * Entries follow the shared contract `{index, id, kind, timestamp, text}` and
 * citations `{chunk_id, content_index}` index them. `entry_ids`/`timestamps`
 * stay aligned with `content` for controller-owned provenance. Thinking is a
 * kind so consumers can refuse to cite it; source validation does not.
 *
 * The chunk identity covers the canonical content, native entry ids,
 * timestamps, and optional boundary id, so two identical turns cannot collide.
 * Callers must therefore use {@link assertValidLiveSourceChunk}.
 */

import { createHash } from "node:crypto";
import type { HindsightConfig, RetainContent } from "../config";
import type { SessionEntry } from "../document";
import { canonicalJson } from "../extraction/chunking";
import type { ExtractionSourceEntry, SourceOrigin } from "../extraction/types";
import { prepareEntry } from "../prepare";
import { sourceEntriesAfterBoundary } from "../source-boundary";
import type { LiveSourceChunk } from "./types";

/** Retention/strip/tool-filter settings needed to prepare a live source chunk. */
export type LiveSourceConfig = Pick<HindsightConfig, "retainContent" | "strip" | "toolFilter">;

/** Content kinds carried by a live source entry. */
export type LiveSourceEntryKind = "user" | "thinking" | "assistant" | "tool-call" | "tool-result";

/** One labeled source entry; `index` is its `content_index` in the chunk. */
export interface LiveSourceEntry {
  index: number;
  id: string;
  kind: LiveSourceEntryKind;
  timestamp: string | null;
  text: string;
}

/** A live chunk plus its optional settled boundary id. */
export type LiveSourceChunkData = LiveSourceChunk;

/** Inputs for {@link prepareLiveSourceChunk}. */
export interface PrepareLiveSourceChunkOptions {
  /**
   * Full raw active branch, in source order. Every `entryIds` entry is looked up
   * here, so the caller must supply the branch the range was frozen against.
   */
  entries: SessionEntry[];
  /** Explicit eligible native entry ids for the frozen settled range, in order. */
  entryIds: readonly string[];
  config: LiveSourceConfig;
  /** Optional settled boundary identity salted into the chunk hash. */
  boundaryId?: string;
  /**
   * Full physical session-file entries (all branches), when available. The
   * file-wide source boundary is applied across every branch, so an off-branch
   * marker still excludes earlier source. Omitted callers keep the range-only
   * behavior.
   */
  fullFileEntries?: readonly SessionEntry[];
}

/** Content retained for live source: everything the model saw, no filtering. */
const LIVE_SOURCE_CONTENT: RetainContent = {
  assistant: ["text", "thinking", "toolCall"],
  user: ["text"],
  toolResult: ["text"],
};

/**
 * Whether an entry is a conversational turn that can carry source content.
 * Background execution records and other non-turns are never citable and never
 * end a run.
 */
export function isCitableSourceEntry(entry: {
  type: string;
  message?: { role?: unknown } | undefined;
}): boolean {
  const message = entry.message;
  return entry.type === "message" && message !== undefined && ROLE_KIND.has(String(message.role));
}

/** Role to entry kind; own keys only, so Object.prototype names never match. */
const ROLE_KIND: ReadonlyMap<string, LiveSourceEntryKind> = new Map([
  ["user", "user"],
  ["assistant", "assistant"],
  ["toolResult", "tool-result"],
]);

/**
 * Intersect candidate entry ids with the source physically after the last
 * file-wide boundary, preserving candidate order. Throws when any native
 * boundary marker is invalid so ineligible source is never silently extracted.
 */
export function sourceEntryIdsAfterBoundary<
  T extends { type: string; customType?: string; data?: unknown; id: string },
>(fullFileEntries: readonly T[], entryIds: readonly string[]): string[] {
  const eligible = new Set<string>();
  for (const entry of sourceEntriesAfterBoundary(fullFileEntries)) eligible.add(entry.id);
  return entryIds.filter((id) => eligible.has(id));
}

/** Identity fields hashed into a live chunk id. */
export interface LiveSourceIdentity {
  content: readonly ExtractionSourceEntry[];
  entry_ids: readonly string[];
  timestamps: ReadonlyArray<string | null>;
  boundary_id?: string;
}

export type LiveSourceErrorCode = "invalid-argument" | "not-found" | "corrupt" | "hash-mismatch";

/** Typed failure from live source construction/validation. */
export class LiveSourceError extends Error {
  readonly code: LiveSourceErrorCode;

  constructor(code: LiveSourceErrorCode, message: string) {
    super(message);
    this.name = "LiveSourceError";
    this.code = code;
  }
}

const SHA256_RE = /^sha256:[0-9a-f]{64}$/;

const LIVE_ENTRY_KINDS: ReadonlySet<string> = new Set<LiveSourceEntryKind>([
  "user",
  "thinking",
  "assistant",
  "tool-call",
  "tool-result",
]);

/** Deterministic `sha256:<hex>` identity for a live source chunk. */
export function hashLiveSourceChunk(identity: LiveSourceIdentity): string {
  const payload: Record<string, unknown> = {
    content: identity.content,
    entry_ids: identity.entry_ids,
    timestamps: identity.timestamps,
  };
  if (identity.boundary_id !== undefined) payload.boundary_id = identity.boundary_id;
  return `sha256:${createHash("sha256").update(canonicalJson(payload), "utf8").digest("hex")}`;
}

/** Render one tool call as `name(arguments)` for its source entry. */
function toolCallText(block: Record<string, unknown>): string {
  const name = typeof block.name === "string" && block.name.length > 0 ? block.name : "tool";
  let args: string;
  try {
    args = JSON.stringify(block.arguments ?? {}) ?? "{}";
  } catch {
    args = "{}";
  }
  return `${name}(${args})`;
}

interface ContentBlock {
  kind: LiveSourceEntryKind;
  text: string;
}

/**
 * Expand one prepared message into its content entries, in block order. Text
 * blocks take the message's kind; assistant thinking and tool calls keep their
 * own kinds. Non-text blocks are dropped.
 */
function messageContentEntries(message: Record<string, unknown>): ContentBlock[] {
  const kind = ROLE_KIND.get(String(message.role));
  if (!kind) return [];
  const content = message.content;
  const entries: ContentBlock[] = [];
  if (typeof content === "string") {
    if (content.length > 0) entries.push({ kind, text: content });
    return entries;
  }
  if (!Array.isArray(content)) return entries;
  for (const raw of content) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) continue;
    const block = raw as Record<string, unknown>;
    if (block.type === "text") {
      if (typeof block.text === "string" && block.text.length > 0) {
        entries.push({ kind, text: block.text });
      }
    } else if (kind === "assistant" && block.type === "thinking") {
      if (typeof block.thinking === "string" && block.thinking.length > 0) {
        entries.push({ kind: "thinking", text: block.thinking });
      }
    } else if (kind === "assistant" && block.type === "toolCall") {
      entries.push({ kind: "tool-call", text: toolCallText(block) });
    }
  }
  return entries;
}

/**
 * Build the immutable exact source for one frozen settled range.
 *
 * `entryIds` selects the eligible native entries from `entries`; each message
 * then expands into its content entries. The full `entries` array is only used
 * for lookup. New tree navigation never makes an ancestor eligible by itself:
 * the caller must choose a new range. When `fullFileEntries` is supplied, the
 * file-wide boundary is applied first, so excluded messages can never become
 * citable chunk entry ids.
 */
export function prepareLiveSourceChunk(
  options: PrepareLiveSourceChunkOptions
): LiveSourceChunkData {
  const { entries, entryIds, config } = options;
  if (!Array.isArray(entries)) {
    throw new LiveSourceError("invalid-argument", "entries must be an array");
  }
  if (!Array.isArray(entryIds)) {
    throw new LiveSourceError("invalid-argument", "entryIds must be an array");
  }

  const byId = new Map<string, SessionEntry>();
  for (const entry of entries) {
    if (!entry || typeof entry.id !== "string" || entry.id.length === 0) {
      throw new LiveSourceError("invalid-argument", "every entry must have a non-empty id");
    }
    if (byId.has(entry.id)) {
      throw new LiveSourceError("invalid-argument", `duplicate entry id ${entry.id}`);
    }
    byId.set(entry.id, entry);
  }

  const seen = new Set<string>();
  for (const id of entryIds) {
    if (typeof id !== "string" || id.length === 0) {
      throw new LiveSourceError("invalid-argument", "entryIds must contain non-empty strings");
    }
    if (seen.has(id)) {
      throw new LiveSourceError("invalid-argument", `duplicate entry id ${id} in entryIds`);
    }
    seen.add(id);
  }

  // A file-wide boundary can only remove earlier candidates, never re-add them.
  const selectedIds = options.fullFileEntries
    ? sourceEntryIdsAfterBoundary(options.fullFileEntries, entryIds)
    : entryIds;

  const range: SessionEntry[] = [];
  for (const id of selectedIds) {
    const entry = byId.get(id);
    if (!entry) {
      throw new LiveSourceError(
        "not-found",
        `entry ${id} is not present on the supplied active branch`
      );
    }
    range.push(entry);
  }

  const content: LiveSourceEntry[] = [];
  const chunkEntryIds: string[] = [];
  const timestamps: Array<string | null> = [];
  const sourceUnits: SourceOrigin[] = [];

  for (const entry of range) {
    // An unsupported role is never source; skipping it here also keeps the
    // shared prepare layer from seeing a role it does not model.
    if (!isCitableSourceEntry(entry)) continue;
    // Strip is honored through the shared prepare helper; retainContent and
    // toolFilter are deliberately fixed so live source keeps every block.
    const prepared = prepareEntry(entry as unknown as Record<string, unknown>, {
      retainContent: LIVE_SOURCE_CONTENT,
      strip: config.strip,
      toolFilter: {},
    });
    const message = prepared.message;
    if (message === null || typeof message !== "object" || Array.isArray(message)) continue;
    const timestamp =
      typeof entry.timestamp === "string" && entry.timestamp.length > 0 ? entry.timestamp : null;
    for (const block of messageContentEntries(message as Record<string, unknown>)) {
      const index = content.length;
      content.push({ index, id: entry.id, kind: block.kind, timestamp, text: block.text });
      chunkEntryIds.push(entry.id);
      timestamps.push(timestamp);
      sourceUnits.push({ message_index: index });
    }
  }

  const identity: LiveSourceIdentity = {
    content: content as unknown as ExtractionSourceEntry[],
    entry_ids: chunkEntryIds,
    timestamps,
  };
  if (options.boundaryId !== undefined) identity.boundary_id = options.boundaryId;

  const chunk: LiveSourceChunkData = {
    chunk_id: hashLiveSourceChunk(identity),
    content: content as unknown as ExtractionSourceEntry[],
    source_units: sourceUnits,
    entry_ids: chunkEntryIds,
    timestamps,
  };
  if (options.boundaryId !== undefined) chunk.boundary_id = options.boundaryId;

  assertValidLiveSourceChunk(chunk);
  return chunk;
}

/**
 * Structural validation of a live source chunk: complete identity recompute and
 * entry/time/source alignment. Forged or truncated chunks fail closed.
 */
export function validateLiveSourceChunk(chunk: LiveSourceChunk | LiveSourceChunkData): string[] {
  const errors: string[] = [];
  const record = chunk as unknown as Record<string, unknown>;
  if (typeof chunk.chunk_id !== "string" || !SHA256_RE.test(chunk.chunk_id)) {
    errors.push("chunk_id must be sha256:<64 hex>");
  }
  const content = record.content;
  const entryIds = record.entry_ids;
  const timestamps = record.timestamps;
  const units = record.source_units;
  if (!Array.isArray(content)) {
    errors.push("content must be an array");
    return errors;
  }
  if (!Array.isArray(entryIds)) {
    errors.push("entry_ids must be an array");
    return errors;
  }
  if (!Array.isArray(timestamps)) {
    errors.push("timestamps must be an array");
    return errors;
  }
  if (!Array.isArray(units)) {
    errors.push("source_units must be an array");
    return errors;
  }
  if (content.length !== entryIds.length) {
    errors.push(`content (${content.length}) and entry_ids (${entryIds.length}) must align`);
  }
  if (content.length !== timestamps.length) {
    errors.push(`content (${content.length}) and timestamps (${timestamps.length}) must align`);
  }
  if (content.length !== units.length) {
    errors.push(`content (${content.length}) and source_units (${units.length}) must align`);
  }

  entryIds.forEach((id, index) => {
    if (typeof id !== "string" || id.length === 0) {
      errors.push(`entry_ids[${index}] must be a non-empty string`);
    }
  });
  // Content must agree with the controller-owned provenance it is hashed with,
  // so an internally inconsistent body cannot pass by recomputing its hash.
  content.forEach((entry, index) => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      errors.push(`content[${index}] must be an object`);
      return;
    }
    const record = entry as Record<string, unknown>;
    if (record.index !== index) {
      errors.push(`content[${index}].index must be ${index}`);
    }
    if (typeof record.kind !== "string" || !LIVE_ENTRY_KINDS.has(record.kind)) {
      errors.push(`content[${index}].kind must be a live source kind`);
    }
    if (typeof record.text !== "string") {
      errors.push(`content[${index}].text must be a string`);
    }
    if (typeof record.id !== "string" || record.id.length === 0) {
      errors.push(`content[${index}].id must be a non-empty string`);
    } else if (typeof entryIds[index] === "string" && record.id !== entryIds[index]) {
      errors.push(`content[${index}].id must match entry_ids[${index}]`);
    }
    if (record.timestamp !== timestamps[index]) {
      errors.push(`content[${index}].timestamp must match timestamps[${index}]`);
    }
  });
  timestamps.forEach((timestamp, index) => {
    if (timestamp !== null && typeof timestamp !== "string") {
      errors.push(`timestamps[${index}] must be a string or null`);
    }
  });
  units.forEach((unit, index) => {
    if (unit === null || typeof unit !== "object" || Array.isArray(unit)) {
      errors.push(`source_units[${index}] must be an object`);
      return;
    }
    const unitRecord = unit as Record<string, unknown>;
    if (
      !Number.isSafeInteger(unitRecord.message_index) ||
      (unitRecord.message_index as number) < 0
    ) {
      errors.push(`source_units[${index}].message_index must be a non-negative integer`);
    } else if (unitRecord.message_index !== index) {
      errors.push(`source_units[${index}].message_index must be its content index ${index}`);
    }
    if (unitRecord.fragment !== undefined) {
      errors.push(`source_units[${index}].fragment is not used by live extraction`);
    }
  });

  const boundaryId = record.boundary_id;
  if (boundaryId !== undefined && (typeof boundaryId !== "string" || boundaryId.length === 0)) {
    errors.push("boundary_id must be a non-empty string when set");
  }

  if (typeof chunk.chunk_id === "string" && SHA256_RE.test(chunk.chunk_id)) {
    const identity: LiveSourceIdentity = {
      content: content as ExtractionSourceEntry[],
      entry_ids: entryIds as string[],
      timestamps: timestamps as Array<string | null>,
    };
    if (typeof boundaryId === "string" && boundaryId.length > 0) {
      identity.boundary_id = boundaryId;
    }
    const actual = hashLiveSourceChunk(identity);
    if (actual !== chunk.chunk_id) {
      errors.push(`chunk_id ${chunk.chunk_id} does not match recomputed ${actual}`);
    }
  }
  return errors;
}

/** Throw if a live source chunk is invalid; optionally bind to an expected id. */
export function assertValidLiveSourceChunk(
  chunk: LiveSourceChunk | LiveSourceChunkData,
  expectedChunkId?: string
): void {
  const errors = validateLiveSourceChunk(chunk);
  if (errors.length > 0) {
    throw new LiveSourceError("corrupt", `invalid live source chunk: ${errors.join("; ")}`);
  }
  if (expectedChunkId !== undefined && expectedChunkId !== chunk.chunk_id) {
    throw new LiveSourceError(
      "hash-mismatch",
      `chunk_id ${chunk.chunk_id} does not match expected ${expectedChunkId}`
    );
  }
}

/** Map of chunk id to content length, for validating citation references. */
export function liveSourceContentLengths(chunks: readonly LiveSourceChunk[]): Map<string, number> {
  const lengths = new Map<string, number>();
  for (const chunk of chunks) lengths.set(chunk.chunk_id, chunk.content.length);
  return lengths;
}

/** Validate one `{chunk_id, content_index}` citation against covered chunks. */
export function validateLiveSourceRef(
  ref: unknown,
  lengths: ReadonlyMap<string, number>
): string[] {
  if (ref === null || typeof ref !== "object" || Array.isArray(ref)) {
    return ["source ref must be an object"];
  }
  const record = ref as Record<string, unknown>;
  if (typeof record.chunk_id !== "string" || !SHA256_RE.test(record.chunk_id)) {
    return ["source ref chunk_id must be sha256:<64 hex>"];
  }
  const length = lengths.get(record.chunk_id);
  if (length === undefined) {
    return [`source ref chunk_id ${record.chunk_id} is not a covered chunk`];
  }
  if (
    !Number.isSafeInteger(record.content_index) ||
    (record.content_index as number) < 0 ||
    (record.content_index as number) >= length
  ) {
    return [`source ref content_index is out of range for ${record.chunk_id}`];
  }
  return [];
}

/** Validate many citation references; returns all errors. */
export function validateLiveSourceRefs(
  refs: unknown,
  lengths: ReadonlyMap<string, number>
): string[] {
  if (!Array.isArray(refs)) return ["source refs must be an array"];
  const errors: string[] = [];
  refs.forEach((ref, index) => {
    for (const error of validateLiveSourceRef(ref, lengths)) {
      errors.push(`source_refs[${index}]: ${error}`);
    }
  });
  return errors;
}

/* ------------------------------------------------------------------ */
/* entry classification                                                */
/* ------------------------------------------------------------------ */

/** Whether one assistant message is an error-only turn (not a user abort). */
export function isErrorAssistant(message: { role?: unknown; [key: string]: unknown }): boolean {
  if (message.role !== "assistant") return false;
  const stop = message.stopReason;
  // A user abort is not a provider error: its content is real source and is
  // never dropped. It only withholds the settle (see `isUserAbortEntry`).
  if (stop === "aborted") return false;
  const errorish =
    stop === "error" ||
    (typeof message.errorMessage === "string" && message.errorMessage.length > 0);
  if (!errorish) return false;
  // An error-only turn has no narrative or tool progress; any text/tool call
  // means the turn produced content that must not be silently skipped.
  const content = message.content;
  if (content === undefined || content === null) return true;
  if (!Array.isArray(content)) return false;
  return content.every((block) => {
    if (block === null || typeof block !== "object" || Array.isArray(block)) return false;
    const record = block as Record<string, unknown>;
    if (record.type !== "text") return false;
    return typeof record.text !== "string" || record.text.trim().length === 0;
  });
}

/** Whether one entry is an assistant reply that failed with a provider error. */
export function isProviderErrorEntry(entry: SessionEntry): boolean {
  if (entry.type !== "message" || !entry.message) return false;
  return isErrorAssistant(entry.message as { role?: unknown; [key: string]: unknown });
}

/** Whether one entry is an assistant turn the user aborted. */
export function isUserAbortEntry(entry: SessionEntry): boolean {
  if (entry.type !== "message" || !entry.message) return false;
  const message = entry.message as { role?: unknown; stopReason?: unknown };
  return message.role === "assistant" && message.stopReason === "aborted";
}
