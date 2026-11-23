/**
 * Live-extraction source construction and validation.
 *
 * Exercises the real `prepareLiveSourceChunk` helper: every content block
 * becomes a labeled entry, `retainContent`/`toolFilter` do not apply, and tool
 * calls and results stay separate. No I/O or network calls.
 */

import { describe, expect, test } from "bun:test";
import type { HindsightConfig } from "../../src/config";
import type { SessionEntry } from "../../src/document";
import {
  assertValidLiveSourceChunk,
  hashLiveSourceChunk,
  isCitableSourceEntry,
  type LiveSourceChunkData,
  type LiveSourceEntry,
  liveSourceContentLengths,
  prepareLiveSourceChunk,
  sourceEntryIdsAfterBoundary,
  validateLiveSourceChunk,
  validateLiveSourceRef,
  validateLiveSourceRefs,
} from "../../src/live-extraction/source";
import { testConfig } from "../fixtures";

// Deliberately restrictive: live source must ignore retainContent and
// toolFilter and keep the full conversation view.
const config: Pick<HindsightConfig, "retainContent" | "strip" | "toolFilter"> = {
  retainContent: { assistant: ["text"], user: [], toolResult: [] },
  strip: { topLevel: [], message: [] },
  toolFilter: { toolCall: { exclude: ["read"] }, toolResult: { exclude: ["read"] } },
};

function messageEntry(
  id: string,
  timestamp: string,
  role: string,
  content: unknown,
  messageExtra: Record<string, unknown> = {}
): SessionEntry {
  return {
    type: "message",
    id,
    parentId: null,
    timestamp,
    message: { role, content, ...messageExtra },
  } as SessionEntry;
}

function textEntry(id: string, timestamp: string, role: string, text: string): SessionEntry {
  return messageEntry(id, timestamp, role, [{ type: "text", text }]);
}

function entriesOf(chunk: { content: unknown[] }): LiveSourceEntry[] {
  return chunk.content as unknown as LiveSourceEntry[];
}

