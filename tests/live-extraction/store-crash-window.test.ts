/**
 * Behavior tests for committed-attempt selection: an interrupted redo must not
 * replace committed history before the state write advances. The mutable
 * `memories.json` view can be ahead of state after a crash; committed reads
 * select the immutable attempt output named by committed state instead.
 */

import { describe, expect, it, spyOn } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseSessionFile } from "../../src/document";
import * as sharedStore from "../../src/extraction/store";
import { LIVE_EXTRACTION_METHOD } from "../../src/live-extraction/descriptor";
import { prepareLiveSourceChunk } from "../../src/live-extraction/source";
import {
  commitLiveBlock,
  enqueueLiveBlock,
  getLiveStatePath,
  loadLatestLiveAttemptData,
  loadLiveAttemptData,
  markLiveBlockRunning,
  readCommittedBlockDelta,
  readLiveMemoriesBeforeBlock,
  readLiveSnapshot,
  readLiveStateFile,
  reconcileLiveQueue,
} from "../../src/live-extraction/store";
import type { LiveMemory, LiveSourceChunk } from "../../src/live-extraction/types";
import { setupTempAgentDir } from "../fixtures";

const agentDir = setupTempAgentDir("store-crash-window");

function seed(sessionId: string, blockId: string): LiveSourceChunk {
  const file = join(agentDir, `${blockId}.jsonl`);
  const ids = [`${blockId}-user`, `${blockId}-assistant`];
  writeFileSync(
    file,
    `${JSON.stringify({ type: "session", id: sessionId, timestamp: "2026-01-01T00:00:00Z", cwd: "/test" })}\n` +
      `${JSON.stringify({
        type: "message",
        id: ids[0],
        parentId: null,
        timestamp: "2026-01-01T00:00:00Z",
        message: { role: "user", content: [{ type: "text", text: `source ${blockId}` }] },
      })}\n` +
      `${JSON.stringify({
        type: "message",
        id: ids[1],
        parentId: ids[0],
        timestamp: "2026-01-01T00:00:01Z",
        message: { role: "assistant", content: [{ type: "text", text: `answer ${blockId}` }] },
      })}\n`
  );
  const { entries } = parseSessionFile(file);
  const chunk = prepareLiveSourceChunk({
    entries,
    entryIds: ids,
    config: {
      retainContent: { assistant: ["text"], user: ["text"], toolResult: [] },
      strip: { topLevel: [], message: [] },
      toolFilter: {},
    },
  });
  enqueueLiveBlock(sessionId, {
    method: LIVE_EXTRACTION_METHOD,
    session_id: sessionId,
    source_session_file: file,
    block_id: blockId,
    extraction_id: sharedStore.createExtractionId(),
    start_entry_id: ids[0] as string,
    end_entry_id: ids[1] as string,
    current_anchor_entry_id: ids[1] as string,
    native_entry_ids: ids,
    cwd: "/test",
    bank_id: "bank-1",
    source_chunk: chunk,
    request: { model: "probe", provider: "probe" },
    created_at: "2026-01-01T00:00:00Z",
  });
  return chunk;
}

function memory(chunkId: string, what: string): LiveMemory {
  return {
    ref: { chunk_id: chunkId, memory_id: 1 },
    what,
    when: null,
    where: null,
    significance: null,
    hindsight_text: what,
    supporting_items: [],
    fact_type: "world",
    context: "context",
    source_refs: [{ chunk_id: chunkId, content_index: 0 }],
    start: null,
    end: null,
    occurred_start: null,
    occurred_end: null,
    possible_earliest: null,
    possible_latest: null,
    entities: [],
    labels: [],
    causal_relations: [],
  };
}

