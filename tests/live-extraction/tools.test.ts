/**
 * Behavior tests for the live memory-tool dispatcher.
 *
 * These drive the real `createLiveMemoryTools` dispatcher (schema allowlist,
 * staging, validation, finalization) rather than reimplementing its logic.
 */

import { describe, expect, it } from "bun:test";
import { normalizeEntityLabels } from "../../src/extraction/labels";
import type { ExtractionSourceEntry } from "../../src/extraction/types";
import { createLiveMemoryTools } from "../../src/live-extraction/tools";
import type {
  LiveCommittedBlock,
  LiveMemory,
  LiveMemoryRef,
  LiveSourceChunk,
} from "../../src/live-extraction/types";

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
  entry("e1", "2026-01-01T00:00:00.000Z", "alpha source"),
]);
const chunkB = liveChunk("sha256:chunk-b", [
  entry("e2", "2026-02-01T00:00:00.000Z", "beta source"),
]);
const currentChunk = liveChunk("sha256:chunk-current", [
  entry("e3", "2026-03-01T00:00:00.000Z", "current source"),
]);
const sourceChunks: LiveSourceChunk[] = [chunkA, chunkB, currentChunk];

function refOf(chunkId: string, memoryId: number): LiveMemoryRef {
  return { chunk_id: chunkId, memory_id: memoryId };
}

function priorMemory(
  ref: LiveMemoryRef,
  overrides: Partial<Omit<LiveMemory, "ref">> = {}
): LiveMemory {
  const text = `prior ${ref.chunk_id}#${ref.memory_id}`;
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
    context: "prior context",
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

function inputMemory(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    what: "new memory",
    fact_type: "experience",
    context: "current context",
    source_refs: [{ content_index: 0 }],
    start: null,
    end: null,
    entities: [],
    causal_relations: [],
    ...overrides,
  };
}

function committedBlock(
  blockId: string,
  chunkId: string,
  changes: LiveCommittedBlock["changes"]
): LiveCommittedBlock {
  return { block_id: blockId, chunk_id: chunkId, changes };
}

interface SetupOverrides {
  priorMemories?: LiveMemory[];
  committedBlocks?: LiveCommittedBlock[];
  labelGroups?: ReturnType<typeof labelGroups>;
  pageSize?: number;
}

function setup(overrides: SetupOverrides = {}) {
  return createLiveMemoryTools({
    priorMemories: overrides.priorMemories ?? [],
    sourceChunks,
    currentChunk,
    committedBlocks: overrides.committedBlocks ?? [],
    currentBankLabelGroups: overrides.labelGroups ?? labelGroups(),
    pageSize: overrides.pageSize,
  });
}

function labelGroups() {
  const result = normalizeEntityLabels([
    { key: "sentiment", type: "value", tag: true, values: [{ value: "positive" }] },
  ]);
  if (!result.ok) throw new Error("bad fixture");
  return result.groups;
}

function createdRef(result: { details: Record<string, unknown> }): LiveMemoryRef {
  const refs = result.details.refs;
  if (!Array.isArray(refs) || refs.length === 0) throw new Error("no ref returned");
  return refs[0] as LiveMemoryRef;
}

/* ------------------------------------------------------------------ */
/* creation and references                                             */
/* ------------------------------------------------------------------ */