describe("prepareLiveSourceChunk", () => {
  test("only known conversation roles are citable and carry content", () => {
    expect(isCitableSourceEntry(textEntry("u1", "2026-01-01T00:00:00Z", "user", "hi"))).toBe(true);
    for (const role of ["background", "toString", "constructor", "__proto__"]) {
      const entry = textEntry("x", "2026-01-01T00:00:00Z", role, "hi");
      expect(isCitableSourceEntry(entry)).toBe(false);
      expect(prepareLiveSourceChunk({ entries: [entry], entryIds: ["x"], config }).content).toEqual(
        []
      );
    }
  });

  const mixedEntries: SessionEntry[] = [
    textEntry("u1", "2026-01-01T00:00:00Z", "user", "hello"),
    messageEntry("a1", "2026-01-01T00:00:01Z", "assistant", [
      { type: "text", text: "world" },
      { type: "thinking", thinking: "pondering" },
      { type: "toolCall", id: "call-1", name: "read", arguments: { path: "/x" } },
    ]),
    messageEntry("t1", "2026-01-01T00:00:02Z", "toolResult", [{ type: "text", text: "contents" }]),
  ];

  test("labels every content block as its own entry with kind, id, and time", () => {
    const chunk = prepareLiveSourceChunk({
      entries: mixedEntries,
      entryIds: ["u1", "a1", "t1"],
      config,
    });
    const entries = entriesOf(chunk);
    expect(entries.map((entry) => entry.kind)).toEqual([
      "user",
      "assistant",
      "thinking",
      "tool-call",
      "tool-result",
    ]);
    expect(entries.map((entry) => entry.index)).toEqual([0, 1, 2, 3, 4]);
    expect(entries.map((entry) => entry.id)).toEqual(["u1", "a1", "a1", "a1", "t1"]);
    expect(entries.map((entry) => entry.text)).toEqual([
      "hello",
      "world",
      "pondering",
      'read({"path":"/x"})',
      "contents",
    ]);
    expect(entries.map((entry) => entry.timestamp)).toEqual([
      "2026-01-01T00:00:00Z",
      "2026-01-01T00:00:01Z",
      "2026-01-01T00:00:01Z",
      "2026-01-01T00:00:01Z",
      "2026-01-01T00:00:02Z",
    ]);
    expect(chunk.entry_ids).toEqual(["u1", "a1", "a1", "a1", "t1"]);
    expect(chunk.timestamps).toEqual([
      "2026-01-01T00:00:00Z",
      "2026-01-01T00:00:01Z",
      "2026-01-01T00:00:01Z",
      "2026-01-01T00:00:01Z",
      "2026-01-01T00:00:02Z",
    ]);
    expect(chunk.source_units).toHaveLength(5);
    expect(validateLiveSourceChunk(chunk)).toEqual([]);
  });

  test("ignores retainContent and toolFilter", () => {
    const chunk = prepareLiveSourceChunk({
      entries: mixedEntries,
      entryIds: ["u1", "a1", "t1"],
      config,
    });
    // A restrictive retainContent and an excluded tool still keep every entry.
    expect(chunk.content).toHaveLength(5);
  });

  test("keeps tool calls and results separate without copying call data", () => {
    const chunk = prepareLiveSourceChunk({
      entries: mixedEntries,
      entryIds: ["u1", "a1", "t1"],
      config,
    });
    const result = entriesOf(chunk)[4] as LiveSourceEntry;
    expect(result.kind).toBe("tool-result");
    expect(result.text).toBe("contents");
    expect(JSON.stringify(result)).not.toContain("call-1");
    expect(JSON.stringify(result)).not.toContain("_epimetheus");
  });

  test("honors configured strip fields", () => {
    const stripConfig = { ...config, strip: { topLevel: [], message: ["content"] } };
    const chunk = prepareLiveSourceChunk({
      entries: [textEntry("u1", "2026-01-01T00:00:00Z", "user", "hello")],
      entryIds: ["u1"],
      config: stripConfig,
    });
    expect(chunk.content).toEqual([]);
  });

  test("distinct identical turns do not collide", () => {
    const first = textEntry("u1", "2026-01-01T00:00:00Z", "user", "same text");
    const second = textEntry("u2", "2026-01-02T00:00:00Z", "user", "same text");
    const a = prepareLiveSourceChunk({ entries: [first], entryIds: ["u1"], config });
    const b = prepareLiveSourceChunk({ entries: [second], entryIds: ["u2"], config });
    expect(a.chunk_id).not.toBe(b.chunk_id);
  });

  test("rejects an entry id that is not on the branch", () => {
    const entries = [textEntry("u1", "2026-01-01T00:00:00Z", "user", "hello")];
    expect(() => prepareLiveSourceChunk({ entries, entryIds: ["missing"], config })).toThrow(
      /not present/
    );
  });
});

