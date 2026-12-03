/**
 * Validation for extractor-written memory records.
 *
 * Extractors produce local memory records in their own chunk's coordinate
 * space. This module normalizes and validates those records before they are
 * stored or turned into transfer facts: controller-owned fields (tags,
 * chunk_index, mentioned_at, document identity) are rejected so extractors
 * cannot forge them.
 *
 * Bank entity-label validation is intentionally out of scope here; it is
 * applied at the extractor/archive boundary using the fetched bank definitions.
 */

import { MemoryValidationError } from "./errors";
import { deriveTemporal } from "./temporal";
import type { ExtractedMemory, SourceChunk, SourceRef } from "./types";

export { MemoryValidationError } from "./errors";

/** The UTC offset tail of an ISO timestamp ("-04:00", "Z"). */
function offsetFrom(iso: string): string | null {
  const match = /(Z|[+-]\d{2}:\d{2})$/.exec(iso);
  return match ? (match[1] ?? null) : null;
}

const MEMORY_KEYS = new Set([
  "id",
  "what",
  "start",
  "end",
  "where",
  "significance",
  "supporting_items",
  "fact_type",
  "context",
  "source_refs",
  "entities",
  "labels",
  "causal_relations",
]);

const REF_KEYS = new Set(["content_index", "chunk_id"]);
const FACT_TYPES = new Set(["world", "experience"]);

function asObject(value: unknown, path: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new MemoryValidationError("expected an object", path);
  }
  return value as Record<string, unknown>;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function requireChunk(chunks: readonly SourceChunk[], chunkIndex: number): SourceChunk {
  const chunk = chunks[chunkIndex];
  if (!chunk) {
    throw new MemoryValidationError(
      `unknown chunk_index ${chunkIndex}; chunk index must reference a current source chunk`
    );
  }
  return chunk;
}

function assertNonEmptyString(value: unknown, path: string, what: string): asserts value is string {
  if (typeof value !== "string" || value.length === 0) {
    throw new MemoryValidationError(`${what} must be a non-empty string`, path);
  }
}

/**
 * Real text only: upstream silently drops degenerate facts, so accepting them
 * locally would desynchronize local memory accounting from the bank.
 * Mirrors Hindsight `ProcessedFact._is_degenerate_text` (v0.10.3).
 */
function assertRealText(value: unknown, path: string, what: string): asserts value is string {
  assertNonEmptyString(value, path, what);
  if (value.trim().length === 0) {
    throw new MemoryValidationError(`${what} must contain real text, not only whitespace`, path);
  }
  if (isDegenerateText(value)) {
    throw new MemoryValidationError(`${what} must contain real text, not only punctuation`, path);
  }
}

const DEGENERATE_TEXTS = new Set([
  "...",
  "…",
  "-",
  "--",
  "---",
  ".",
  "..",
  "•",
  "·",
  "*",
  "**",
  "***",
  "_,_",
  "_, _, _",
]);
const DEGENERATE_CHARS = new Set(".,;:!?-–—…\"'`´ \t\n\r");

function isDegenerateText(text: string): boolean {
  const stripped = text.trim();
  if (DEGENERATE_TEXTS.has(stripped)) return true;
  const chars = [...stripped];
  if (chars.every((char) => DEGENERATE_CHARS.has(char))) return true;
  return chars.length <= 2 && chars.every((char) => !/[\p{L}\p{N}]/u.test(char));
}

/** Normalize an optional descriptive dimension; empty and stray `N/A` become null (the contract is to send `null` directly). */
function normalizeDimension(value: unknown, path: string, what: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    throw new MemoryValidationError(`${what} must be a string when present`, path);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.toUpperCase() === "N/A") return null;
  return value;
}

/** Whether a source content entry is a thinking block, which is never citable. */
function isThinkingEntry(entry: unknown): boolean {
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return false;
  return (entry as Record<string, unknown>).kind === "thinking";
}

function assertInBounds(chunk: SourceChunk, contentIndex: number, path: string): void {
  if (contentIndex >= chunk.content.length) {
    throw new MemoryValidationError(
      `content_index ${contentIndex} is out of range for chunk ${chunk.chunk_id} ` +
        `(length ${chunk.content.length})`,
      path
    );
  }
  if (isThinkingEntry(chunk.content[contentIndex])) {
    throw new MemoryValidationError(
      `content_index ${contentIndex} is thinking content, which is never citable`,
      path
    );
  }
}