describe("hindsight_upsert_memories", () => {
  it("creates a memory with a stable controller-assigned ref", () => {
    const tools = setup();
    const result = tools.execute("hindsight_upsert_memories", { memories: [inputMemory()] });
    expect(result.details.ok).toBe(true);
    const ref = createdRef(result);
    expect(ref.chunk_id).toBe(currentChunk.chunk_id);
    expect(ref.memory_id).toBe(1);

    const finalized = tools.execute("hindsight_finalize_turn", {});
    expect(finalized.details.ok).toBe(true);
    expect(tools.finalized).toBe(true);

    const output = tools.getResult();
    expect(output).toBeDefined();
    expect(output?.memories.map((memory) => memory.what)).toEqual(["new memory"]);
    expect(output?.changes).toEqual({ created: [ref], updated: [], removed: [] });
  });

  it("rejects unknown/controller-owned fields", () => {
    for (const field of ["id", "tags", "mentioned_at", "chunk_index"]) {
      const tools = setup();
      const result = tools.execute("hindsight_upsert_memories", {
        memories: [inputMemory({ [field]: field === "id" ? 1 : "x" })],
      });
      expect(result.details.ok).toBe(false);
      expect(String(result.details.error)).toContain("unexpected field");
    }
  });

  it("requires current-turn evidence for new memories", () => {
    const tools = setup();
    const result = tools.execute("hindsight_upsert_memories", {
      memories: [inputMemory({ source_refs: [{ chunk_id: chunkA.chunk_id, content_index: 0 }] })],
    });
    expect(result.details.ok).toBe(false);
    expect(String(result.details.error)).toContain("current turn");
  });

  it("updates a known prior ref and keeps it stable", () => {
    const prior = priorMemory(refOf(chunkA.chunk_id, 1));
    const tools = setup({ priorMemories: [prior] });
    const result = tools.execute("hindsight_upsert_memories", {
      memories: [inputMemory({ ref: prior.ref, what: "corrected memory" })],
    });
    expect(result.details.ok).toBe(true);

    tools.execute("hindsight_finalize_turn", {});
    const output = tools.getResult();
    expect(output?.changes.updated).toEqual([prior.ref]);
    expect(output?.memories.map((memory) => memory.what)).toContain("corrected memory");
    expect(output?.memories.some((memory) => memory.ref.chunk_id === chunkA.chunk_id)).toBe(true);
  });

  it("rejects an update to an unknown ref", () => {
    const tools = setup();
    const result = tools.execute("hindsight_upsert_memories", {
      memories: [inputMemory({ ref: refOf(chunkA.chunk_id, 9) })],
    });
    expect(result.details.ok).toBe(false);
    expect(String(result.details.error)).toContain("unknown or removed");
  });

  it("rejects a self-referential cause", () => {
    const prior = priorMemory(refOf(chunkA.chunk_id, 1));
    const tools = setup({ priorMemories: [prior] });
    const result = tools.execute("hindsight_upsert_memories", {
      memories: [
        inputMemory({ ref: prior.ref, causal_relations: [{ target_memory_ref: prior.ref }] }),
      ],
    });
    expect(result.details.ok).toBe(false);
    expect(String(result.details.error)).toContain("cannot cause itself");
  });

  it("does not reuse a removed memory id within the operation", () => {
    const tools = setup();
    const first = createdRef(
      tools.execute("hindsight_upsert_memories", { memories: [inputMemory()] })
    );
    tools.execute("hindsight_remove_memories", {
      refs: [first],
      evidence_refs: [{ content_index: 0 }],
      reason: "not supported",
    });
    const second = createdRef(
      tools.execute("hindsight_upsert_memories", { memories: [inputMemory({ what: "later" })] })
    );
    expect(second.memory_id).toBeGreaterThan(first.memory_id);
  });

  it("is atomic per call", () => {
    const tools = setup();
    const before = tools.snapshot();
    const result = tools.execute("hindsight_upsert_memories", {
      memories: [inputMemory({ what: "valid" }), inputMemory({ what: "invalid", entities: [""] })],
    });
    expect(result.details.ok).toBe(false);
    expect(tools.snapshot().memories).toEqual(before.memories);
  });

  it("rejects invalid configured labels for new memories", () => {
    const tools = setup();
    const result = tools.execute("hindsight_upsert_memories", {
      memories: [inputMemory({ labels: ["sentiment:negative"] })],
    });
    expect(result.details.ok).toBe(false);
    expect(String(result.details.error)).toContain("invalid configured label");
  });

  it("accepts valid configured labels", () => {
    const tools = setup();
    const result = tools.execute("hindsight_upsert_memories", {
      memories: [inputMemory({ entities: ["Alice"], labels: ["sentiment:positive"] })],
    });
    expect(result.details.ok).toBe(true);
    tools.execute("hindsight_finalize_turn", {});
    const memory = tools.getResult()?.memories[0];
    expect(memory?.entities).toEqual(["Alice"]);
    expect(memory?.labels).toEqual(["sentiment:positive"]);
  });
});

