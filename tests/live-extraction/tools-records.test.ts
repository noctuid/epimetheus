/**
 * Behavior tests for the live memory-tool record contract: the normalized
 * record fields, label separation, find ordering/run selection, full reads,
 * removal durability, and earlier-only causal targets.
 *
 * These drive the real `createLiveMemoryTools` dispatcher.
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
  entry("e3", "2026-03-01T00:00:00.000Z", "current source with /home/user/notes/asr.md mentioned"),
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

function labelGroups() {
  const result = normalizeEntityLabels([
    { key: "sentiment", type: "value", tag: true, values: [{ value: "positive" }] },
  ]);
  if (!result.ok) throw new Error("bad fixture");
  return result.groups;
}

function setup(
  overrides: { priorMemories?: LiveMemory[]; committedBlocks?: LiveCommittedBlock[] } = {}
) {
  return createLiveMemoryTools({
    priorMemories: overrides.priorMemories ?? [],
    sourceChunks,
    currentChunk,
    committedBlocks: overrides.committedBlocks ?? [],
    currentBankLabelGroups: labelGroups(),
  });
}

function createdRef(result: { details: Record<string, unknown> }): LiveMemoryRef {
  const refs = result.details.refs;
  if (!Array.isArray(refs) || refs.length === 0) throw new Error("no ref returned");
  return refs[0] as LiveMemoryRef;
}

describe("degenerate fact text", () => {
  for (const text of ["...", "…", "---", "*", "  ", ".,;:!?"]) {
    it(`rejects punctuation/whitespace-only text ${JSON.stringify(text)}`, () => {
      const tools = setup();
      const result = tools.execute("hindsight_upsert_memories", {
        memories: [inputMemory({ what: text })],
      });
      expect(result.details.ok).toBe(false);
      expect(String(result.details.error)).toContain("real text");
      // Nothing was staged: the dropped fact never becomes a committed memory.
      tools.execute("hindsight_finalize_turn", {});
      expect(tools.getResult()?.memories ?? []).toEqual([]);
    });
  }

  it("accepts text that only starts with punctuation", () => {
    const tools = setup();
    expect(
      tools.execute("hindsight_upsert_memories", {
        memories: [inputMemory({ what: "- the user prefers local models" })],
      }).details.ok
    ).toBe(true);
  });
});

describe("open enum label fields", () => {
  it("accepts any value for a map leaf declared value-typed with no values", () => {
    const groups = normalizeEntityLabels([
      {
        key: "person",
        type: "map",
        fields: { nickname: { type: "value" } },
      },
    ]);
    if (!groups.ok) throw new Error(groups.errors.join("; "));
    const tools = createLiveMemoryTools({
      priorMemories: [],
      sourceChunks,
      currentChunk,
      committedBlocks: [],
      currentBankLabelGroups: groups.groups,
    });
    const result = tools.execute("hindsight_upsert_memories", {
      memories: [inputMemory({ what: "Al is called Big Al.", entities: ["person:nickname:Al"] })],
    });
    expect(result.details.ok).toBe(true);
    expect(tools.execute("hindsight_finalize_turn", {}).details.ok).toBe(true);
    expect(tools.getResult()?.memories[0]?.entities).toEqual(["person:nickname:Al"]);
  });
});

describe("derived temporal fields", () => {
  it("derives day anchors and the day window from a day value", () => {
    const tools = setup();
    const result = tools.execute("hindsight_upsert_memories", {
      memories: [inputMemory({ start: "2026-03-01", end: "2026-03-01" })],
    });
    expect(result.details.ok).toBe(true);
    tools.execute("hindsight_finalize_turn", {});
    const memory = tools.getResult()?.memories[0];
    expect(memory?.start).toBe("2026-03-01");
    expect(memory?.end).toBe("2026-03-01");
    expect(memory?.when).toBe("March 1, 2026");
    expect(memory?.occurred_start).toBe("2026-03-01T00:00:00Z");
    expect(memory?.occurred_end).toBe("2026-03-01T00:00:00Z");
    expect(memory?.possible_earliest).toBe("2026-03-01T00:00:00Z");
    // The window is capped at the citing message's timestamp.
    expect(memory?.possible_latest).toBe("2026-03-01T00:00:00.000Z");
  });

  it("treats an exact midnight timestamp as a point, not a day anchor", () => {
    const tools = setup();
    const result = tools.execute("hindsight_upsert_memories", {
      memories: [
        inputMemory({
          start: "2026-03-01T00:00:00Z",
          end: "2026-03-01T00:00:00Z",
        }),
      ],
    });
    expect(result.details.ok).toBe(true);
    tools.execute("hindsight_finalize_turn", {});
    const memory = tools.getResult()?.memories[0];
    expect(memory?.when).toBe("March 1, 2026 at 12:00am");
    expect(memory?.occurred_start).toBe("2026-03-01T00:00:00Z");
    expect(memory?.occurred_end).toBe("2026-03-01T00:00:00Z");
    expect(memory?.possible_earliest).toBeNull();
    expect(memory?.possible_latest).toBeNull();
  });
});

describe("hindsight_upsert_memories record fields", () => {
  it("accepts the normalized record fields and assembles hindsight_text", () => {
    const tools = setup();
    const result = tools.execute("hindsight_upsert_memories", {
      memories: [
        inputMemory({
          what: "The user prefers local models.",
          start: "2026-03-01",
          end: "2026-03-01",
          where: "Seattle",
          significance: "Guides tooling choices",
          supporting_items: ["/home/user/notes/asr.md"],
          labels: ["sentiment:positive"],
        }),
      ],
    });
    expect(result.details.ok).toBe(true);
    tools.execute("hindsight_finalize_turn", {});
    const memory = tools.getResult()?.memories[0];
    expect(memory?.when).toBe("March 1, 2026");
    expect(memory?.where).toBe("Seattle");
    expect(memory?.significance).toBe("Guides tooling choices");
    expect(memory?.supporting_items).toEqual(["/home/user/notes/asr.md"]);
    expect(memory?.labels).toEqual(["sentiment:positive"]);
    expect(memory?.possible_earliest).toBe("2026-03-01T00:00:00Z");
    expect(memory?.hindsight_text).toBe(
      "The user prefers local models. | When: March 1, 2026 | Where: Seattle | " +
        "Guides tooling choices"
    );
  });

  it("rejects the dropped temporal_precision field", () => {
    const tools = setup();
    const result = tools.execute("hindsight_upsert_memories", {
      memories: [inputMemory({ temporal_precision: null })],
    });
    expect(result.details.ok).toBe(false);
    expect(String(result.details.error)).toContain("unexpected field");
  });

  it("keeps ordinary label-looking entities out of vocabulary validation", () => {
    const tools = setup();
    const result = tools.execute("hindsight_upsert_memories", {
      memories: [inputMemory({ entities: ["sentiment:negative", "Alice"] })],
    });
    expect(result.details.ok).toBe(true);
    tools.execute("hindsight_finalize_turn", {});
    const memory = tools.getResult()?.memories[0];
    expect(memory?.entities).toEqual(["sentiment:negative", "Alice"]);
    expect(memory?.labels).toEqual([]);
  });

  it("fails the call for an invalid labels entry", () => {
    const tools = setup();
    const result = tools.execute("hindsight_upsert_memories", {
      memories: [inputMemory({ labels: ["sentiment:negative"] })],
    });
    expect(result.details.ok).toBe(false);
    expect(String(result.details.error)).toContain("invalid configured label");
  });
});

describe("hindsight_read_memories full records", () => {
  it("returns the normalized record with all new fields", () => {
    const tools = setup();
    const ref = createdRef(
      tools.execute("hindsight_upsert_memories", {
        memories: [
          inputMemory({
            what: "readable memory",
            start: "2026-03-01",
            end: "2026-03-01",
            where: "the kitchen",
            significance: "Guides tooling",
            supporting_items: ["/home/user/notes/asr.md"],
            labels: ["sentiment:positive"],
          }),
        ],
      })
    );
    const result = tools.execute("hindsight_read_memories", { refs: [ref] });
    expect(result.details.ok).toBe(true);
    expect(result.content[0]?.text).toContain("where: the kitchen");
    const read = (result.details.reads as Array<{ memory: LiveMemory }>)[0];
    expect(read?.memory.hindsight_text).toContain("readable memory");
    expect(read?.memory.when).toBe("March 1, 2026");
    expect(read?.memory.where).toBe("the kitchen");
    expect(read?.memory.significance).toBe("Guides tooling");
    expect(read?.memory.supporting_items).toEqual(["/home/user/notes/asr.md"]);
    expect(read?.memory.labels).toEqual(["sentiment:positive"]);
  });
});

describe("hindsight_find_memories ordering and search", () => {
  it("requires from_run and never lists the whole active set", () => {
    const tools = setup();
    for (const what of ["alpha thing", "beta thing"]) {
      tools.execute("hindsight_upsert_memories", { memories: [inputMemory({ what })] });
    }
    const result = tools.execute("hindsight_find_memories", {});
    expect(result.details.ok).toBe(false);
    expect(String(result.details.error)).toContain("from_run is required");
  });

  it("defaults to recent order and supports oldest within the run window", () => {
    const alpha = priorMemory(refOf(chunkA.chunk_id, 1), { what: "alpha thing" });
    const beta = priorMemory(refOf(chunkB.chunk_id, 2), { what: "beta thing" });
    const gamma = priorMemory(refOf(chunkB.chunk_id, 3), { what: "gamma thing" });
    const committed = [
      committedBlock("block-1", chunkA.chunk_id, {
        created: [alpha.ref],
        updated: [],
        removed: [],
      }),
      committedBlock("block-2", chunkB.chunk_id, { created: [beta.ref], updated: [], removed: [] }),
      committedBlock("block-3", chunkB.chunk_id, {
        created: [gamma.ref],
        updated: [],
        removed: [],
      }),
    ];
    const tools = setup({ priorMemories: [alpha, beta, gamma], committedBlocks: committed });
    const recent = tools.execute("hindsight_find_memories", { from_run: -3, window: true });
    expect((recent.details.memories as Array<{ what: string }>).map((m) => m.what)).toEqual([
      "gamma thing",
      "beta thing",
      "alpha thing",
    ]);
    const oldest = tools.execute("hindsight_find_memories", {
      from_run: -3,
      window: true,
      order: "oldest",
    });
    expect((oldest.details.memories as Array<{ what: string }>).map((m) => m.what)).toEqual([
      "alpha thing",
      "beta thing",
      "gamma thing",
    ]);
  });

  it("selects a specific committed run by id and reports it", () => {
    const priorA = priorMemory(refOf(chunkA.chunk_id, 1));
    const priorB = priorMemory(refOf(chunkB.chunk_id, 2));
    const committed = [
      committedBlock("block-1", chunkA.chunk_id, {
        created: [priorA.ref],
        updated: [],
        removed: [],
      }),
      committedBlock("block-2", chunkB.chunk_id, {
        created: [priorB.ref],
        updated: [],
        removed: [],
      }),
    ];
    const tools = setup({ priorMemories: [priorA, priorB], committedBlocks: committed });
    const result = tools.execute("hindsight_find_memories", { from_run: "block-1" });
    const refs = (result.details.memories as Array<{ ref: LiveMemoryRef }>).map((m) => m.ref);
    expect(refs).toEqual([priorA.ref]);
    expect(result.details.run_id).toBe("block-1");
  });

  it("rejects an unknown run id", () => {
    const tools = setup();
    const result = tools.execute("hindsight_find_memories", { from_run: "block-999" });
    expect(result.details.ok).toBe(false);
    expect(String(result.details.error)).toContain("unknown run id");
  });
});

describe("hindsight_find_memories backward run offsets", () => {
  // Three committed runs in source order; the third also updates an older record.
  const first = priorMemory(refOf(chunkA.chunk_id, 1));
  const second = priorMemory(refOf(chunkB.chunk_id, 2));
  const third = priorMemory(refOf(chunkB.chunk_id, 3));
  const committed = [
    committedBlock("block-1", chunkA.chunk_id, { created: [first.ref], updated: [], removed: [] }),
    committedBlock("block-2", chunkB.chunk_id, { created: [second.ref], updated: [], removed: [] }),
    committedBlock("block-3", chunkB.chunk_id, {
      created: [third.ref],
      updated: [first.ref],
      removed: [],
    }),
  ];
  const allPrior = [first, second, third];

  function refsOf(result: { details: Record<string, unknown> }): LiveMemoryRef[] {
    const memories = result.details.memories as Array<{ ref: LiveMemoryRef }>;
    return memories.map((memory) => memory.ref);
  }

  it("treats -1 as the previous successful run, like last", () => {
    const tools = setup({ priorMemories: allPrior, committedBlocks: committed });
    const offset = tools.execute("hindsight_find_memories", { from_run: -1 });
    const last = tools.execute("hindsight_find_memories", { from_run: "last" });
    expect(offset.details.ok).toBe(true);
    // The last run created `third` and updated `first`; recent order puts `third`
    // first because that is the turn that last changed it.
    expect(refsOf(offset)).toEqual([third.ref, first.ref]);
    expect(refsOf(offset)).toEqual(refsOf(last));
    expect(offset.details.run_id).toBe("block-3");
    expect(last.details.run_id).toBe("block-3");
  });

  it("returns only the run before that for -2 without a window", () => {
    const tools = setup({ priorMemories: allPrior, committedBlocks: committed });
    const result = tools.execute("hindsight_find_memories", { from_run: -2 });
    expect(refsOf(result)).toEqual([second.ref]);
    expect(result.details.run_id).toBe("block-2");
  });

  it("returns that run through -1 for -2 with window true, not the whole history", () => {
    // Four runs; `oldest` is created only in the first run and never touched again,
    // so a true last-2 window must exclude it while a whole-history window would not.
    const oldest = priorMemory(refOf(chunkA.chunk_id, 4));
    const runs = [
      committedBlock("block-0", chunkA.chunk_id, {
        created: [oldest.ref],
        updated: [],
        removed: [],
      }),
      ...committed,
    ];
    const tools = setup({ priorMemories: [oldest, ...allPrior], committedBlocks: runs });
    const key = (ref: LiveMemoryRef): string => `${ref.chunk_id}#${ref.memory_id}`;
    const result = tools.execute("hindsight_find_memories", { from_run: -2, window: true });
    const resultKeys = refsOf(result).map(key);
    expect(resultKeys).not.toContain(key(oldest.ref));
    expect(result.details.run_id).toBe("block-2");
    const deeper = tools.execute("hindsight_find_memories", { from_run: -4, window: true });
    const deeperKeys = refsOf(deeper).map(key);
    expect(deeperKeys).toContain(key(oldest.ref));
  });

  it("keeps the oldest ordering across a window", () => {
    const tools = setup({ priorMemories: allPrior, committedBlocks: committed });
    const result = tools.execute("hindsight_find_memories", {
      from_run: -2,
      window: true,
      order: "oldest",
    });
    expect(refsOf(result)).toEqual([second.ref, first.ref, third.ref]);
  });

  it("reaches further back with -3 and finds nothing beyond the first run", () => {
    const tools = setup({ priorMemories: allPrior, committedBlocks: committed });
    expect(refsOf(tools.execute("hindsight_find_memories", { from_run: -3 }))).toEqual([first.ref]);
    const beyond = tools.execute("hindsight_find_memories", { from_run: -4 });
    expect(beyond.details.ok).toBe(true);
    expect(beyond.details.memories).toEqual([]);
    expect(beyond.details.run_id).toBeNull();
    expect(beyond.content[0]?.text).toContain("No committed run exists at that offset");
  });

  it("still selects a specific run id", () => {
    const tools = setup({ priorMemories: allPrior, committedBlocks: committed });
    const result = tools.execute("hindsight_find_memories", { from_run: "block-1" });
    expect(refsOf(result)).toEqual([first.ref]);
    expect(result.details.run_id).toBe("block-1");
  });

  it("rejects 0 and positive offsets", () => {
    const tools = setup({ priorMemories: allPrior, committedBlocks: committed });
    for (const fromRun of [0, 1, 2]) {
      const result = tools.execute("hindsight_find_memories", { from_run: fromRun });
      expect(result.details.ok).toBe(false);
      expect(String(result.details.error)).toContain("not a usable offset");
    }
  });

  it("rejects window with a run id or without from_run", () => {
    const tools = setup({ priorMemories: allPrior, committedBlocks: committed });
    const withId = tools.execute("hindsight_find_memories", {
      from_run: "block-1",
      window: true,
    });
    expect(withId.details.ok).toBe(false);
    expect(String(withId.details.error)).toContain("negative from_run offset");
    const without = tools.execute("hindsight_find_memories", { window: true });
    expect(without.details.ok).toBe(false);
    expect(String(without.details.error)).toContain("from_run is required");
  });
});

describe("hindsight_remove_memories durable evidence and repair", () => {
  it("keeps reason and evidence in the change record", () => {
    const prior = priorMemory(refOf(chunkA.chunk_id, 1));
    const tools = setup({ priorMemories: [prior] });
    tools.execute("hindsight_remove_memories", {
      refs: [prior.ref],
      evidence_refs: [{ content_index: 0 }],
      reason: "corrected by the user",
    });
    tools.execute("hindsight_finalize_turn", {});
    const changes = tools.getResult()?.changes;
    expect(changes?.removed).toEqual([prior.ref]);
    expect(changes?.removals).toEqual([
      {
        refs: [prior.ref],
        reason: "corrected by the user",
        evidence_refs: [{ content_index: 0, chunk_id: currentChunk.chunk_id }],
      },
    ]);
  });

  it("reports causal dependents for explicit repair", () => {
    const prior = priorMemory(refOf(chunkA.chunk_id, 1));
    const tools = setup({ priorMemories: [prior] });
    const effectRef = createdRef(
      tools.execute("hindsight_upsert_memories", {
        memories: [
          inputMemory({ what: "effect", causal_relations: [{ target_memory_ref: prior.ref }] }),
        ],
      })
    );
    const result = tools.execute("hindsight_remove_memories", {
      refs: [prior.ref],
      evidence_refs: [{ content_index: 0 }],
      reason: "removed cause",
    });
    expect(result.details.ok).toBe(true);
    // The dependent is returned with the causal link that now dangles, so the
    // model can rewrite it in one step.
    expect(result.details.dependents).toEqual([
      { ref: effectRef, causal_relations: [{ target_memory_ref: prior.ref }] },
    ]);
  });
});

describe("causal targets may be mentioned later", () => {
  it("keeps an updated prior cause earlier than a newly created effect", () => {
    const cause = priorMemory(refOf(chunkA.chunk_id, 5));
    const tools = setup({ priorMemories: [cause] });
    expect(
      tools.execute("hindsight_upsert_memories", {
        memories: [inputMemory({ ref: cause.ref, what: "updated cause" })],
      }).details.ok
    ).toBe(true);
    // The updated cause keeps its birth position, so its old local id is never
    // compared with the new effect's local id.
    const result = tools.execute("hindsight_upsert_memories", {
      memories: [
        inputMemory({
          what: "effect",
          causal_relations: [{ target_memory_ref: cause.ref }],
        }),
      ],
    });
    expect(result.details.ok).toBe(true);
    expect(tools.execute("hindsight_finalize_turn", {}).details.ok).toBe(true);
  });

  it("accepts a cause recorded after its effect", () => {
    const tools = setup();
    const firstRef = createdRef(
      tools.execute("hindsight_upsert_memories", { memories: [inputMemory({ what: "first" })] })
    );
    const secondRef = createdRef(
      tools.execute("hindsight_upsert_memories", { memories: [inputMemory({ what: "second" })] })
    );
    // `first` is id 1, `second` is id 2; the conversation may mention a cause
    // later than what it caused, so making `first` depend on `second` is
    // accepted as long as the graph stays acyclic.
    const result = tools.execute("hindsight_upsert_memories", {
      memories: [
        inputMemory({
          ref: firstRef,
          what: "first",
          causal_relations: [{ target_memory_ref: secondRef }],
        }),
      ],
    });
    expect(result.details.ok).toBe(true);
    expect(tools.execute("hindsight_finalize_turn", {}).details.ok).toBe(true);
    const first = tools
      .getResult()
      ?.memories.find((memory) => memory.ref.memory_id === firstRef.memory_id);
    expect(first?.causal_relations).toEqual([{ target_memory_ref: secondRef }]);
  });

  it("lets an updated old memory cite an earlier run's later-chunk cause", () => {
    const first = priorMemory(refOf(chunkA.chunk_id, 1));
    const later = priorMemory(refOf(chunkB.chunk_id, 1));
    const tools = setup({ priorMemories: [first, later] });
    const result = tools.execute("hindsight_upsert_memories", {
      memories: [
        inputMemory({
          ref: first.ref,
          what: "updated first",
          causal_relations: [{ target_memory_ref: later.ref }],
        }),
      ],
    });
    expect(result.details.ok).toBe(true);
    expect(tools.execute("hindsight_finalize_turn", {}).details.ok).toBe(true);
  });

  it("accepts an earlier same-chunk cause", () => {
    const tools = setup();
    const firstRef = createdRef(
      tools.execute("hindsight_upsert_memories", { memories: [inputMemory({ what: "first" })] })
    );
    const result = tools.execute("hindsight_upsert_memories", {
      memories: [
        inputMemory({
          what: "second",
          causal_relations: [{ target_memory_ref: firstRef }],
        }),
      ],
    });
    expect(result.details.ok).toBe(true);
    expect(tools.execute("hindsight_finalize_turn", {}).details.ok).toBe(true);
  });
});

describe("evidence citations", () => {
  it("refuses removal evidence that cites thinking content", () => {
    const thinkingChunk = liveChunk("sha256:chunk-thinking", [
      { entry_id: "t1", timestamp: null, kind: "thinking", text: "internal reasoning" },
    ]);
    const prior = priorMemory(refOf(chunkA.chunk_id, 1));
    const tools = createLiveMemoryTools({
      priorMemories: [prior],
      sourceChunks: [chunkA, thinkingChunk],
      currentChunk: thinkingChunk,
      committedBlocks: [],
      currentBankLabelGroups: labelGroups(),
    });
    const result = tools.execute("hindsight_remove_memories", {
      refs: [prior.ref],
      evidence_refs: [{ content_index: 0 }],
      reason: "x",
    });
    expect(result.details.ok).toBe(false);
    expect(String(result.details.error)).toContain("thinking");
  });
});

describe("citation excerpts", () => {
  it("renders the cited entry's text prefixed by its kind", () => {
    const shapedChunk: LiveSourceChunk = {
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
    const tools = createLiveMemoryTools({
      priorMemories: [],
      sourceChunks: [shapedChunk],
      currentChunk: shapedChunk,
      committedBlocks: [],
      currentBankLabelGroups: labelGroups(),
    });
    const ref = createdRef(
      tools.execute("hindsight_upsert_memories", {
        memories: [inputMemory({ what: "shaped memory", source_refs: [{ content_index: 0 }] })],
      })
    );
    const result = tools.execute("hindsight_read_memories", { refs: [ref] });
    const read = (result.details.reads as Array<{ citations: Array<{ excerpt: string }> }>)[0];
    expect(read?.citations[0]?.excerpt).toBe("user: shaped source text");
  });
});

describe("live tool surface", () => {
  it("offers no question-recording tool", () => {
    const tools = setup();
    expect(tools.tools.map((tool) => tool.name)).toEqual([
      "hindsight_find_memories",
      "hindsight_read_memories",
      "hindsight_upsert_memories",
      "hindsight_remove_memories",
      "hindsight_finalize_turn",
    ]);
    const result = tools.execute("hindsight_record_questions", { questions: [] });
    expect(result.details.ok).toBe(false);
    expect(String(result.details.error)).toContain("not available");
  });
});
