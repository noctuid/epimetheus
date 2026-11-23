/**
 * Transfer archive schema, validation, and serialization.
 *
 * Produces the Hindsight transfer schema v1 shape (not the legacy
 * `document-transfer`/`on_conflict` API):
 *
 *   manifest.json             TransferManifest
 *   documents/000000.json     TransferDocument (index-named, id inside)
 *
 * Method-specific builders own fact assembly and ordering; this module owns the
 * shared shape, structural validation, deterministic ZIP serialization, and the
 * acceptance-receipt hash.
 */

import { createHash } from "node:crypto";
import type { ObservationScopes } from "../config";
import { canonicalJson } from "./chunking";

/** Transfer schema version accepted by Hindsight's import endpoint. */
export const TRANSFER_SCHEMA_VERSION = 1;

export interface TransferArchiveCausalRelation {
  relation_type: "caused_by";
  target_fact_index: number;
}

export interface TransferArchiveFact {
  text: string;
  fact_type: "world" | "experience";
  chunk_index: number;
  /** Per-fact interpretation context/topic; imported as the memory's context. */
  context?: string;
  mentioned_at: string | null;
  occurred_start: string | null;
  occurred_end: string | null;
  entities: string[];
  tags: string[];
  observation_scopes?: Exclude<ObservationScopes, null>;
  causal_relations: TransferArchiveCausalRelation[];
}

export interface TransferArchiveChunk {
  chunk_index: number;
  chunk_text: string;
}

export interface TransferArchiveDocument {
  id: string;
  original_text: string;
  tags: string[];
  chunks: TransferArchiveChunk[];
  facts: TransferArchiveFact[];
}

export interface TransferArchiveManifest {
  schema_version: number;
  source_bank_id: string;
  archive_type: "documents";
  document_count: number;
  fact_count: number;
}

export interface TransferArchive {
  manifest: TransferArchiveManifest;
  documents: TransferArchiveDocument[];
}

export type TransferArchiveBuildResult =
  | { ok: true; archive: TransferArchive }
  | { ok: false; errors: string[] };

/**
 * Merge configured forced entity names into a memory's local names,
 * deduplicating case-insensitively and preserving the first spelling.
 */
export function mergeEntityNames(
  forcedEntities: readonly string[],
  localEntities: readonly string[]
): string[] {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const name of [...forcedEntities, ...localEntities]) {
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(name);
  }
  return merged;
}

