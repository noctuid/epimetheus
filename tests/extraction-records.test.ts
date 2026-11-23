/**
 * Behavior tests for extractor memory validation.
 */

import { describe, expect, it } from "bun:test";
import {
  assembleHindsightText,
  MemoryValidationError,
  validateMemory,
  validateMemorySet,
} from "../src/extraction/records";
import type { ExtractionSourceEntry, SourceChunk } from "../src/extraction/types";

function entry(timestamp: string, text: string): ExtractionSourceEntry {
  return { timestamp, message: { role: "user", content: [{ type: "text", text }] } };
}

function chunk(chunkId: string, entries: ExtractionSourceEntry[]): SourceChunk {
  return {
    chunk_id: chunkId,
    content: entries,
    source_units: entries.map((_, messageIndex) => ({ message_index: messageIndex })),
  };
}

const chunkA = chunk("sha256:chunk-a", [
  entry("2026-01-01T00:00:00.000Z", "first source"),
  entry("2026-01-02T00:00:00.000Z", "second source"),
]);
const chunkB = chunk("sha256:chunk-b", [entry("2026-02-01T00:00:00.000Z", "cross source")]);
const chunks: SourceChunk[] = [chunkA, chunkB];

function validMemory(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 1,
    what: "The user prefers lightweight local speech recognition models.",
    start: null,
    end: null,
    where: null,
    significance: null,
    supporting_items: [],
    fact_type: "experience",
    context: "Discussion of local speech recognition",
    source_refs: [{ content_index: 0 }],
    entities: ["Parakeet"],
    labels: [],
    causal_relations: [],
    ...overrides,
  };
}

