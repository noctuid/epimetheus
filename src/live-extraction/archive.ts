/**
 * Live-extraction transfer archive construction.
 *
 * Reuses the shared transfer v1 types, validation, label projection, and
 * serialization, but extends the causal model in two ways the
 * live method requires:
 *
 * - Causal targets may cross turn chunks. Facts are ordered by a deterministic
 *   global topological sort (chunk order, then local id) so every `caused_by`
 *   target precedes its effect, and targets are mapped to global fact indices.
 * - A corrected memory keeps its stable local birth reference (chunk id +
 *   local id), but its transfer fact is attached to the latest cited source
 *   chunk in controller queue order — the correcting turn when the current
 *   turn supplies correction evidence. `mentioned_at` is derived from the
 *   latest cited controller timestamp, including that correction.
 *
 * The archive is a complete replacement: `original_text` is the canonical
 * unsplit source of every covered chunk, and `chunks` are the exact unsplit
 * turn chunks (no fragmentation/repacking).
 */

import type { ObservationScopes } from "../config";
import {
  mergeEntityNames,
  TRANSFER_SCHEMA_VERSION,
  type TransferArchive,
  type TransferArchiveBuildResult,
  type TransferArchiveCausalRelation,
  type TransferArchiveChunk,
  type TransferArchiveFact,
  validateTransferArchive,
} from "../extraction/archive";
import { canonicalSourceJsonl } from "../extraction/chunking";
import {
  classifyEntity,
  type EntityLabelGroup,
  mergeTags,
  projectLabelTags,
} from "../extraction/labels";
import type { ExtractionSourceEntry } from "../extraction/types";
import { formatLiveRef, liveRefKey, orderLiveMemories } from "./memory-model";
import type { LiveMemory, LiveSourceChunk } from "./types";

/**
 * The transfer chunk a fact is attached to: the latest cited source chunk in
 * controller queue order (never occurrence time). New/edited memories must cite
 * the current chunk, so a correction's fact lands on the correcting turn while
 * its stable local reference keeps its birth identity. Falls back to the birth
 * chunk when no citation resolves.
 */
export function primaryChunkIndex(
  memory: LiveMemory,
  chunkIndexByChunkId: ReadonlyMap<string, number>
): number | undefined {
  let latest: number | undefined;
  for (const ref of memory.source_refs) {
    const index = chunkIndexByChunkId.get(ref.chunk_id);
    if (index === undefined) continue;
    if (latest === undefined || index > latest) latest = index;
  }
  if (latest !== undefined) return latest;
  return chunkIndexByChunkId.get(memory.ref.chunk_id);
}

/**
 * Derive `mentioned_at` from the latest controller-owned timestamp among the
 * memory's cited source entries. This is the point the complete fact (or its
 * current correction) became available, never extraction/completion time.
 */
export function liveMentionedAt(
  memory: LiveMemory,
  chunks: readonly LiveSourceChunk[],
  chunkIndexByChunkId: ReadonlyMap<string, number>
): string | null {
  let latest: number | null = null;
  for (const ref of memory.source_refs) {
    const chunkIndex = chunkIndexByChunkId.get(ref.chunk_id);
    if (chunkIndex === undefined) continue;
    const chunk = chunks[chunkIndex];
    if (!chunk) continue;
    const raw = chunk.timestamps[ref.content_index];
    if (typeof raw !== "string") continue;
    const parsed = Date.parse(raw);
    if (Number.isNaN(parsed)) continue;
    if (latest === null || parsed > latest) latest = parsed;
  }
  return latest === null ? null : new Date(latest).toISOString();
}

export interface BuildLiveTransferArchiveOptions {
  /** Stable session document id; session imports keep `documentId === sessionId`. */
  documentId: string;
  /** Every covered source chunk in source order (exact unsplit turns). */
  sourceChunks: readonly LiveSourceChunk[];
  /** Complete active live memory set (already finalized/validated). */
  memories: readonly LiveMemory[];
  /** Effective base routing tags applied to every fact and the document. */
  baseTags?: readonly string[];
  /** Configured forced associations merged into every fact. */
  forcedEntities?: readonly string[];
  /** Current bank label definitions; drives `tag: true` projection only. */
  labelGroups?: readonly EntityLabelGroup[];
  /** Controller-owned observation scopes applied to every fact. */
  observationScopes?: ObservationScopes;
  /** Manifest provenance; defaults to the external-ingestion sentinel. */
  sourceBankId?: string;
}

/**
 * Keep only stored label names the current definitions still accept, so an
 * obsolete label (e.g. a value removed from a top-level enum group) never
 * reaches Hindsight. Validation uses the same classifier as ingestion, so every
 * accepted kind survives: enum values, free text, and map paths (including an
 * open map leaf).
 */
function projectRecognizedLabels(
  labels: readonly string[],
  groups: readonly EntityLabelGroup[]
): string[] {
  if (groups.length === 0) return [];
  const kept: string[] = [];
  for (const label of labels) {
    if (classifyEntity(label, groups).kind === "label") kept.push(label);
  }
  return kept;
}

