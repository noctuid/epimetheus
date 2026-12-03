/**
 * Live-extraction review formatting.
 *
 * Pure, deterministic Markdown for `review.md`: ordered memory records with
 * their citations, the covered source chunks, staged changes, and open
 * questions. No I/O, model calls, or state mutation.
 */

import {
  type ExtractionUsageReport,
  formatExtractionUsageReport,
  formatLocalTime,
} from "../extraction-usage";
import { primaryChunkIndex } from "./archive";
import { demotedLines, fenced } from "./markdown";
import { formatLiveRef, liveRefKey } from "./memory-model";
import type { LiveMemory, LiveMemoryChanges, LiveMemoryRef, LiveSourceChunk } from "./types";

/** One open question from `questions.json`, rendered in the final section. */
export interface LiveReviewQuestion {
  id: string;
  status: string;
  /** The ambiguity that could not be resolved from the source. */
  question: string;
  /** What was recorded instead (withheld or less-specific grounded version). */
  recorded?: string;
  /** Source entry ids / citation labels the question concerns. */
  source_refs?: string[];
  /** Optional suggested resolutions. */
  suggestions?: string[];
}

/** Inputs for {@link formatLiveReview}. */
export interface LiveReviewOptions {
  /** Stable session document id. */
  documentId: string;
  /** Covered source chunks in source order. */
  sourceChunks: readonly LiveSourceChunk[];
  /** Complete active memory set. */
  memories: readonly LiveMemory[];
  /** Staged changes for this operation, when known. */
  changes?: LiveMemoryChanges;
  /** Extraction status label; defaults to `finalized`. */
  status?: string;
  /** Import status label; defaults to `not submitted`. */
  importStatus?: string;
  /** Unresolved blockers to surface. */
  errors?: readonly string[];
  /** Machine-readable open questions; rendered as the final section. */
  questions?: readonly LiveReviewQuestion[];
  /** Memory refs excluded as invalidated (poisoning recovery). */
  invalidatedRefs?: readonly LiveMemoryRef[];
  /** Causal links dropped because their target was invalidated. */
  droppedCausalLinks?: readonly string[];
  /** Durable per-run usage report; rendered as a Markdown table when present. */
  usageReport?: ExtractionUsageReport;
}

const EXCERPT_LIMIT = 300;

function excerpt(entry: unknown): string {
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return "";
  const record = entry as { kind?: unknown; text?: unknown };
  const kind = typeof record.kind === "string" ? record.kind : "unknown";
  const text = typeof record.text === "string" ? record.text : "";
  const rendered = `${kind}: ${text}`;
  return rendered.length > EXCERPT_LIMIT ? `${rendered.slice(0, EXCERPT_LIMIT)}...` : rendered;
}

function changeList(refs: readonly { chunk_id: string; memory_id: number }[]): string {
  if (refs.length === 0) return "_none_";
  return refs.map((ref) => formatLiveRef(ref)).join(", ");
}

/**
 * Render the review document. Memory records are grouped by their stable birth
 * chunk and ordered by local id; citations resolve against the covered chunks.
 * Each record also names the primary (latest cited) transfer chunk so a
 * correction is visibly attached to the turn that supplied its new evidence.
 */