describe("validateMemory", () => {
  it("returns a normalized valid local memory", () => {
    const memory = validateMemory(validMemory(), chunks, 0);
    expect(memory).toEqual({
      id: 1,
      what: "The user prefers lightweight local speech recognition models.",
      when: null,
      where: null,
      significance: null,
      hindsight_text: "The user prefers lightweight local speech recognition models.",
      supporting_items: [],
      fact_type: "experience",
      context: "Discussion of local speech recognition",
      source_refs: [{ content_index: 0 }],
      start: null,
      end: null,
      occurred_start: null,
      occurred_end: null,
      possible_earliest: null,
      possible_latest: null,
      entities: ["Parakeet"],
      labels: [],
      causal_relations: [],
    });
  });

  it("rejects controller-owned fields", () => {
    for (const field of [
      "tags",
      "chunk_index",
      "mentioned_at",
      "hindsight_text",
      "temporal_precision",
      "when",
      "occurred_start",
      "possible_earliest",
    ]) {
      expect(() => validateMemory(validMemory({ [field]: "x" }), chunks, 0)).toThrow(
        MemoryValidationError
      );
    }
  });

  it("rejects non-positive or non-integer ids", () => {
    for (const id of [0, -1, 1.5, "1", null]) {
      expect(() => validateMemory(validMemory({ id }), chunks, 0)).toThrow(MemoryValidationError);
    }
  });

  it("rejects empty or whitespace-only what and empty context", () => {
    expect(() => validateMemory(validMemory({ what: "" }), chunks, 0)).toThrow(
      MemoryValidationError
    );
    expect(() => validateMemory(validMemory({ what: "   " }), chunks, 0)).toThrow(
      MemoryValidationError
    );
    expect(() => validateMemory(validMemory({ context: "" }), chunks, 0)).toThrow(
      MemoryValidationError
    );
    expect(() => validateMemory(validMemory({ fact_type: "preference" }), chunks, 0)).toThrow(
      MemoryValidationError
    );
  });

  it("requires at least one source citation", () => {
    expect(() => validateMemory(validMemory({ source_refs: [] }), chunks, 0)).toThrow(
      MemoryValidationError
    );
    expect(() => validateMemory(validMemory({ source_refs: undefined }), chunks, 0)).toThrow(
      MemoryValidationError
    );
  });

  it("rejects out-of-range chunk-local citations", () => {
    expect(() =>
      validateMemory(validMemory({ source_refs: [{ content_index: 5 }] }), chunks, 0)
    ).toThrow(MemoryValidationError);
    expect(() =>
      validateMemory(validMemory({ source_refs: [{ content_index: -1 }] }), chunks, 0)
    ).toThrow(MemoryValidationError);
  });

  it("refuses citations to thinking entries", () => {
    const thinkingChunk = chunk("sha256:chunk-thinking", [
      { kind: "thinking", text: "internal reasoning" },
    ]);
    expect(() =>
      validateMemory(validMemory({ source_refs: [{ content_index: 0 }] }), [thinkingChunk], 0)
    ).toThrow(MemoryValidationError);
  });

  it("accepts a cited fragment's chunk-local position", () => {
    const memory = validateMemory(
      validMemory({ source_refs: [{ content_index: 0 }, { content_index: 1 }] }),
      chunks,
      0
    );
    expect(memory.source_refs).toEqual([{ content_index: 0 }, { content_index: 1 }]);
  });

  it("accepts supplied cross-chunk evidence only when approved", () => {
    const crossRef = { chunk_id: "sha256:chunk-b", content_index: 0 };
    expect(() => validateMemory(validMemory({ source_refs: [crossRef] }), chunks, 0)).toThrow(
      MemoryValidationError
    );
    const memory = validateMemory(validMemory({ source_refs: [crossRef] }), chunks, 0, [crossRef]);
    expect(memory.source_refs).toEqual([crossRef]);
  });

  it("rejects citations to unknown chunks and invalid source_ref fields", () => {
    expect(() =>
      validateMemory(
        validMemory({ source_refs: [{ chunk_id: "sha256:missing", content_index: 0 }] }),
        chunks,
        0,
        [{ chunk_id: "sha256:missing", content_index: 0 }]
      )
    ).toThrow(MemoryValidationError);
    expect(() =>
      validateMemory(validMemory({ source_refs: [{ content_index: 0, fragment: "x" }] }), chunks, 0)
    ).toThrow(MemoryValidationError);
  });

  it("accepts redundant local chunk ids", () => {
    const memory = validateMemory(
      validMemory({ source_refs: [{ chunk_id: "sha256:chunk-a", content_index: 1 }] }),
      chunks,
      0
    );
    expect(memory.source_refs).toEqual([{ content_index: 1, chunk_id: "sha256:chunk-a" }]);
  });

  describe("descriptive dimensions", () => {
    it("assembles hindsight_text from the derived when, where, and significance", () => {
      const memory = validateMemory(
        validMemory({
          start: "2026-03-01",
          end: "2026-03-01",
          where: "the kitchen",
          significance: "Guides tooling choices",
        }),
        chunks,
        0
      );
      expect(memory.when).toBe("March 1, 2026");
      expect(memory.where).toBe("the kitchen");
      expect(memory.hindsight_text).toBe(
        "The user prefers lightweight local speech recognition models. | " +
          "When: March 1, 2026 | Where: the kitchen | " +
          "Guides tooling choices"
      );
    });

    it("keeps free-text timing in when with no bounds", () => {
      const memory = validateMemory(
        validMemory({ start: "sometime in my childhood", end: null }),
        chunks,
        0
      );
      expect(memory.when).toBe("sometime in my childhood");
      expect(memory.occurred_start).toBeNull();
      expect(memory.possible_earliest).toBeNull();
      expect(memory.possible_latest).toBeNull();
    });

    it("allows all temporal fields absent when there is no timing", () => {
      const memory = validateMemory(validMemory({}), chunks, 0);
      expect(memory.start).toBeNull();
      expect(memory.end).toBeNull();
      expect(memory.when).toBeNull();
      expect(memory.occurred_start).toBeNull();
      expect(memory.possible_latest).toBeNull();
    });

    it("drops empty and N/A dimensions", () => {
      const memory = validateMemory(validMemory({ where: "N/A", significance: "N/A" }), chunks, 0);
      expect(memory.where).toBeNull();
      expect(memory.significance).toBeNull();
      expect(memory.hindsight_text).toBe(memory.what);
    });

    it("puts the derived when in the When segment", () => {
      const memory = validateMemory(
        validMemory({
          start: "2026-03-01T15:20",
          end: "2026-03-01T15:20",
        }),
        chunks,
        0
      );
      expect(memory.hindsight_text).toContain("| When: March 1, 2026 at 3:20pm");
    });
  });

  describe("supporting items", () => {
    it("accepts URLs, absolute paths, and home-relative paths and dedupes", () => {
      const memory = validateMemory(
        validMemory({
          supporting_items: [
            "https://example.com/asr-writeup",
            "/home/user/notes/asr.md",
            "/home/user/notes/asr.md",
            "~/notes/asr.md",
          ],
        }),
        chunks,
        0
      );
      expect(memory.supporting_items).toEqual([
        "https://example.com/asr-writeup",
        "/home/user/notes/asr.md",
        "~/notes/asr.md",
      ]);
    });

    it("accepts an absolute path that appears in no cited source", () => {
      const memory = validateMemory(
        validMemory({ supporting_items: ["/tmp/not-cited-anywhere.md"] }),
        chunks,
        0
      );
      expect(memory.supporting_items).toEqual(["/tmp/not-cited-anywhere.md"]);
    });

    it("rejects relative paths and bare words", () => {
      for (const item of ["src/foo.ts", "path/to/file", "first source"]) {
        expect(() => validateMemory(validMemory({ supporting_items: [item] }), chunks, 0)).toThrow(
          "must be a URL, an absolute path, or a home-relative path"
        );
      }
    });

    it("keeps anchors out of hindsight_text", () => {
      const memory = validateMemory(
        validMemory({ supporting_items: ["https://example.com/asr-writeup"] }),
        chunks,
        0
      );
      expect(memory.hindsight_text).not.toContain("example.com");
    });
  });

  it("rejects empty entity and label names", () => {
    expect(() => validateMemory(validMemory({ entities: [""] }), chunks, 0)).toThrow(
      MemoryValidationError
    );
    expect(() => validateMemory(validMemory({ entities: [1] }), chunks, 0)).toThrow(
      MemoryValidationError
    );
    expect(() => validateMemory(validMemory({ labels: [""] }), chunks, 0)).toThrow(
      MemoryValidationError
    );
  });

  it("keeps entities and labels separate", () => {
    const memory = validateMemory(
      validMemory({
        entities: ["preference:purple", "Alice"],
        labels: ["preference:local-models"],
      }),
      chunks,
      0
    );
    expect(memory.entities).toEqual(["preference:purple", "Alice"]);
    expect(memory.labels).toEqual(["preference:local-models"]);
  });

  describe("causal relations", () => {
    it("accepts a local caused_by target", () => {
      const memory = validateMemory(
        validMemory({ causal_relations: [{ target_memory_id: 2 }] }),
        chunks,
        0
      );
      expect(memory.causal_relations).toEqual([{ target_memory_id: 2 }]);
    });

    it("rejects self targets and malformed relations", () => {
      expect(() =>
        validateMemory(validMemory({ causal_relations: [{ target_memory_id: 1 }] }), chunks, 0)
      ).toThrow(MemoryValidationError);
      expect(() =>
        validateMemory(
          validMemory({ causal_relations: [{ target_memory_id: 2, relation_type: "caused_by" }] }),
          chunks,
          0
        )
      ).toThrow(MemoryValidationError);
    });
  });
});

describe("assembleHindsightText", () => {
  it("drops empty and N/A segments directly", () => {
    expect(
      assembleHindsightText({
        what: "what",
        when: "N/A",
        where: "N/A",
        significance: "N/A",
        occurredStart: null,
      })
    ).toBe("what");
  });
});

describe("validateMemorySet", () => {
  it("validates a set and returns normalized memories", () => {
    const set = validateMemorySet(
      [validMemory({ id: 1 }), validMemory({ id: 2, causal_relations: [{ target_memory_id: 1 }] })],
      chunks,
      0
    );
    expect(set.map((memory) => memory.id)).toEqual([1, 2]);
  });

  it("rejects duplicate ids", () => {
    expect(() =>
      validateMemorySet([validMemory({ id: 1 }), validMemory({ id: 1 })], chunks, 0)
    ).toThrow(MemoryValidationError);
  });

  it("rejects dangling causal targets", () => {
    expect(() =>
      validateMemorySet(
        [validMemory({ id: 1, causal_relations: [{ target_memory_id: 9 }] })],
        chunks,
        0
      )
    ).toThrow(MemoryValidationError);
  });
});
