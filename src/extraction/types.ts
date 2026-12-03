/** Shared extraction types used by live extraction and general integration. */

/** One cleaned canonical session source entry. */
export type ExtractionSourceEntry = Record<string, unknown>;

/** Lossless fragment marker for an oversized entry split during chunking. */
export interface SourceFragment {
  path: string;
  part: number;
  parts: number;
}

/** Maps a chunk item back to its full-source message index and fragment. */
export interface SourceOrigin {
  message_index: number;
  fragment?: SourceFragment;
}

/** An immutable source chunk: canonical content plus one-to-one origins. */
export interface SourceChunk {
  chunk_id: string;
  content: ExtractionSourceEntry[];
  source_units: SourceOrigin[];
}

/** A chunk-local or cross-chunk citation. */
export interface SourceRef {
  content_index: number;
  chunk_id?: string;
}

/**
 * A normalized memory record written by an extractor.
 *
 * `hindsight_text` is controller-assembled from `what`/`when`/`where`/`why`;
 * extractors never supply it. The dimensions are local extractor fields;
 * `possible_*` and `labels` stay local to the normalized record.
 */
export interface ExtractedMemory {
  id: number;
  what: string;
  when: string | null;
  where: string | null;
  significance: string | null;
  hindsight_text: string;
  supporting_items: string[];
  fact_type: "world" | "experience";
  context: string;
  source_refs: SourceRef[];
  /** Timing at the finest form the source supports; source of truth. */
  start: string | null;
  end: string | null;
  occurred_start: string | null;
  occurred_end: string | null;
  possible_earliest: string | null;
  possible_latest: string | null;
  entities: string[];
  labels: string[];
  causal_relations: { target_memory_id: number }[];
}

/** Effective bank extraction inputs fetched before extraction. */
export interface BankExtractionInputs {
  retainMission: string;
  entityLabels: Array<Record<string, unknown>>;
}