/* ------------------------------------------------------------------ */
/* removal and causal repair                                           */
/* ------------------------------------------------------------------ */

describe("hindsight_remove_memories", () => {
  it("removes an unsupported prior record with current evidence", () => {
    const prior = priorMemory(refOf(chunkA.chunk_id, 1));
    const tools = setup({ priorMemories: [prior] });
    const result = tools.execute("hindsight_remove_memories", {
      refs: [prior.ref],
      evidence_refs: [{ content_index: 0 }],
      reason: "corrected by the user",
    });
    expect(result.details.ok).toBe(true);
    tools.execute("hindsight_finalize_turn", {});
    const output = tools.getResult();
    expect(output?.memories).toEqual([]);
    expect(output?.changes.removed).toEqual([prior.ref]);
  });

  it("requires current-turn removal evidence", () => {
    const prior = priorMemory(refOf(chunkA.chunk_id, 1));
    const tools = setup({ priorMemories: [prior] });
    const result = tools.execute("hindsight_remove_memories", {
      refs: [prior.ref],
      evidence_refs: [{ chunk_id: chunkA.chunk_id, content_index: 0 }],
      reason: "nope",
    });
    expect(result.details.ok).toBe(false);
    expect(String(result.details.error)).toContain("current turn");
  });

  it("allows a broken link to be repaired before finalization", () => {
    const prior = priorMemory(refOf(chunkA.chunk_id, 1));
    const tools = setup({ priorMemories: [prior] });
    const createResult = tools.execute("hindsight_upsert_memories", {
      memories: [
        inputMemory({
          what: "effect",
          causal_relations: [{ target_memory_ref: prior.ref }],
        }),
      ],
    });
    const effectRef = createdRef(createResult);
    tools.execute("hindsight_remove_memories", {
      refs: [prior.ref],
      evidence_refs: [{ content_index: 0 }],
      reason: "removed cause",
    });

    const broken = tools.execute("hindsight_finalize_turn", {});
    expect(broken.details.ok).toBe(false);
    expect(String(broken.details.error)).toContain("does not exist");

    // The repair happens in the model's next response, which clears the
    // response-scoped failure ledger.
    tools.beginResponse();
    tools.execute("hindsight_upsert_memories", {
      memories: [inputMemory({ ref: effectRef, what: "effect", causal_relations: [] })],
    });
    const repaired = tools.execute("hindsight_finalize_turn", {});
    expect(repaired.details.ok).toBe(true);
  });

  it("rejects a cause that would form a cycle", () => {
    const prior = priorMemory(refOf(chunkA.chunk_id, 1));
    const tools = setup({ priorMemories: [prior] });
    const createResult = tools.execute("hindsight_upsert_memories", {
      memories: [
        inputMemory({ what: "effect", causal_relations: [{ target_memory_ref: prior.ref }] }),
      ],
    });
    const effectRef = createdRef(createResult);
    // Mention order is not causal order, so the link itself is accepted; it is
    // the cycle (prior -> effect -> prior) that finalize rejects.
    const result = tools.execute("hindsight_upsert_memories", {
      memories: [
        inputMemory({
          ref: prior.ref,
          what: "now depends",
          causal_relations: [{ target_memory_ref: effectRef }],
        }),
      ],
    });
    expect(result.details.ok).toBe(true);
    const finalized = tools.execute("hindsight_finalize_turn", {});
    expect(finalized.details.ok).toBe(false);
    expect(String(finalized.details.error)).toContain("causal cycle");
  });

  it("accepts a cross-chunk cause", () => {
    const prior = priorMemory(refOf(chunkA.chunk_id, 1));
    const tools = setup({ priorMemories: [prior] });
    tools.execute("hindsight_upsert_memories", {
      memories: [
        inputMemory({
          what: "effect",
          causal_relations: [{ target_memory_ref: prior.ref }],
        }),
      ],
    });
    expect(tools.execute("hindsight_finalize_turn", {}).details.ok).toBe(true);
    const effect = tools.getResult()?.memories.find((memory) => memory.what === "effect");
    expect(effect?.causal_relations).toEqual([{ target_memory_ref: prior.ref }]);
  });
});