function isSafeIndex(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Structural validation for an assembled archive; returns actionable errors. */
export function validateTransferArchive(archive: TransferArchive): string[] {
  const errors: string[] = [];
  if (archive.manifest.schema_version !== TRANSFER_SCHEMA_VERSION) {
    errors.push(`manifest.schema_version must be ${TRANSFER_SCHEMA_VERSION}`);
  }
  if (
    typeof archive.manifest.source_bank_id !== "string" ||
    archive.manifest.source_bank_id.length === 0
  ) {
    errors.push("manifest.source_bank_id must be a non-empty string");
  }
  if (archive.documents.length === 0) {
    errors.push("archive must contain at least one document");
  }
  for (const document of archive.documents) {
    if (typeof document.id !== "string" || document.id.length === 0) {
      errors.push("document.id must be a non-empty string");
    }
    const chunkIndices = new Set<number>();
    document.chunks.forEach((chunk, index) => {
      if (chunk.chunk_index !== index) {
        errors.push(`document ${document.id}: chunks[${index}].chunk_index must be ${index}`);
      }
      if (chunkIndices.has(chunk.chunk_index)) {
        errors.push(`document ${document.id}: duplicate chunk_index ${chunk.chunk_index}`);
      }
      chunkIndices.add(chunk.chunk_index);
      if (typeof chunk.chunk_text !== "string") {
        errors.push(`document ${document.id}: chunks[${index}].chunk_text must be a string`);
      }
    });
    document.facts.forEach((fact, index) => {
      const path = `document ${document.id} facts[${index}]`;
      if (typeof fact.text !== "string" || fact.text.length === 0) {
        errors.push(`${path}.text must be a non-empty string`);
      }
      if (fact.fact_type !== "world" && fact.fact_type !== "experience") {
        errors.push(`${path}.fact_type must be world or experience`);
      }
      if (!isSafeIndex(fact.chunk_index) || !chunkIndices.has(fact.chunk_index)) {
        errors.push(`${path}.chunk_index ${fact.chunk_index} does not reference a chunk`);
      }
      if (fact.context !== undefined && typeof fact.context !== "string") {
        errors.push(`${path}.context must be a string when present`);
      }
      if (fact.mentioned_at !== null && typeof fact.mentioned_at !== "string") {
        errors.push(`${path}.mentioned_at must be null or an ISO string`);
      }
      for (const bound of ["occurred_start", "occurred_end"] as const) {
        if (fact[bound] !== null && typeof fact[bound] !== "string") {
          errors.push(`${path}.${bound} must be null or an ISO string`);
        }
      }
      if (!Array.isArray(fact.entities) || fact.entities.some((name) => typeof name !== "string")) {
        errors.push(`${path}.entities must be an array of strings`);
      }
      if (!Array.isArray(fact.tags) || fact.tags.some((tag) => typeof tag !== "string")) {
        errors.push(`${path}.tags must be an array of strings`);
      }
      for (const relation of fact.causal_relations) {
        if (relation.relation_type !== "caused_by") {
          errors.push(`${path}.causal_relations[].relation_type must be caused_by`);
        }
        if (
          !isSafeIndex(relation.target_fact_index) ||
          relation.target_fact_index >= document.facts.length
        ) {
          errors.push(`${path}.causal_relations[].target_fact_index is out of range`);
        } else if (isSafeIndex(fact.chunk_index) && relation.target_fact_index === index) {
          errors.push(`${path}.causal_relations[] cannot target itself`);
        }
      }
    });
  }
  return errors;
}

// ---------------------------------------------------------------------------
// ZIP serialization (stored entries; no external dependency)
// ---------------------------------------------------------------------------

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = (CRC32_TABLE[(crc ^ (bytes[i] as number)) & 0xff] as number) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const output = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

interface ZipEntry {
  name: string;
  data: Uint8Array;
}

/** Deterministic ZIP (stored, fixed timestamps) so archive hashes are stable. */
function buildZip(entries: readonly ZipEntry[]): Uint8Array {
  const encoder = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;
  const DOS_TIME = 0;
  const DOS_DATE = 0x0021; // 1980-01-01

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const crc = crc32(entry.data);
    const size = entry.data.length;

    const local = new Uint8Array(30 + nameBytes.length);
    const localView = new DataView(local.buffer);
    localView.setUint32(0, 0x04034b50, true);
    localView.setUint16(4, 20, true);
    localView.setUint16(6, 0x0800, true);
    localView.setUint16(8, 0, true);
    localView.setUint16(10, DOS_TIME, true);
    localView.setUint16(12, DOS_DATE, true);
    localView.setUint32(14, crc, true);
    localView.setUint32(18, size, true);
    localView.setUint32(22, size, true);
    localView.setUint16(26, nameBytes.length, true);
    localView.setUint16(28, 0, true);
    local.set(nameBytes, 30);
    localParts.push(local, entry.data);

    const central = new Uint8Array(46 + nameBytes.length);
    const centralView = new DataView(central.buffer);
    centralView.setUint32(0, 0x02014b50, true);
    centralView.setUint16(4, 20, true);
    centralView.setUint16(6, 20, true);
    centralView.setUint16(8, 0x0800, true);
    centralView.setUint16(10, 0, true);
    centralView.setUint16(12, DOS_TIME, true);
    centralView.setUint16(14, DOS_DATE, true);
    centralView.setUint32(16, crc, true);
    centralView.setUint32(20, size, true);
    centralView.setUint32(24, size, true);
    centralView.setUint16(28, nameBytes.length, true);
    centralView.setUint16(30, 0, true);
    centralView.setUint16(32, 0, true);
    centralView.setUint16(34, 0, true);
    centralView.setUint16(36, 0, true);
    centralView.setUint32(38, 0, true);
    centralView.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centralParts.push(central);

    offset += local.length + size;
  }

  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const end = new Uint8Array(22);
  const endView = new DataView(end.buffer);
  endView.setUint32(0, 0x06054b50, true);
  endView.setUint16(4, 0, true);
  endView.setUint16(6, 0, true);
  endView.setUint16(8, entries.length, true);
  endView.setUint16(10, entries.length, true);
  endView.setUint32(12, centralSize, true);
  endView.setUint32(16, offset, true);
  endView.setUint16(20, 0, true);

  return concatBytes([...localParts, ...centralParts, end]);
}

function paddedDocumentName(index: number): string {
  return `documents/${String(index).padStart(6, "0")}.json`;
}

/**
 * Serialize an archive to deterministic ZIP bytes. Validates first and throws
 * when the archive is structurally invalid.
 */
export function serializeTransferArchive(archive: TransferArchive): Uint8Array {
  const errors = validateTransferArchive(archive);
  if (errors.length > 0) {
    throw new Error(`invalid transfer archive: ${errors.join("; ")}`);
  }
  const encoder = new TextEncoder();
  const entries: ZipEntry[] = [
    { name: "manifest.json", data: encoder.encode(canonicalJson(archive.manifest)) },
  ];
  archive.documents.forEach((document, index) => {
    entries.push({
      name: paddedDocumentName(index),
      data: encoder.encode(canonicalJson(document)),
    });
  });
  return buildZip(entries);
}

/** SHA-256 of exact archive bytes, used for the acceptance receipt. */
export function hashTransferArchive(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}
