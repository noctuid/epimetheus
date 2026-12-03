/**
 * Behavior tests for the live transfer-archive builder, global causal
 * ordering, controller-timestamp derivation, and review formatting.
 */

import { describe, expect, it } from "bun:test";
import { hashTransferArchive, serializeTransferArchive } from "../../src/extraction/archive";
import { canonicalSourceJsonl } from "../../src/extraction/chunking";
import { normalizeEntityLabels } from "../../src/extraction/labels";
import type { ExtractionSourceEntry } from "../../src/extraction/types";
import { buildLiveTransferArchive, liveMentionedAt } from "../../src/live-extraction/archive";
import { orderLiveMemories } from "../../src/live-extraction/memory-model";
import { formatLiveReview } from "../../src/live-extraction/review";
import type { LiveMemory, LiveMemoryRef, LiveSourceChunk } from "../../src/live-extraction/types";

/* ------------------------------------------------------------------ */
/* fixtures                                                            */
/* ------------------------------------------------------------------ */

function entry(entryId: string, timestamp: string, text: string): ExtractionSourceEntry {
  return {
    entry_id: entryId,
    timestamp,
    message: { role: "user", content: [{ type: "text", text }] },
  };
}

function liveChunk(chunkId: string, entries: ExtractionSourceEntry[]): LiveSourceChunk {
  return {
    chunk_id: chunkId,
    content: entries,
    source_units: entries.map((_, index) => ({ message_index: index })),
    entry_ids: entries.map((item) => String(item.entry_id)),
    timestamps: entries.map((item) => (typeof item.timestamp === "string" ? item.timestamp : null)),
  };
}

const chunkA = liveChunk("sha256:chunk-a", [
  entry("a1", "2026-01-01T00:00:00.000Z", "alpha source"),
  entry("a2", "2026-01-02T00:00:00.000Z", "second alpha"),
]);
const chunkB = liveChunk("sha256:chunk-b", [
  entry("b1", "2026-02-01T00:00:00.000Z", "beta source"),
]);
const chunks: LiveSourceChunk[] = [chunkA, chunkB];

function refOf(chunkId: string, memoryId: number): LiveMemoryRef {
  return { chunk_id: chunkId, memory_id: memoryId };
}

function memory(ref: LiveMemoryRef, overrides: Partial<Omit<LiveMemory, "ref">> = {}): LiveMemory {
  const text = `memory ${ref.chunk_id}#${ref.memory_id}`;
  return {
    ref,
    what: text,
    start: null,
    end: null,
    when: null,
    where: null,
    significance: null,
    hindsight_text: text,
    supporting_items: [],
    fact_type: "experience",
    context: "discussion",
    source_refs: [{ content_index: 0, chunk_id: ref.chunk_id }],
    occurred_start: null,
    occurred_end: null,
    possible_earliest: null,
    possible_latest: null,
    entities: [],
    labels: [],
    causal_relations: [],
    ...overrides,
  };
}

function labelGroups() {
  const result = normalizeEntityLabels([
    { key: "sentiment", type: "value", tag: true, values: [{ value: "positive" }] },
  ]);
  if (!result.ok) throw new Error("bad fixture");
  return result.groups;
}

/* ------------------------------------------------------------------ */
/* global ordering                                                     */
/* ------------------------------------------------------------------ */