/* ------------------------------------------------------------------ */
/* search and read                                                     */
/* ------------------------------------------------------------------ */

describe("hindsight_find_memories", () => {
  it("lists and paginates", () => {
    const alpha = priorMemory(refOf(chunkA.chunk_id, 1), { what: "alpha thing" });
    const beta = priorMemory(refOf(chunkA.chunk_id, 2), { what: "beta thing" });
    const gamma = priorMemory(refOf(chunkA.chunk_id, 3), { what: "gamma thing" });
    const committed = [
      committedBlock("block-1", chunkA.chunk_id, {
        created: [alpha.ref, beta.ref, gamma.ref],
        updated: [],
        removed: [],
      }),
    ];
    const tools = setup({
      pageSize: 2,
      priorMemories: [alpha, beta, gamma],
      committedBlocks: committed,
    });

    const first = tools.execute("hindsight_find_memories", { from_run: "block-1" });
    expect(first.details.ok).toBe(true);
    expect((first.details.memories as unknown[]).length).toBe(2);
    expect(first.details.next_cursor).toBe("2");

    const second = tools.execute("hindsight_find_memories", { from_run: "block-1", cursor: "2" });
    expect((second.details.memories as unknown[]).length).toBe(1);
    expect(second.details.next_cursor).toBeNull();
  });

  it("returns only the previous successful block's active changes for from_run last", () => {
    const prior = priorMemory(refOf(chunkA.chunk_id, 1));
    const other = priorMemory(refOf(chunkB.chunk_id, 2));
    const committed = [
      committedBlock("block-1", chunkA.chunk_id, {
        created: [prior.ref],
        updated: [],
        removed: [],
      }),
      committedBlock("block-2", chunkB.chunk_id, {
        created: [other.ref],
        updated: [],
        removed: [],
      }),
    ];
    const tools = setup({ priorMemories: [prior, other], committedBlocks: committed });
    const result = tools.execute("hindsight_find_memories", { from_run: "last" });
    const refs = (result.details.memories as Array<{ ref: LiveMemoryRef }>).map((m) => m.ref);
    expect(refs).toEqual([other.ref]);
  });

  it("returns an empty list for a last block with no changes", () => {
    const prior = priorMemory(refOf(chunkA.chunk_id, 1));
    const committed = [
      committedBlock("block-1", chunkA.chunk_id, {
        created: [prior.ref],
        updated: [],
        removed: [],
      }),
      committedBlock("block-2", chunkB.chunk_id, { created: [], updated: [], removed: [] }),
    ];
    const tools = setup({ priorMemories: [prior], committedBlocks: committed });
    const result = tools.execute("hindsight_find_memories", { from_run: "last" });
    expect(result.details.memories).toEqual([]);
  });

  it("orders recent by staged changes then committed blocks", () => {
    const prior = priorMemory(refOf(chunkA.chunk_id, 1));
    const other = priorMemory(refOf(chunkB.chunk_id, 2));
    const committed = [
      committedBlock("block-1", chunkA.chunk_id, {
        created: [prior.ref],
        updated: [],
        removed: [],
      }),
      committedBlock("block-2", chunkB.chunk_id, {
        created: [other.ref],
        updated: [],
        removed: [],
      }),
    ];
    const tools = setup({ priorMemories: [prior, other], committedBlocks: committed });
    // A staged change to a run's record surfaces before that window's untouched ones.
    tools.execute("hindsight_upsert_memories", {
      memories: [inputMemory({ ref: prior.ref, what: "newest" })],
    });
    const result = tools.execute("hindsight_find_memories", {
      from_run: -2,
      window: true,
      order: "recent",
    });
    const texts = (result.details.memories as Array<{ what: string }>).map((m) => m.what);
    expect(texts[0]).toBe("newest");
    expect(texts).toHaveLength(2);
  });
});