describe("committed-attempt selection", () => {
  it("an interrupted redo cannot replace committed history before state advances", () => {
    const sessionId = "crash-window-123";
    const chunkA = seed(sessionId, "a");
    const a = memory(chunkA.chunk_id, "committed A");
    markLiveBlockRunning(sessionId, "a");
    commitLiveBlock(sessionId, "a", {
      mode: "extract",
      result: { memories: [a], changes: { created: [a.ref], updated: [], removed: [] } },
    });
    const chunkB = seed(sessionId, "b");
    const b = memory(chunkB.chunk_id, "committed B");
    markLiveBlockRunning(sessionId, "b");
    commitLiveBlock(sessionId, "b", {
      mode: "extract",
      result: { memories: [a, b], changes: { created: [b.ref], updated: [], removed: [] } },
    });

    // Open a redo of A, then fail ONLY the final state write of its commit.
    markLiveBlockRunning(sessionId, "a", { mode: "reroll" });
    const changed = { ...a, what: "UNCOMMITTED A", hindsight_text: "UNCOMMITTED A" };
    const original = sharedStore.atomicWriteJsonSync;
    const statePath = getLiveStatePath(sessionId);
    const fault = spyOn(sharedStore, "atomicWriteJsonSync").mockImplementation((path, value) => {
      if (path === statePath) throw new Error("injected state-write failure");
      return original(path, value);
    });
    try {
      expect(() =>
        commitLiveBlock(sessionId, "a", {
          mode: "reroll",
          result: {
            memories: [changed, b],
            changes: { created: [], updated: [a.ref], removed: [] },
          },
        })
      ).toThrow("injected state-write failure");
    } finally {
      fault.mockRestore();
    }

    // Committed state still shows the committed record...
    expect(
      readLiveStateFile(sessionId).memories.find((m) => m.ref.chunk_id === chunkA.chunk_id)?.what
    ).toBe("committed A");
    // ...and committed reads select it, not the mutable block view the
    // interrupted redo already rewrote.
    const reconstructed = readLiveMemoriesBeforeBlock(sessionId, "b");
    expect(reconstructed.find((m) => m.ref.chunk_id === chunkA.chunk_id)?.what).toBe("committed A");
    const snapshot = readLiveSnapshot(sessionId);
    expect(snapshot?.memories.find((m) => m.ref.chunk_id === chunkA.chunk_id)?.what).toBe(
      "committed A"
    );
  });

  it("a legacy committed record without an attempt still selects immutable history", () => {
    const sessionId = "legacy-pointer-123";
    const chunkA = seed(sessionId, "a");
    const a = memory(chunkA.chunk_id, "committed A");
    markLiveBlockRunning(sessionId, "a");
    commitLiveBlock(sessionId, "a", {
      mode: "extract",
      result: { memories: [a], changes: { created: [a.ref], updated: [], removed: [] } },
    });
    const chunkB = seed(sessionId, "b");
    const b = memory(chunkB.chunk_id, "committed B");
    markLiveBlockRunning(sessionId, "b");
    commitLiveBlock(sessionId, "b", {
      mode: "extract",
      result: { memories: [a, b], changes: { created: [b.ref], updated: [], removed: [] } },
    });

    // Legacy shape: a block committed before attempts were recorded on the
    // committed record (its attempt pointers still name the output).
    const statePath = getLiveStatePath(sessionId);
    const legacyState = JSON.parse(readFileSync(statePath, "utf8")) as {
      blocks: Array<{ block_id: string; committed?: { attempt?: number } }>;
    };
    for (const block of legacyState.blocks) delete block.committed?.attempt;
    writeFileSync(statePath, JSON.stringify(legacyState));

    markLiveBlockRunning(sessionId, "a", { mode: "reroll" });
    const changed = { ...a, what: "UNCOMMITTED A", hindsight_text: "UNCOMMITTED A" };
    const original = sharedStore.atomicWriteJsonSync;
    const fault = spyOn(sharedStore, "atomicWriteJsonSync").mockImplementation((path, value) => {
      if (path === statePath) throw new Error("injected state-write failure");
      return original(path, value);
    });
    try {
      expect(() =>
        commitLiveBlock(sessionId, "a", {
          mode: "reroll",
          result: {
            memories: [changed, b],
            changes: { created: [], updated: [a.ref], removed: [] },
          },
        })
      ).toThrow("injected state-write failure");
    } finally {
      fault.mockRestore();
    }
    const reconstructed = readLiveMemoriesBeforeBlock(sessionId, "b");
    expect(reconstructed.find((m) => m.ref.chunk_id === chunkA.chunk_id)?.what).toBe("committed A");
  });

  it("a view-only legacy block is anchored before the mutable view is overwritten", () => {
    const sessionId = "legacy-view-123";
    const chunkA = seed(sessionId, "a");
    const a = memory(chunkA.chunk_id, "committed A");
    markLiveBlockRunning(sessionId, "a");
    commitLiveBlock(sessionId, "a", {
      mode: "extract",
      result: { memories: [a], changes: { created: [a.ref], updated: [], removed: [] } },
    });
    const chunkB = seed(sessionId, "b");
    const b = memory(chunkB.chunk_id, "committed B");
    markLiveBlockRunning(sessionId, "b");
    commitLiveBlock(sessionId, "b", {
      mode: "extract",
      result: { memories: [a, b], changes: { created: [b.ref], updated: [], removed: [] } },
    });

    // Pre-attempts shape: no attempt outputs and no recorded attempt — only
    // the mutable view holds the delta (like pre-rename sessions on disk).
    const root = sharedStore.getSessionExtractionDir(sessionId);
    const blockDir = join(root, "live", "blocks", "a");
    rmSync(join(blockDir, "attempts"), { recursive: true, force: true });
    const statePath = getLiveStatePath(sessionId);
    const legacyState = JSON.parse(readFileSync(statePath, "utf8")) as {
      blocks: Array<{ block_id: string; attempts: unknown[]; committed?: { attempt?: number } }>;
    };
    for (const block of legacyState.blocks) {
      block.attempts = [];
      delete block.committed?.attempt;
    }
    writeFileSync(statePath, JSON.stringify(legacyState));

    markLiveBlockRunning(sessionId, "a", { mode: "reroll" });
    const changed = { ...a, what: "UNCOMMITTED A", hindsight_text: "UNCOMMITTED A" };
    const original = sharedStore.atomicWriteJsonSync;
    // The FIRST state write is the anchor's own backfill and must succeed; the
    // fault lands on the commit's final state write — the real crash window.
    let stateWrites = 0;
    const fault = spyOn(sharedStore, "atomicWriteJsonSync").mockImplementation((path, value) => {
      if (path === statePath) {
        stateWrites += 1;
        if (stateWrites >= 2) throw new Error("injected state-write failure");
      }
      return original(path, value);
    });
    try {
      expect(() =>
        commitLiveBlock(sessionId, "a", {
          mode: "reroll",
          result: {
            memories: [changed, b],
            changes: { created: [], updated: [a.ref], removed: [] },
          },
        })
      ).toThrow("injected state-write failure");
    } finally {
      fault.mockRestore();
    }
    // The anchor wrote the old view's contents as immutable attempt output
    // before the overwrite, so committed reads still see the committed record.
    expect(existsSync(join(blockDir, "attempts", "000001", "output.json"))).toBe(true);
    const reconstructed = readLiveMemoriesBeforeBlock(sessionId, "b");
    expect(reconstructed.find((m) => m.ref.chunk_id === chunkA.chunk_id)?.what).toBe("committed A");
    // The anchored accepted output is readable through the public attempt path.
    expect(loadLatestLiveAttemptData(sessionId, "a")?.attempt).toBe(1);
    expect(loadLiveAttemptData(sessionId, "a", 1).result.memories[0]?.what).toBe("committed A");
  });

  it("keeps the anchored selection through a non-adopting crash-idempotent recommit", () => {
    const sessionId = "legacy-recommit-123";
    const chunkA = seed(sessionId, "a");
    const a = memory(chunkA.chunk_id, "committed A");
    markLiveBlockRunning(sessionId, "a");
    commitLiveBlock(sessionId, "a", {
      mode: "extract",
      result: { memories: [a], changes: { created: [a.ref], updated: [], removed: [] } },
    });

    // View-only legacy shape for a (no attempt outputs, no recorded attempt).
    const root = sharedStore.getSessionExtractionDir(sessionId);
    rmSync(join(root, "live", "blocks", "a", "attempts"), { recursive: true, force: true });
    const statePath = getLiveStatePath(sessionId);
    const legacyState = JSON.parse(readFileSync(statePath, "utf8")) as {
      blocks: Array<{ block_id: string; attempts: unknown[]; committed?: { attempt?: number } }>;
    };
    for (const block of legacyState.blocks) {
      block.attempts = [];
      delete block.committed?.attempt;
    }
    writeFileSync(statePath, JSON.stringify(legacyState));

    // A crash-idempotent recommit adopts nothing: the second result must stay
    // ignored, and the anchor must survive the final write. Simulate the crash
    // window: the accepted range exists while the block looks running again.
    writeFileSync(
      statePath,
      JSON.stringify({
        ...legacyState,
        blocks: legacyState.blocks.map((block) => ({
          ...block,
          status: "running",
          finished_at: undefined,
        })),
      })
    );
    reconcileLiveQueue(sessionId);
    markLiveBlockRunning(sessionId, "a");
    const ignored = { ...a, what: "IGNORED RESULT", hindsight_text: "IGNORED RESULT" };
    commitLiveBlock(sessionId, "a", {
      mode: "recover-accepted",
      result: { memories: [ignored], changes: { created: [], updated: [a.ref], removed: [] } },
    });

    expect(readLiveStateFile(sessionId).memories.map((m) => m.what)).toEqual(["committed A"]);
    expect(readCommittedBlockDelta(sessionId, "a")?.memories.map((m) => m.what)).toEqual([
      "committed A",
    ]);
    expect(loadLatestLiveAttemptData(sessionId, "a")?.attempt).toBe(1);
  });
});