/**
 * Build the complete live transfer document from covered chunks and the
 * finalized active memory set. Pure and deterministic; performs no I/O.
 */
export function buildLiveTransferArchive(
  options: BuildLiveTransferArchiveOptions
): TransferArchiveBuildResult {
  if (typeof options.documentId !== "string" || options.documentId.length === 0) {
    return { ok: false, errors: ["documentId must be a non-empty string"] };
  }
  const chunks = options.sourceChunks;
  const errors: string[] = [];
  const chunkIndexByChunkId = new Map<string, number>();
  chunks.forEach((chunk, index) => {
    if (chunkIndexByChunkId.has(chunk.chunk_id)) {
      errors.push(`duplicate chunk id ${chunk.chunk_id}`);
    } else {
      chunkIndexByChunkId.set(chunk.chunk_id, index);
    }
    if (chunk.entry_ids.length !== chunk.content.length) {
      errors.push(`chunk ${chunk.chunk_id}: entry_ids length must match content length`);
    }
    if (chunk.timestamps.length !== chunk.content.length) {
      errors.push(`chunk ${chunk.chunk_id}: timestamps length must match content length`);
    }
  });
  if (errors.length > 0) return { ok: false, errors };

  const graph = orderLiveMemories(options.memories, chunkIndexByChunkId);
  if (!graph.ok) return { ok: false, errors: graph.errors };

  const factIndexByKey = new Map<string, number>();
  graph.ordered.forEach((memory, index) => {
    factIndexByKey.set(liveRefKey(memory.ref), index);
  });

  const baseTags = options.baseTags ?? [];
  const forcedEntities = options.forcedEntities ?? [];
  const labelGroups = options.labelGroups ?? [];
  const scopes =
    options.observationScopes === null || options.observationScopes === undefined
      ? undefined
      : options.observationScopes;

  const facts: TransferArchiveFact[] = [];
  for (const memory of graph.ordered) {
    if (!chunkIndexByChunkId.has(memory.ref.chunk_id)) {
      errors.push(`memory ${formatLiveRef(memory.ref)}: birth chunk is not covered`);
      continue;
    }
    const factChunkIndex = primaryChunkIndex(memory, chunkIndexByChunkId);
    if (factChunkIndex === undefined) {
      errors.push(`memory ${formatLiveRef(memory.ref)}: no covered supporting citation`);
      continue;
    }
    const causalRelations: TransferArchiveCausalRelation[] = [];
    for (const relation of memory.causal_relations) {
      const targetIndex = factIndexByKey.get(liveRefKey(relation.target_memory_ref));
      if (targetIndex === undefined) {
        errors.push(
          `memory ${formatLiveRef(memory.ref)}: causal target ` +
            `${formatLiveRef(relation.target_memory_ref)} does not exist`
        );
        continue;
      }
      causalRelations.push({ relation_type: "caused_by", target_fact_index: targetIndex });
    }
    const recognizedLabels = projectRecognizedLabels(memory.labels, labelGroups);
    const fact: TransferArchiveFact = {
      // Hindsight receives the assembled fact line; `memory.what` stays local.
      text: memory.hindsight_text,
      fact_type: memory.fact_type,
      chunk_index: factChunkIndex,
      // The per-fact interpretation context is imported as the memory's context.
      context: memory.context,
      mentioned_at: liveMentionedAt(memory, chunks, chunkIndexByChunkId),
      occurred_start: memory.occurred_start,
      occurred_end: memory.occurred_end,
      entities: mergeEntityNames(forcedEntities, [...recognizedLabels, ...memory.entities]), // Tags come from the same validated set, so entities and tags always agree.
      tags: mergeTags(baseTags, projectLabelTags(recognizedLabels, labelGroups)),
      causal_relations: causalRelations,
    };
    if (scopes !== undefined) fact.observation_scopes = scopes;
    facts.push(fact);
  }
  if (errors.length > 0) return { ok: false, errors };

  const archiveChunks: TransferArchiveChunk[] = chunks.map((chunk, index) => ({
    chunk_index: index,
    chunk_text: canonicalSourceJsonl(chunk.content),
  }));
  const sourceEntries: ExtractionSourceEntry[] = [];
  for (const chunk of chunks) {
    for (const entry of chunk.content) sourceEntries.push(entry);
  }

  const archive: TransferArchive = {
    manifest: {
      schema_version: TRANSFER_SCHEMA_VERSION,
      source_bank_id: options.sourceBankId ?? "external",
      archive_type: "documents",
      document_count: 1,
      fact_count: facts.length,
    },
    documents: [
      {
        id: options.documentId,
        original_text: canonicalSourceJsonl(sourceEntries),
        tags: mergeTags(baseTags, []),
        chunks: archiveChunks,
        facts,
      },
    ],
  };

  const validationErrors = validateTransferArchive(archive);
  return validationErrors.length > 0
    ? { ok: false, errors: validationErrors }
    : { ok: true, archive };
}
