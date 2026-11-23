/**
 * Behavior tests for how updates and removals show their history: the UI
 * block's `was:` line and the attempt transcript's old record text.
 */

import { describe, expect, it } from "bun:test";
import { formatLiveAttemptReport } from "../../src/live-extraction/attempt-report";
import { buildDisplayRecord } from "../../src/live-extraction/pipeline";
import type { LiveMemory, LiveMemoryRef, LiveToolResult } from "../../src/live-extraction/types";

function memory(ref: LiveMemoryRef, what: string): LiveMemory {
  return {
    ref,
    what,
    start: null,
    end: null,
    when: null,
    where: null,
    significance: null,
    hindsight_text: what,
    supporting_items: [],
    fact_type: "experience",
    context: "context",
    source_refs: [{ content_index: 0, chunk_id: ref.chunk_id }],
    occurred_start: null,
    occurred_end: null,
    possible_earliest: null,
    possible_latest: null,
    entities: [],
    labels: [],
    causal_relations: [],
  };
}

const ref = { chunk_id: "sha256:chunk-a", memory_id: 1 };

describe("update history", () => {
  it("shows the new fact with the old text as was: in the UI block", () => {
    const before = { ...memory(ref, "old text"), context: "old context" };
    const after = { ...memory(ref, "new text"), context: "new context", start: "June 2024" };
    const result: LiveToolResult = {
      memories: [after],
      changes: { created: [], updated: [ref], removed: [] },
    };
    const record = buildDisplayRecord({
      sessionId: "session-1",
      blockId: "block-1",
      sourceAnchorEntryId: "m1",
      attempt: 1,
      status: "complete",
      result,
      priorMemories: [before],
    });
    expect(record.updated).toHaveLength(1);
    expect(record.updated[0]).toContain("new text");
    expect(record.updated[0]).toContain("was: old text");
    // Other changed fields show their old values; unchanged ones stay quiet.
    expect(record.updated[0]).toContain("was context: old context");
    expect(record.updated[0]).toContain("was start: (none)");
    expect(record.updated[0]).not.toContain("was where:");
    expect(record.updated[0]?.startsWith("old text")).toBe(false);
  });

  it("shows the old text of updates and removals in the attempt transcript", () => {
    const updatedBefore = { ...memory(ref, "old text"), context: "old context" };
    const removedBefore = memory({ chunk_id: "sha256:chunk-a", memory_id: 2 }, "removed old text");
    const after = { ...memory(ref, "new text"), context: "new context" };
    const result: LiveToolResult = {
      memories: [after],
      changes: {
        created: [],
        updated: [ref],
        removed: [{ chunk_id: "sha256:chunk-a", memory_id: 2 }],
      },
    };
    const md = formatLiveAttemptReport({
      sessionId: "session-1",
      blockId: "block-1",
      attempt: 1,
      status: "complete",
      records: [],
      result,
      priorMemories: [updatedBefore, removedBefore],
    });
    expect(md.indexOf("## Updated records")).toBeGreaterThan(-1);
    expect(md).toContain("new text");
    expect(md).toContain("was: old text");
    expect(md).toContain("was context: old context");
    expect(md).toContain("removed old text");
  });

  it("shows the previous temporal wording when an update changes only time fields", () => {
    const before = {
      ...memory(ref, "the meeting"),
      when: "last Monday",
      occurred_start: "2026-01-05T00:00:00Z",
      possible_latest: "2026-01-06T00:00:00Z",
    };
    const after = {
      ...memory(ref, "the meeting"),
      when: "next Monday",
      occurred_start: "2026-01-12T00:00:00Z",
      possible_latest: "2026-01-13T00:00:00Z",
    };
    const result: LiveToolResult = {
      memories: [after],
      changes: { created: [], updated: [ref], removed: [] },
    };
    const md = formatLiveAttemptReport({
      sessionId: "session-1",
      blockId: "block-1",
      attempt: 1,
      status: "complete",
      records: [],
      result,
      priorMemories: [before],
    });
    expect(md).toContain("was when: last Monday");
    expect(md).toContain("was occurred_start: 2026-01-05T00:00:00Z");
    expect(md).toContain("was possible_latest: 2026-01-06T00:00:00Z");
    // Fields the correction left alone stay quiet.
    expect(md).not.toContain("was occurred_end:");
  });

  it("shows the previous hindsight text when only it was corrected", () => {
    const before = { ...memory(ref, "the meeting"), hindsight_text: "old wording" };
    const after = { ...memory(ref, "the meeting"), hindsight_text: "new wording" };
    const result: LiveToolResult = {
      memories: [after],
      changes: { created: [], updated: [ref], removed: [] },
    };
    const md = formatLiveAttemptReport({
      sessionId: "session-1",
      blockId: "block-1",
      attempt: 1,
      status: "complete",
      records: [],
      result,
      priorMemories: [before],
    });
    expect(md).toContain("was hindsight_text: old wording");
    expect(md).not.toContain("was where:");
  });
});