function resolveSourceRef(
  value: unknown,
  chunks: readonly SourceChunk[],
  local: SourceChunk,
  allowedCrossRefs: readonly SourceRef[] | undefined,
  path: string
): SourceRef {
  const ref = asObject(value, path);
  for (const key of Object.keys(ref)) {
    if (!REF_KEYS.has(key)) {
      throw new MemoryValidationError(`unexpected source_ref field "${key}"`, path);
    }
  }
  const contentIndex = ref.content_index;
  if (!isNonNegativeSafeInteger(contentIndex)) {
    throw new MemoryValidationError("content_index must be a non-negative safe integer", path);
  }
  const chunkId = ref.chunk_id;
  if (chunkId === undefined) {
    assertInBounds(local, contentIndex, path);
    return { content_index: contentIndex };
  }
  assertNonEmptyString(chunkId, path, "chunk_id");
  if (chunkId === local.chunk_id) {
    assertInBounds(local, contentIndex, path);
    return { content_index: contentIndex, chunk_id: chunkId };
  }
  const target = chunks.find((chunk) => chunk.chunk_id === chunkId);
  if (!target) {
    throw new MemoryValidationError(
      `unknown cross-chunk reference ${chunkId}; extractors may only cite supplied evidence`,
      path
    );
  }
  assertInBounds(target, contentIndex, path);
  const approved = (allowedCrossRefs ?? []).some(
    (allowedRef) => allowedRef.chunk_id === chunkId && allowedRef.content_index === contentIndex
  );
  if (!approved) {
    throw new MemoryValidationError(
      `unapproved cross-chunk reference ${chunkId} content_index ${contentIndex}`,
      path
    );
  }
  return { content_index: contentIndex, chunk_id: chunkId };
}

/** Structural label validation; bank vocabulary checks happen at the tool boundary. */
function validateLabels(value: unknown, path: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new MemoryValidationError("labels must be an array of names", path);
  }
  return value.map((label, index) => {
    if (typeof label !== "string" || label.length === 0) {
      throw new MemoryValidationError(
        "labels must contain only non-empty strings",
        `${path}[${index}]`
      );
    }
    return label;
  });
}

/** Whether the item is a concrete anchor: a URL with a scheme, an absolute path, or a home-relative path. */
function isAnchor(item: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(item) || item.startsWith("/") || item.startsWith("~/");
}

/**
 * Optional concrete anchors (a URL, an absolute path, or a `~/…` path). Duplicates are
 * dropped; provenance is not checked. They stay out of `hindsight_text`.
 */
function validateSupportingItems(value: unknown, path: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new MemoryValidationError("supporting_items must be an array of strings", path);
  }
  const seen = new Set<string>();
  const items: string[] = [];
  value.forEach((item, index) => {
    if (typeof item !== "string" || item.length === 0) {
      throw new MemoryValidationError(
        "supporting_items must contain only non-empty strings",
        `${path}[${index}]`
      );
    }
    if (!isAnchor(item)) {
      throw new MemoryValidationError(
        "supporting_items entries must be a URL, an absolute path, or a home-relative path",
        `${path}[${index}]`
      );
    }
    if (!seen.has(item)) {
      seen.add(item);
      items.push(item);
    }
  });
  return items;
}

/**
 * Assemble Hindsight's fact-line style from the descriptive dimensions:
 * `what | When: ... | Where: ... | significance`, dropping empty or `N/A`
 * segments. The `When:` segment falls back to the known occurrence date when
 * the model left `when` unset. `where` has no dedicated transfer field, so it
 * reaches Hindsight only through this line. Upstream's `Involving:` slot is
 * never emitted: the `who` dimension is dropped. The model never writes pipes.
 */
export function assembleHindsightText(input: {
  what: string;
  when: string | null;
  where: string | null;
  significance: string | null;
  occurredStart: string | null;
}): string {
  const clean = (value: string | null): string | null => {
    if (!value) return null;
    const trimmed = value.trim();
    return trimmed.length === 0 || trimmed.toUpperCase() === "N/A" ? null : value;
  };
  const parts = [input.what];
  const when = clean(input.when) ?? (input.occurredStart ? input.occurredStart.slice(0, 10) : null);
  if (when) parts.push(`When: ${when}`);
  const where = clean(input.where);
  if (where) parts.push(`Where: ${where}`);
  const significance = clean(input.significance);
  if (significance) parts.push(significance);
  return parts.join(" | ");
}

/**
 * Validate and normalize one extractor memory.
 *
 * @param value raw record from the extractor tool call
 * @param chunks current source chunks in order
 * @param chunkIndex the extractor's own chunk position
 * @param allowedCrossRefs cross-chunk evidence the extractor may cite; any
 *   other non-local `chunk_id` is rejected
 */