describe("orderLiveMemories", () => {
  const chunkIndex = new Map([
    [chunkA.chunk_id, 0],
    [chunkB.chunk_id, 1],
  ]);

  it("orders unrelated memories by chunk then local id", () => {
    const result = orderLiveMemories(
      [
        memory(refOf(chunkB.chunk_id, 1)),
        memory(refOf(chunkA.chunk_id, 2)),
        memory(refOf(chunkA.chunk_id, 1)),
      ],
      chunkIndex
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.ordered.map((item) => item.what)).toEqual([
      `memory ${chunkA.chunk_id}#1`,
      `memory ${chunkA.chunk_id}#2`,
      `memory ${chunkB.chunk_id}#1`,
    ]);
  });

  it("places a cross-chunk cause before its effect", () => {
    const cause = memory(refOf(chunkA.chunk_id, 5));
    const effect = memory(refOf(chunkB.chunk_id, 1), {
      causal_relations: [{ target_memory_ref: cause.ref }],
    });
    const result = orderLiveMemories([effect, cause], chunkIndex);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.ordered.map((item) => item.ref)).toEqual([cause.ref, effect.ref]);
  });

  it("reports dangling, unknown-chunk, and self targets", () => {
    const dangling = memory(refOf(chunkA.chunk_id, 1), {
      causal_relations: [{ target_memory_ref: refOf(chunkA.chunk_id, 9) }],
    });
    const unknownChunk = memory(refOf(chunkA.chunk_id, 2), {
      causal_relations: [{ target_memory_ref: refOf("sha256:missing", 1) }],
    });
    const self = memory(refOf(chunkA.chunk_id, 3), {
      causal_relations: [{ target_memory_ref: refOf(chunkA.chunk_id, 3) }],
    });
    const result = orderLiveMemories([dangling, unknownChunk, self], chunkIndex);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const joined = result.errors.join(" ");
    expect(joined).toContain("does not exist");
    expect(joined).toContain("not in this session");
    expect(joined).toContain("cannot cause itself");
  });

  it("reports a cycle", () => {
    const a = memory(refOf(chunkA.chunk_id, 1), {
      causal_relations: [{ target_memory_ref: refOf(chunkA.chunk_id, 2) }],
    });
    const b = memory(refOf(chunkA.chunk_id, 2), {
      causal_relations: [{ target_memory_ref: refOf(chunkA.chunk_id, 1) }],
    });
    const result = orderLiveMemories([a, b], chunkIndex);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.join(" ")).toContain("causal cycle");
  });
});

/* ------------------------------------------------------------------ */
/* mentioned_at                                                        */
/* ------------------------------------------------------------------ */

describe("liveMentionedAt", () => {
  const chunkIndex = new Map([
    [chunkA.chunk_id, 0],
    [chunkB.chunk_id, 1],
  ]);

  it("uses the latest cited controller timestamp", () => {
    const item = memory(refOf(chunkA.chunk_id, 1), {
      source_refs: [
        { content_index: 0, chunk_id: chunkA.chunk_id },
        { content_index: 1, chunk_id: chunkA.chunk_id },
      ],
    });
    expect(liveMentionedAt(item, chunks, chunkIndex)).toBe("2026-01-02T00:00:00.000Z");
  });

  it("resolves cross-chunk citations", () => {
    const item = memory(refOf(chunkA.chunk_id, 1), {
      source_refs: [{ content_index: 0, chunk_id: chunkB.chunk_id }],
    });
    expect(liveMentionedAt(item, chunks, chunkIndex)).toBe("2026-02-01T00:00:00.000Z");
  });
});

/* ------------------------------------------------------------------ */
/* archive building                                                    */
/* ------------------------------------------------------------------ */