describe("lenient tool arguments", () => {
  it("reads string booleans and numeric-string offsets like real types", () => {
    const prior = priorMemory(refOf(chunkA.chunk_id, 1));
    const other = priorMemory(refOf(chunkB.chunk_id, 2));
    const committed = [
      committedBlock("block-1", chunkA.chunk_id, {
        created: [prior.ref],
        updated: [],
        removed: [],
      }),
      committedBlock("block-2", chunkB.chunk_id, {
        created: [other.ref],
        updated: [],
        removed: [],
      }),
    ];
    const tools = setup({ priorMemories: [prior, other], committedBlocks: committed });
    const result = tools.execute("hindsight_find_memories", {
      from_run: "-2",
      window: "true",
    });
    expect(result.details.ok).not.toBe(false);
    expect(result.details.memories).toHaveLength(2);
  });

  it("reads JSON-string arrays and string numbers in refs like real types", () => {
    const prior = priorMemory(refOf(chunkA.chunk_id, 1));
    const tools = setup({ priorMemories: [prior] });
    const asString = tools.execute("hindsight_read_memories", {
      refs: JSON.stringify([prior.ref]),
    });
    expect(asString.details.ok).toBe(true);
    const stringNumber = tools.execute("hindsight_read_memories", {
      refs: [{ chunk_id: prior.ref.chunk_id, memory_id: String(prior.ref.memory_id) }],
    });
    expect(stringNumber.details.ok).toBe(true);
  });

  it("keeps a JSON __proto__ key visible to the exact-key guard", () => {
    const tools = setup();
    const result = tools.execute(
      "hindsight_finalize_turn",
      JSON.parse('{"__proto__":{"extra":true}}')
    );
    expect(result.details.ok).toBe(false);
    expect(String(result.details.error)).toContain('unexpected field "__proto__"');
    expect(tools.finalized).toBe(false);
  });
});

describe("hindsight_read_memories", () => {
  it("returns the record, cited excerpts, and causal dependents", () => {
    const prior = priorMemory(refOf(chunkA.chunk_id, 1));
    const tools = setup({ priorMemories: [prior] });
    tools.execute("hindsight_upsert_memories", {
      memories: [
        inputMemory({ what: "effect", causal_relations: [{ target_memory_ref: prior.ref }] }),
      ],
    });
    const result = tools.execute("hindsight_read_memories", { refs: [prior.ref] });
    expect(result.details.ok).toBe(true);
    const read = (
      result.details.reads as Array<{ citations: unknown[]; dependents: LiveMemoryRef[] }>
    )[0];
    expect(read?.citations.length).toBe(1);
    expect(read?.dependents).toHaveLength(1);
  });

  it("does not mutate staged state", () => {
    const tools = setup();
    tools.execute("hindsight_upsert_memories", { memories: [inputMemory()] });
    const before = tools.snapshot();
    tools.execute("hindsight_find_memories", {});
    tools.execute("hindsight_read_memories", { refs: [before.memories[0]?.ref as LiveMemoryRef] });
    expect(tools.snapshot()).toEqual(before);
  });
});

/* ------------------------------------------------------------------ */
/* finalization and isolation                                          */
/* ------------------------------------------------------------------ */