export function validateMemory(
  value: unknown,
  chunks: readonly SourceChunk[],
  chunkIndex: number,
  allowedCrossRefs?: readonly SourceRef[]
): ExtractedMemory {
  const local = requireChunk(chunks, chunkIndex);
  const memory = asObject(value, `memory`);
  for (const key of Object.keys(memory)) {
    if (!MEMORY_KEYS.has(key)) {
      throw new MemoryValidationError(
        `unexpected extractor field "${key}"; tags, chunk_index, and similar fields are controller-owned`
      );
    }
  }

  const id = memory.id;
  if (!isPositiveSafeInteger(id)) {
    throw new MemoryValidationError("id must be a positive safe integer", "memory.id");
  }
  assertRealText(memory.what, "memory.what", "what");
  if (typeof memory.fact_type !== "string" || !FACT_TYPES.has(memory.fact_type)) {
    throw new MemoryValidationError("fact_type must be world or experience", "memory.fact_type");
  }
  assertNonEmptyString(memory.context, "memory.context", "context");
  const context = memory.context;

  if (!Array.isArray(memory.source_refs) || memory.source_refs.length === 0) {
    throw new MemoryValidationError(
      "source_refs must be a non-empty array of chunk-local citations",
      "memory.source_refs"
    );
  }
  const sourceRefs = memory.source_refs.map((ref, index) =>
    resolveSourceRef(ref, chunks, local, allowedCrossRefs, `memory.source_refs[${index}]`)
  );
  const citedTimestamps = sourceRefs
    .map((ref) => {
      const chunk = chunks.find(
        (candidate) => candidate.chunk_id === (ref.chunk_id ?? local.chunk_id)
      );
      const entry = chunk?.content[ref.content_index];
      return entry && typeof entry.timestamp === "string" ? entry.timestamp : null;
    })
    .filter((value): value is string => value !== null);
  const latestCited = citedTimestamps.reduce<string | null>(
    (latest, value) => (latest === null || Date.parse(value) > Date.parse(latest) ? value : latest),
    null
  );
  const temporal = deriveTemporal({
    start: memory.start,
    end: memory.end,
    citedTimestamps,
    ...(latestCited
      ? {
          citedAt: latestCited,
          ...(offsetFrom(latestCited) ? { defaultOffset: offsetFrom(latestCited) } : {}),
        }
      : {}),
    path: "memory",
  });
  const occurredStart = temporal.occurred_start;
  const occurredEnd = temporal.occurred_end;
  const when = temporal.when;
  const possible = temporal;

  const where = normalizeDimension(memory.where, "memory.where", "where");
  const significance = normalizeDimension(
    memory.significance,
    "memory.significance",
    "significance"
  );

  if (!Array.isArray(memory.entities)) {
    throw new MemoryValidationError("entities must be an array of names", "memory.entities");
  }
  const entities = memory.entities.map((entity, index) => {
    if (typeof entity !== "string" || entity.length === 0) {
      throw new MemoryValidationError(
        "entities must contain only non-empty strings",
        `memory.entities[${index}]`
      );
    }
    return entity;
  });

  const labels = validateLabels(memory.labels, "memory.labels");
  const supportingItems = validateSupportingItems(
    memory.supporting_items,
    "memory.supporting_items"
  );

  if (!Array.isArray(memory.causal_relations)) {
    throw new MemoryValidationError("causal_relations must be an array", "memory.causal_relations");
  }
  const causalRelations = memory.causal_relations.map((relation, index) => {
    const path = `memory.causal_relations[${index}]`;
    const relationObject = asObject(relation, path);
    for (const key of Object.keys(relationObject)) {
      if (key !== "target_memory_id") {
        throw new MemoryValidationError(
          `unexpected causal_relations field "${key}"; relations carry only target_memory_id`,
          path
        );
      }
    }
    const target = relationObject.target_memory_id;
    if (!isPositiveSafeInteger(target)) {
      throw new MemoryValidationError("target_memory_id must be a positive safe integer", path);
    }
    if (target === id) {
      throw new MemoryValidationError("a memory cannot cause itself", path);
    }
    return { target_memory_id: target };
  });

  return {
    id,
    what: memory.what,
    when,
    where,
    significance,
    hindsight_text: assembleHindsightText({
      what: memory.what,
      when,
      where,
      significance,
      occurredStart,
    }),
    supporting_items: supportingItems,
    fact_type: memory.fact_type as ExtractedMemory["fact_type"],
    context,
    source_refs: sourceRefs,
    start: temporal.start,
    end: temporal.end,
    occurred_start: occurredStart,
    occurred_end: occurredEnd,
    possible_earliest: possible.possible_earliest,
    possible_latest: possible.possible_latest,
    entities,
    labels,
    causal_relations: causalRelations,
  };
}

/**
 * Validate an extractor's complete memory set: unique positive IDs and causal
 * targets that resolve within the same set (no dangling or self links).
 */
export function validateMemorySet(
  memories: unknown,
  chunks: readonly SourceChunk[],
  chunkIndex: number,
  allowedCrossRefs?: readonly SourceRef[]
): ExtractedMemory[] {
  if (!Array.isArray(memories)) {
    throw new MemoryValidationError("memories must be an array");
  }
  const validated: ExtractedMemory[] = [];
  const ids = new Set<number>();
  for (let index = 0; index < memories.length; index += 1) {
    const memory = validateMemory(memories[index], chunks, chunkIndex, allowedCrossRefs);
    if (ids.has(memory.id)) {
      throw new MemoryValidationError(
        `duplicate memory id ${memory.id}; ids must be unique within an extractor`,
        `memories[${index}].id`
      );
    }
    ids.add(memory.id);
    validated.push(memory);
  }
  for (let index = 0; index < validated.length; index += 1) {
    const memory = validated[index] as ExtractedMemory;
    for (const relation of memory.causal_relations) {
      if (!ids.has(relation.target_memory_id)) {
        throw new MemoryValidationError(
          `causal target ${relation.target_memory_id} does not exist in this memory set`,
          `memories[${index}].causal_relations`
        );
      }
    }
  }
  return validated;
}