describe("buildLiveTransferArchive", () => {
  it("maps cross-chunk causes to global fact indices", () => {
    const cause = memory(refOf(chunkA.chunk_id, 1));
    const effect = memory(refOf(chunkB.chunk_id, 1), {
      causal_relations: [{ target_memory_ref: cause.ref }],
    });
    const result = buildLiveTransferArchive({
      documentId: "session-1",
      sourceChunks: chunks,
      memories: [effect, cause],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const facts = result.archive.documents[0]?.facts ?? [];
    expect(facts.map((fact) => fact.text)).toEqual([
      `memory ${chunkA.chunk_id}#1`,
      `memory ${chunkB.chunk_id}#1`,
    ]);
    expect(facts[1]?.causal_relations).toEqual([
      { relation_type: "caused_by", target_fact_index: 0 },
    ]);
  });

  it("attaches a corrected memory to the correcting chunk while keeping its local ref", () => {
    const corrected = memory(refOf(chunkA.chunk_id, 1), {
      what: "corrected",
      source_refs: [
        { content_index: 0, chunk_id: chunkA.chunk_id },
        { content_index: 0, chunk_id: chunkB.chunk_id },
      ],
    });
    const result = buildLiveTransferArchive({
      documentId: "session-1",
      sourceChunks: chunks,
      memories: [corrected],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const fact = result.archive.documents[0]?.facts[0];
    // Latest cited chunk (chunkB, index 1), not the birth chunk.
    expect(fact?.chunk_index).toBe(1);
    expect(fact?.mentioned_at).toBe("2026-02-01T00:00:00.000Z");
  });

  it("re-points a correction at the new evidence chunk without touching source or causal indices", () => {
    const hallucination = memory(refOf(chunkA.chunk_id, 1), {
      what: "hallucinated claim",
      hindsight_text: "hallucinated claim",
      source_refs: [
        { content_index: 0, chunk_id: chunkA.chunk_id },
        { content_index: 0, chunk_id: chunkB.chunk_id },
      ],
    });
    const effect = memory(refOf(chunkB.chunk_id, 2), {
      what: "later effect",
      hindsight_text: "later effect",
      source_refs: [{ content_index: 0, chunk_id: chunkB.chunk_id }],
      causal_relations: [{ target_memory_ref: hallucination.ref }],
    });
    const result = buildLiveTransferArchive({
      documentId: "session-1",
      sourceChunks: chunks,
      memories: [effect, hallucination],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const document = result.archive.documents[0];
    const facts = document?.facts ?? [];
    // Birth order (chunkA then chunkB) is preserved; the correction's fact is
    // attached to chunkB (the correcting turn).
    expect(facts.map((fact) => fact.text)).toEqual(["hallucinated claim", "later effect"]);
    expect(facts[0]?.chunk_index).toBe(1);
    expect(facts[1]?.chunk_index).toBe(1);
    expect(facts[1]?.causal_relations).toEqual([
      { relation_type: "caused_by", target_fact_index: 0 },
    ]);
    // Covered source chunks are unchanged by the remapping.
    expect(document?.chunks).toEqual([
      { chunk_index: 0, chunk_text: canonicalSourceJsonl(chunkA.content) },
      { chunk_index: 1, chunk_text: canonicalSourceJsonl(chunkB.content) },
    ]);
    expect(document?.original_text).toBe(
      canonicalSourceJsonl([...chunkA.content, ...chunkB.content])
    );
  });

  it("serializes the canonical unsplit source and exact turn chunks", () => {
    const result = buildLiveTransferArchive({
      documentId: "session-1",
      sourceChunks: chunks,
      memories: [memory(refOf(chunkA.chunk_id, 1))],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const document = result.archive.documents[0];
    expect(document?.original_text).toBe(
      canonicalSourceJsonl([...chunkA.content, ...chunkB.content])
    );
    expect(document?.chunks).toEqual([
      { chunk_index: 0, chunk_text: canonicalSourceJsonl(chunkA.content) },
      { chunk_index: 1, chunk_text: canonicalSourceJsonl(chunkB.content) },
    ]);
  });

  it("applies base tags, forced entities, label projection, and scopes", () => {
    const item = memory(refOf(chunkA.chunk_id, 1), {
      entities: ["Alice"],
      labels: ["sentiment:positive"],
    });
    const result = buildLiveTransferArchive({
      documentId: "session-1",
      sourceChunks: chunks,
      memories: [item],
      baseTags: ["session:session-1"],
      forcedEntities: ["Epimetheus"],
      labelGroups: labelGroups(),
      observationScopes: "shared",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const document = result.archive.documents[0];
    expect(document?.tags).toEqual(["session:session-1"]);
    const fact = document?.facts[0];
    // Forced names, then validated labels, then ordinary entities.
    expect(fact?.entities).toEqual(["Epimetheus", "sentiment:positive", "Alice"]);
    expect(fact?.tags).toEqual(["session:session-1", "sentiment:positive"]);
    expect(fact?.observation_scopes).toBe("shared");
  });

  it("projects tags from validated labels, not ordinary entities", () => {
    const item = memory(refOf(chunkA.chunk_id, 1), {
      entities: ["sentiment:negative"],
      labels: [],
    });
    const result = buildLiveTransferArchive({
      documentId: "session-1",
      sourceChunks: chunks,
      memories: [item],
      baseTags: ["session:session-1"],
      labelGroups: labelGroups(),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const fact = result.archive.documents[0]?.facts[0];
    expect(fact?.tags).toEqual(["session:session-1"]);
    expect(fact?.entities).toContain("sentiment:negative");
  });

  it("sends the assembled hindsight_text and the per-fact context", () => {
    const item = memory(refOf(chunkA.chunk_id, 1), {
      what: "local text",
      context: "local interpretation",
      hindsight_text: "local text | When: 2026-01-01 | Involving: the user",
    });
    const result = buildLiveTransferArchive({
      documentId: "session-1",
      sourceChunks: chunks,
      memories: [item],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const fact = result.archive.documents[0]?.facts[0];
    expect(fact?.text).toBe("local text | When: 2026-01-01 | Involving: the user");
    expect(fact?.context).toBe("local interpretation");
  });

  it("fails closed for dangling targets and cycles", () => {
    const dangling = memory(refOf(chunkA.chunk_id, 1), {
      causal_relations: [{ target_memory_ref: refOf(chunkA.chunk_id, 9) }],
    });
    const danglingResult = buildLiveTransferArchive({
      documentId: "session-1",
      sourceChunks: chunks,
      memories: [dangling],
    });
    expect(danglingResult.ok).toBe(false);
    if (!danglingResult.ok) expect(danglingResult.errors.join(" ")).toContain("does not exist");

    const a = memory(refOf(chunkA.chunk_id, 1), {
      causal_relations: [{ target_memory_ref: refOf(chunkA.chunk_id, 2) }],
    });
    const b = memory(refOf(chunkA.chunk_id, 2), {
      causal_relations: [{ target_memory_ref: refOf(chunkA.chunk_id, 1) }],
    });
    const cycleResult = buildLiveTransferArchive({
      documentId: "session-1",
      sourceChunks: chunks,
      memories: [a, b],
    });
    expect(cycleResult.ok).toBe(false);
    if (!cycleResult.ok) expect(cycleResult.errors.join(" ")).toContain("causal cycle");
  });

  it("rejects mismatched controller timestamp mappings", () => {
    const broken: LiveSourceChunk = { ...chunkA, timestamps: [] };
    const result = buildLiveTransferArchive({
      documentId: "session-1",
      sourceChunks: [broken],
      memories: [],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.join(" ")).toContain("timestamps length");
  });

  it("serializes deterministically with a sha256 hash", () => {
    const result = buildLiveTransferArchive({
      documentId: "session-1",
      sourceChunks: chunks,
      memories: [memory(refOf(chunkA.chunk_id, 1))],
    });
    if (!result.ok) throw new Error("bad fixture");
    const first = serializeTransferArchive(result.archive);
    const second = serializeTransferArchive(result.archive);
    expect(first).toEqual(second);
    expect(hashTransferArchive(first)).toMatch(/^sha256:[0-9a-f]{64}$/);
  });
});

/* ------------------------------------------------------------------ */
/* review                                                              */
/* ------------------------------------------------------------------ */

describe("formatLiveReview", () => {
  it("renders memories, citations, changes, and source", () => {
    const item = memory(refOf(chunkA.chunk_id, 1), { what: "reviewed memory" });
    const review = formatLiveReview({
      documentId: "session-1",
      sourceChunks: chunks,
      memories: [item],
      changes: { created: [item.ref], updated: [], removed: [] },
      importStatus: "not submitted",
    });
    expect(review).toContain("# Main-agent-live extraction review");
    expect(review).toContain("- Document: session-1");
    expect(review).toContain("reviewed memory");
    expect(review).toContain(chunkA.chunk_id);
    expect(review).toContain("Created: sha256:chunk-a#1");
    expect(review).toContain("## Source");
  });

  it("clarifies the current evidence chunk for a corrected memory", () => {
    const corrected = memory(refOf(chunkA.chunk_id, 1), {
      what: "corrected memory",
      source_refs: [
        { content_index: 0, chunk_id: chunkA.chunk_id },
        { content_index: 0, chunk_id: chunkB.chunk_id },
      ],
    });
    const review = formatLiveReview({
      documentId: "session-1",
      sourceChunks: chunks,
      memories: [corrected],
    });
    expect(review).toContain("### Chunk sha256:chunk-a");
    expect(review).toContain(`current evidence: ${chunkB.chunk_id}`);
  });

  it("renders new fields, invalidated marks, and open questions last", () => {
    const item = memory(refOf(chunkA.chunk_id, 1), {
      what: "reviewed memory",
      hindsight_text: "reviewed memory",
      labels: ["preference:x"],
      entities: ["Alice"],
      when: "2026-01-01",
      significance: "Guides tooling",
      supporting_items: ["/home/user/notes.md"],
      start: "2026-01-01",
      end: "2026-01-01",
    });
    const review = formatLiveReview({
      documentId: "session-1",
      sourceChunks: chunks,
      memories: [item],
      invalidatedRefs: [item.ref],
      questions: [
        {
          id: "q1",
          status: "open",
          question: "Was the date June 10 or June 11?",
          recorded: "Kept the less-specific date.",
        },
      ],
    });
    expect(review).toContain("[INVALIDATED]");
    expect(review).toContain("Hindsight: reviewed memory");
    expect(review).toContain("When: 2026-01-01 | Significance: Guides tooling");
    expect(review).toContain("Timing: 2026-01-01 .. 2026-01-01");
    expect(review).toContain("Labels: preference:x");
    expect(review).toContain("Supporting items: /home/user/notes.md");
    expect(review).toContain("## Open questions");
    expect(review).toContain("[q1] (open) Was the date June 10 or June 11?");
    expect(review).toContain("Recorded instead: Kept the less-specific date.");
    expect(review.trimEnd().endsWith("Recorded instead: Kept the less-specific date.")).toBe(true);
  });

  it("renders removal reasons and evidence", () => {
    const item = memory(refOf(chunkA.chunk_id, 1));
    const review = formatLiveReview({
      documentId: "session-1",
      sourceChunks: chunks,
      memories: [],
      changes: {
        created: [],
        updated: [],
        removed: [item.ref],
        removals: [
          {
            refs: [item.ref],
            reason: "corrected by the user",
            evidence_refs: [{ chunk_id: chunkA.chunk_id, content_index: 0 }],
          },
        ],
      },
    });
    expect(review).toContain("Removal reasons");
    expect(review).toContain("corrected by the user");
  });

  it("renders source excerpts as kind-prefixed text", () => {
    const shaped: LiveSourceChunk = {
      chunk_id: "sha256:chunk-shaped",
      content: [
        {
          index: 0,
          id: "e-shaped",
          kind: "user",
          timestamp: "2026-03-01T00:00:00.000Z",
          text: "shaped source text",
        },
      ],
      source_units: [{ message_index: 0 }],
      entry_ids: ["e-shaped"],
      timestamps: ["2026-03-01T00:00:00.000Z"],
    };
    const review = formatLiveReview({
      documentId: "session-1",
      sourceChunks: [shaped],
      memories: [],
    });
    expect(review).toContain("user: shaped source text");
  });
});

/**
 * Stored labels can come from an earlier bank vocabulary, so the archive builder
 * keeps only those the current definitions still accept. Every accepted kind
 * (enum, text, map) must survive; only a label whose group is gone or whose
 * top-level enum value is no longer enumerated is obsolete.
 */
describe("stored label validation in the archive", () => {
  it("keeps accepted enum, text, and map labels and drops obsolete enum values", () => {
    const groups = normalizeEntityLabels([
      { key: "sentiment", type: "value", tag: true, values: [{ value: "positive" }] },
      { key: "topic", type: "text", tag: true },
      {
        key: "person",
        type: "map",
        fields: { role: { type: "value", values: [{ value: "dev" }] } },
      },
    ]);
    if (!groups.ok) throw new Error("bad fixture");
    const item = memory(refOf(chunkA.chunk_id, 1), {
      entities: ["Alice"],
      labels: ["sentiment:positive", "topic:math", "person:role:dev", "sentiment:notavalidvalue"],
    });
    const result = buildLiveTransferArchive({
      documentId: "session-1",
      sourceChunks: [chunkA],
      memories: [item],
      baseTags: ["session:session-1"],
      labelGroups: groups.groups,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const fact = result.archive.documents[0]?.facts[0];
    // Text and map labels are valid definitions, not obsolete names.
    expect(fact?.entities).toEqual([
      "sentiment:positive",
      "topic:math",
      "person:role:dev",
      "Alice",
    ]);
    // Tags are derived from the same validated set, so they stay consistent.
    expect(fact?.tags).toEqual(["session:session-1", "sentiment:positive", "topic:math"]);
    expect(fact?.tags).not.toContain("sentiment:notavalidvalue");
    expect(fact?.entities).not.toContain("sentiment:notavalidvalue");
  });
});