describe("file-wide source boundary", () => {
  function boundary(id: string, data: unknown = { version: 1 }): SessionEntry {
    return {
      type: "custom",
      id,
      parentId: null,
      timestamp: "2026-01-01T00:00:00Z",
      customType: "hindsight-ignore-prior",
      data,
    } as SessionEntry;
  }

  test("excludes source physically before the last marker", () => {
    const entries = [
      textEntry("u1", "2026-01-01T00:00:00Z", "user", "old"),
      textEntry("a1", "2026-01-01T00:00:01Z", "assistant", "old reply"),
      boundary("b1"),
      textEntry("u2", "2026-01-01T00:00:02Z", "user", "new"),
      textEntry("a2", "2026-01-01T00:00:03Z", "assistant", "new reply"),
    ];
    const chunk = prepareLiveSourceChunk({
      entries,
      entryIds: ["u1", "a1", "b1", "u2", "a2"],
      config,
      fullFileEntries: entries,
    });
    expect(chunk.entry_ids).toEqual(["u2", "a2"]);
  });

  test("uses the last of multiple markers", () => {
    const entries = [
      textEntry("u1", "2026-01-01T00:00:00Z", "user", "one"),
      boundary("b1"),
      textEntry("u2", "2026-01-01T00:00:01Z", "user", "two"),
      boundary("b2"),
      textEntry("u3", "2026-01-01T00:00:02Z", "user", "three"),
    ];
    const chunk = prepareLiveSourceChunk({
      entries,
      entryIds: ["u1", "b1", "u2", "b2", "u3"],
      config,
      fullFileEntries: entries,
    });
    expect(chunk.entry_ids).toEqual(["u3"]);
  });

  test("keeps an excluded call's result as its own entry without call data", () => {
    const call = messageEntry("a1", "2026-01-01T00:00:00Z", "assistant", [
      { type: "toolCall", id: "call-1", name: "read", arguments: { path: "/x" } },
    ]);
    const marker = boundary("b1");
    const result = messageEntry(
      "t1",
      "2026-01-01T00:00:02Z",
      "toolResult",
      [{ type: "text", text: "contents" }],
      { toolCallId: "call-1" }
    );
    const chunk = prepareLiveSourceChunk({
      entries: [call, marker, result],
      entryIds: ["a1", "b1", "t1"],
      config,
      fullFileEntries: [call, marker, result],
    });
    expect(chunk.entry_ids).toEqual(["t1"]);
    const entry = entriesOf(chunk)[0] as LiveSourceEntry;
    expect(entry.kind).toBe("tool-result");
    expect(entry.text).toBe("contents");
    expect(JSON.stringify(entry)).not.toContain("call-1");
  });

  test("throws on an unsupported marker version instead of extracting all source", () => {
    const entries = [
      textEntry("u1", "2026-01-01T00:00:00Z", "user", "old"),
      boundary("b1", { version: 2 }),
      textEntry("u2", "2026-01-01T00:00:01Z", "user", "new"),
    ];
    expect(() =>
      prepareLiveSourceChunk({
        entries,
        entryIds: ["u1", "b1", "u2"],
        config,
        fullFileEntries: entries,
      })
    ).toThrow(/version = 1/);
  });

  test("ignores custom_message and nested lookalikes", () => {
    const lookalikeMessage = {
      type: "custom_message",
      id: "cm1",
      parentId: null,
      timestamp: "2026-01-01T00:00:00Z",
      customType: "hindsight-ignore-prior",
      content: "not a boundary",
      display: false,
      data: { version: 1 },
    } as unknown as SessionEntry;
    const nested = {
      type: "custom",
      id: "c1",
      parentId: null,
      timestamp: "2026-01-01T00:00:00Z",
      customType: "other",
      data: {
        marker: { type: "custom", customType: "hindsight-ignore-prior", data: { version: 1 } },
      },
    } as SessionEntry;
    const entries = [
      textEntry("u1", "2026-01-01T00:00:00Z", "user", "old"),
      lookalikeMessage,
      nested,
      textEntry("u2", "2026-01-01T00:00:01Z", "user", "new"),
    ];
    const chunk = prepareLiveSourceChunk({
      entries,
      entryIds: ["u1", "cm1", "c1", "u2"],
      config,
      fullFileEntries: entries,
    });
    expect(chunk.entry_ids).toEqual(["u1", "u2"]);
  });

  test("sourceEntryIdsAfterBoundary preserves candidate order and only removes", () => {
    const entries = [
      textEntry("u1", "2026-01-01T00:00:00Z", "user", "old"),
      boundary("b1"),
      textEntry("u2", "2026-01-01T00:00:01Z", "user", "new"),
    ];
    expect(sourceEntryIdsAfterBoundary(entries, ["u2", "u1", "b1"])).toEqual(["u2"]);
  });
});