describe("upsert finalize parameter", () => {
  it("stages and finalizes the turn in one call", () => {
    const tools = setup();
    const result = tools.execute("hindsight_upsert_memories", {
      memories: [inputMemory()],
      finalize: true,
    });
    expect(result.details.ok).toBe(true);
    expect(result.details.finalized).toBe(true);
    expect(result.terminate).toBe(true);
    expect(tools.finalized).toBe(true);
    expect(tools.getResult()?.memories).toHaveLength(1);
  });

  it("leaves the turn open without finalize or with finalize false", () => {
    const tools = setup();
    tools.execute("hindsight_upsert_memories", { memories: [inputMemory()], finalize: false });
    expect(tools.finalized).toBe(false);
    tools.execute("hindsight_upsert_memories", { memories: [inputMemory({ what: "second" })] });
    expect(tools.execute("hindsight_finalize_turn", {}).details.ok).toBe(true);
  });

  it("rejects a non-boolean finalize", () => {
    const tools = setup();
    const result = tools.execute("hindsight_upsert_memories", {
      memories: [inputMemory()],
      finalize: "yes",
    });
    expect(result.details.ok).toBe(false);
    expect(tools.finalized).toBe(false);
  });

  it("accepts quoted JSON and string booleans from sloppy serialization", () => {
    const tools = setup();
    const result = tools.execute("hindsight_upsert_memories", {
      memories: JSON.stringify([inputMemory()]),
      finalize: "true",
    });
    expect(result.details.ok).toBe(true);
    expect(result.details.finalized).toBe(true);
    expect(tools.finalized).toBe(true);
    expect(tools.getResult()?.memories).toHaveLength(1);
  });

  it("restores the staged state when its own finalization fails", () => {
    const cause = priorMemory(refOf(chunkA.chunk_id, 1));
    const dependent = priorMemory(refOf(chunkA.chunk_id, 2), {
      causal_relations: [{ target_memory_ref: cause.ref }],
    });
    const tools = setup({ priorMemories: [cause, dependent] });
    tools.execute("hindsight_remove_memories", {
      refs: [cause.ref],
      evidence_refs: [{ content_index: 0 }],
      reason: "corrected",
    });
    const before = tools.snapshot();
    const result = tools.execute("hindsight_upsert_memories", {
      memories: [inputMemory({ what: "new effect" })],
      finalize: true,
    });
    // The upsert's own finalization fails on the dangling cause, so the whole
    // call is rolled back instead of leaving undisclosed staged creates behind.
    expect(result.details.ok).toBe(false);
    expect(String(result.details.error)).toContain("causal graph is invalid");
    expect(tools.snapshot()).toEqual(before);
    expect(tools.finalized).toBe(false);
  });
});

describe("hindsight_finalize_turn", () => {
  it("allows a zero-memory turn", () => {
    const tools = setup();
    const result = tools.execute("hindsight_finalize_turn", {});
    expect(result.details.ok).toBe(true);
    expect(tools.getResult()).toEqual({
      memories: [],
      changes: { created: [], updated: [], removed: [] },
    });
  });

  it("rejects mutations after finalization but allows reads", () => {
    const tools = setup();
    tools.execute("hindsight_finalize_turn", {});
    expect(
      tools.execute("hindsight_upsert_memories", { memories: [inputMemory()] }).details.ok
    ).toBe(false);
    expect(
      tools.execute("hindsight_remove_memories", {
        refs: [refOf(chunkA.chunk_id, 1)],
        evidence_refs: [{ content_index: 0 }],
        reason: "x",
      }).details.ok
    ).toBe(false);
    expect(tools.execute("hindsight_finalize_turn", {}).details.ok).toBe(false);
    expect(tools.execute("hindsight_find_memories", { from_run: "last" }).details.ok).toBe(true);
  });

  it("does not re-validate unchanged prior label names against the current vocabulary", () => {
    const prior = priorMemory(refOf(chunkA.chunk_id, 1), {
      entities: ["obsolete:value"],
    });
    const tools = setup({ priorMemories: [prior], labelGroups: labelGroups() });
    const result = tools.execute("hindsight_finalize_turn", {});
    expect(result.details.ok).toBe(true);
    expect(tools.getResult()?.memories[0]?.entities).toEqual(["obsolete:value"]);
  });

  it("rejects unknown, inherited, and codemode tool names", () => {
    const tools = setup();
    for (const name of ["bash", "read", "hindsight_recall", "codemode", "hindsight_foreign"]) {
      const result = tools.execute(name, {});
      expect(result.details.ok).toBe(false);
      expect(String(result.details.error)).toContain("not available");
    }
  });
});