export function formatLiveReview(options: LiveReviewOptions): string {
  const chunkOrder = new Map<string, number>();
  options.sourceChunks.forEach((chunk, index) => {
    chunkOrder.set(chunk.chunk_id, index);
  });
  /** Citation as a link to the cited entry's subheading in `## Source`. */
  const cite = (ref: { chunk_id: string; content_index: number }): string => {
    const index = chunkOrder.get(ref.chunk_id);
    const label = `${ref.chunk_id}#${ref.content_index}`;
    return index === undefined
      ? label
      : `[${label}](#chunk-${String(index).padStart(6, "0")}-${ref.content_index})`;
  };

  const lines: string[] = [
    "# Main-agent-live extraction review",
    `- Document: ${options.documentId}`,
    `- Method: main-agent-live`,
    `- Status: ${options.status ?? "finalized"}`,
    `- Import: ${options.importStatus ?? "not submitted"}`,
    `- Covered chunks: ${options.sourceChunks.length}`,
    `- Active memories: ${options.memories.length}`,
  ];

  if (options.changes) {
    lines.push(
      "",
      "## Changes",
      `- Created: ${changeList(options.changes.created)}`,
      `- Updated: ${changeList(options.changes.updated)}`,
      `- Removed: ${changeList(options.changes.removed)}`
    );
    if (options.changes.removals && options.changes.removals.length > 0) {
      lines.push("", "### Removal reasons");
      for (const removal of options.changes.removals) {
        const evidence = removal.evidence_refs.map(cite).join(", ");
        // Reasons are model-authored and can span lines; clamp their headings.
        lines.push(
          ...demotedLines(
            [
              `- ${removal.refs.map(formatLiveRef).join(", ")}: ${removal.reason} ` +
                `(evidence: ${evidence})`,
            ],
            4
          )
        );
      }
    }
  }

  if (options.errors && options.errors.length > 0) {
    lines.push("", "## Unresolved errors");
    for (const error of options.errors) lines.push(`- ${error}`);
  }

  if (options.droppedCausalLinks && options.droppedCausalLinks.length > 0) {
    lines.push("", "## Dropped causal links");
    for (const link of options.droppedCausalLinks) {
      lines.push(`- ${link}`);
    }
  }

  lines.push("", "## Memories");
  if (options.memories.length === 0) {
    lines.push("_No active memories._");
  } else {
    const ordered = [...options.memories].sort((a, b) => {
      const aChunk = chunkOrder.get(a.ref.chunk_id) ?? Number.MAX_SAFE_INTEGER;
      const bChunk = chunkOrder.get(b.ref.chunk_id) ?? Number.MAX_SAFE_INTEGER;
      return aChunk - bChunk || a.ref.memory_id - b.ref.memory_id;
    });
    const invalidatedKeys = new Set((options.invalidatedRefs ?? []).map(liveRefKey));
    let lastChunk = "";
    for (const memory of ordered) {
      if (memory.ref.chunk_id !== lastChunk) {
        lastChunk = memory.ref.chunk_id;
        lines.push(`### Chunk ${lastChunk}`);
      }
      const citations = memory.source_refs.map(cite).join(", ");
      const primaryIndex = primaryChunkIndex(memory, chunkOrder);
      const primaryChunk =
        primaryIndex === undefined ? undefined : options.sourceChunks[primaryIndex];
      const primaryNote =
        primaryChunk && primaryChunk.chunk_id !== memory.ref.chunk_id
          ? ` (current evidence: ${primaryChunk.chunk_id})`
          : "";
      const invalidated = invalidatedKeys.has(liveRefKey(memory.ref));
      // Every memory field is model-authored text that may span lines, so the
      // record's headings are demoted below the review's sections and the list
      // indentation stays as written.
      const block: string[] = [
        `- ${formatLiveRef(memory.ref)} [${memory.fact_type}]${
          invalidated ? " [INVALIDATED]" : ""
        } ${memory.what}`,
        `  - Hindsight: ${memory.hindsight_text}`,
        `  - Context: ${memory.context}`,
      ];
      const dimensions: string[] = [];
      if (memory.when) dimensions.push(`When: ${memory.when}`);
      if (memory.where) dimensions.push(`Where: ${memory.where}`);
      if (memory.significance) dimensions.push(`Significance: ${memory.significance}`);
      if (dimensions.length > 0) block.push(`  - ${dimensions.join(" | ")}`);
      if (memory.start && memory.end) {
        block.push(`  - Timing: ${memory.start} .. ${memory.end}`);
      } else if (memory.start) {
        block.push(`  - Timing: from ${memory.start}`);
      } else if (memory.end) {
        block.push(`  - Timing: to ${memory.end}`);
      }
      if (invalidated) block.push("  - Excluded from import (invalidated)");
      block.push(`  - Citations: ${citations}${primaryNote}`);
      if (memory.entities.length > 0) {
        block.push(`  - Entities: ${memory.entities.join(", ")}`);
      }
      if (memory.labels.length > 0) {
        block.push(`  - Labels: ${memory.labels.join(", ")}`);
      }
      if (memory.supporting_items.length > 0) {
        block.push(`  - Supporting items: ${memory.supporting_items.join(", ")}`);
      }
      if (memory.causal_relations.length > 0) {
        block.push(
          `  - Caused by: ${memory.causal_relations
            .map((relation) => formatLiveRef(relation.target_memory_ref))
            .join(", ")}`
        );
      }
      lines.push(...demotedLines(block, 4));
      lines.push("");
    }
  }

  lines.push("## Source");
  if (options.sourceChunks.length === 0) {
    lines.push("_No covered source._");
  } else {
    options.sourceChunks.forEach((chunk, index) => {
      const chunkLabel = String(index).padStart(6, "0");
      lines.push(`### Chunk ${chunkLabel} — ${chunk.chunk_id}`);
      lines.push(`- Entries: ${chunk.content.length}`);
      chunk.content.forEach((entry, contentIndex) => {
        const entryId = chunk.entry_ids[contentIndex] ?? "unknown";
        const timestamp = chunk.timestamps[contentIndex];
        lines.push(
          "",
          `<a id="chunk-${chunkLabel}-${contentIndex}"></a>`,
          `#### [${contentIndex}] ${entryId} — ${
            timestamp ? formatLocalTime(timestamp) : "unknown"
          }`,
          // A fence longer than anything in the excerpt keeps markdown
          // (including code fences) inert instead of becoming real headings.
          fenced(excerpt(entry))
        );
      });
    });
  }

  if (options.usageReport) {
    lines.push("", formatExtractionUsageReport(options.usageReport));
  }

  lines.push("", "## Open questions");
  if (!options.questions || options.questions.length === 0) {
    lines.push("_No open questions._");
  } else {
    for (const question of options.questions) {
      // Questions are model-authored too; clamp their headings like a record's.
      const block: string[] = [`- [${question.id}] (${question.status}) ${question.question}`];
      if (question.recorded) block.push(`  - Recorded instead: ${question.recorded}`);
      if (question.source_refs && question.source_refs.length > 0) {
        block.push(`  - Source: ${question.source_refs.join(", ")}`);
      }
      if (question.suggestions && question.suggestions.length > 0) {
        block.push(`  - Suggested: ${question.suggestions.join("; ")}`);
      }
      lines.push(...demotedLines(block, 4));
    }
  }

  return `${lines.join("\n").trimEnd()}\n`;
}