describe("validateLiveSourceChunk", () => {
  test("rejects a tampered chunk id", () => {
    const chunk = prepareLiveSourceChunk({
      entries: [textEntry("u1", "2026-01-01T00:00:00Z", "user", "hello")],
      entryIds: ["u1"],
      config,
    });
    const tampered = { ...chunk, chunk_id: `sha256:${"0".repeat(64)}` };
    expect(validateLiveSourceChunk(tampered).join("; ")).toMatch(/does not match recomputed/);
  });

  test("rejects content that no longer matches the entry ids", () => {
    const chunk = prepareLiveSourceChunk({
      entries: [textEntry("u1", "2026-01-01T00:00:00Z", "user", "hello")],
      entryIds: ["u1"],
      config,
    });
    const tampered: LiveSourceChunkData = { ...chunk, entry_ids: [] };
    expect(validateLiveSourceChunk(tampered).join("; ")).toMatch(/must align/);
  });

  test("rejects conflicting provenance even when the hash is recomputed", () => {
    const chunk = prepareLiveSourceChunk({
      entries: [textEntry("u1", "2026-01-01T00:00:00Z", "user", "hello")],
      entryIds: ["u1"],
      config,
    });
    const tampered = structuredClone(chunk);
    tampered.content[0]!.id = "different-native-entry";
    tampered.content[0]!.timestamp = "2000-01-01T00:00:00Z";
    tampered.chunk_id = hashLiveSourceChunk(tampered);
    const errors = validateLiveSourceChunk(tampered).join("; ");
    expect(errors).toContain("content[0].id must match entry_ids[0]");
    expect(errors).toContain("content[0].timestamp must match timestamps[0]");
  });

  test("rejects a content entry whose index or kind disagrees with its position", () => {
    const chunk = prepareLiveSourceChunk({
      entries: [textEntry("u1", "2026-01-01T00:00:00Z", "user", "hello")],
      entryIds: ["u1"],
      config,
    });
    const tampered = structuredClone(chunk);
    tampered.content[0]!.index = 3;
    tampered.content[0]!.kind = "toString" as LiveSourceEntry["kind"];
    tampered.chunk_id = hashLiveSourceChunk(tampered);
    const errors = validateLiveSourceChunk(tampered).join("; ");
    expect(errors).toContain("content[0].index must be 0");
    expect(errors).toContain("content[0].kind must be a live source kind");
  });

  test("assertValidLiveSourceChunk binds to an expected id", () => {
    const chunk = prepareLiveSourceChunk({
      entries: [textEntry("u1", "2026-01-01T00:00:00Z", "user", "hello")],
      entryIds: ["u1"],
      config,
    });
    expect(() => assertValidLiveSourceChunk(chunk, chunk.chunk_id)).not.toThrow();
    expect(() => assertValidLiveSourceChunk(chunk, `sha256:${"1".repeat(64)}`)).toThrow(
      /does not match expected/
    );
  });
});

describe("live source citations", () => {
  test("validates refs against covered chunk lengths", () => {
    const chunk = prepareLiveSourceChunk({
      entries: [textEntry("u1", "2026-01-01T00:00:00Z", "user", "hello")],
      entryIds: ["u1"],
      config,
    });
    const lengths = liveSourceContentLengths([chunk]);
    expect(validateLiveSourceRef({ chunk_id: chunk.chunk_id, content_index: 0 }, lengths)).toEqual(
      []
    );
    expect(
      validateLiveSourceRef({ chunk_id: chunk.chunk_id, content_index: 1 }, lengths).join("; ")
    ).toMatch(/out of range/);
    expect(
      validateLiveSourceRef(
        { chunk_id: `sha256:${"2".repeat(64)}`, content_index: 0 },
        lengths
      ).join("; ")
    ).toMatch(/not a covered chunk/);
    expect(
      validateLiveSourceRefs([{ chunk_id: chunk.chunk_id, content_index: 0 }], lengths)
    ).toEqual([]);
  });
});

describe("testConfig sanity", () => {
  test("uses the shared test config shape", () => {
    expect(typeof testConfig.apiUrl).toBe("string");
  });
});
