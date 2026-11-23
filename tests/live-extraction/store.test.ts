/**
 * Live-extraction store tests.
 *
 * These exercise the real filesystem store inside an isolated temp agent
 * directory, using explicit session/block ids. No model or network calls.
 */

import { describe, expect, spyOn, test } from "bun:test";
import * as nodeFs from "node:fs";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseSessionFile } from "../../src/document";
import {
  acquireClaim,
  atomicWriteJsonSync,
  createExtractionId,
  releaseClaim,
} from "../../src/extraction/store";
import {
  LIVE_EXTRACTION_METHOD,
  type LiveBlockDescriptor,
  validateLiveBlockDescriptor,
} from "../../src/live-extraction/descriptor";
import { type LiveSourceConfig, prepareLiveSourceChunk } from "../../src/live-extraction/source";
import {
  applyCommittedLiveQuestions,
  commitLiveBlock,
  enqueueLiveBlock,
  ensureLiveRun,
  findLatestLiveRun,
  getLiveBlockDir,
  getLiveForkBaselinePath,
  getLiveLegacyPendingPath,
  getLiveMethodDir,
  getLivePendingBlockPath,
  getLivePendingDir,
  getLiveQuestionsPath,
  getLiveSessionExtractionDir,
  getLiveStatePath,
  invalidateLiveBlocks,
  LiveStoreError,
  listLiveRuns,
  liveInvalidatedBlockIds,
  liveInvalidatedMemoryRefs,
  loadLatestLiveAttemptData,
  loadLiveAttemptData,
  loadLiveQueue,
  markLiveBlockBlocked,
  markLiveBlockFailed,
  markLiveBlockRunning,
  markLiveQuestionsResolved,
  pauseLiveBlock,
  persistLiveRedoIntent,
  readLiveBlock,
  readLiveDescriptor,
  readLiveExtractionTask,
  readLiveForkBaseline,
  readLiveMemoriesBeforeBlock,
  readLivePendingBlocks,
  readLiveQuestions,
  readLiveSnapshot,
  readLiveStateFile,
  reconcileLiveQueue,
  removeLivePendingBlock,
  resolveLiveExtractionId,
  setLiveBackfillPending,
  setLiveCoveredMarkerIds,
  stashLivePendingBlock,
  updateLiveArchiveReceipt,
  verifyLiveBlockSource,
  writeLiveForkBaseline,
} from "../../src/live-extraction/store";
import type { LiveToolResult } from "../../src/live-extraction/types";
import { setupTempAgentDir } from "../fixtures";

const agentDir = setupTempAgentDir("live-extraction-store");

/** The typed store error code a read raises, if any. */
function codeOf(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    return error instanceof LiveStoreError ? error.code : undefined;
  }
  return undefined;
}

const config: LiveSourceConfig = {
  retainContent: { assistant: ["text"], user: ["text"], toolResult: [] },
  strip: { topLevel: [], message: [] },
  toolFilter: {},
};

function writeLiveSession(
  sessionId: string,
  messages: Array<{ role: string; content: unknown }>,
  idPrefix = ""
): string {
  const path = join(agentDir, `${sessionId}-${idPrefix || "main"}.jsonl`);
  const lines = [
    JSON.stringify({
      type: "session",
      id: sessionId,
      timestamp: "2026-01-01T00:00:00Z",
      cwd: "/test",
    }),
  ];
  messages.forEach((message, index) => {
    lines.push(
      JSON.stringify({
        type: "message",
        id: `${idPrefix}m${index}`,
        parentId: null,
        timestamp: `2026-01-01T00:00:0${index}Z`,
        message,
      })
    );
  });
  writeFileSync(path, `${lines.join("\n")}\n`);
  return path;
}

interface Fixture {
  sessionId: string;
  sessionFile: string;
  descriptor: LiveBlockDescriptor;
}

function fixture(sessionId: string, blockId = "block-1", idPrefix = ""): Fixture {
  const sessionFile = writeLiveSession(
    sessionId,
    [
      { role: "user", content: [{ type: "text", text: "hello" }] },
      { role: "assistant", content: [{ type: "text", text: "world" }] },
    ],
    idPrefix
  );
  const { entries } = parseSessionFile(sessionFile);
  const entryIds = entries.map((entry) => entry.id);
  const chunk = prepareLiveSourceChunk({ entries, entryIds, config });
  const descriptor: LiveBlockDescriptor = {
    method: LIVE_EXTRACTION_METHOD,
    session_id: sessionId,
    source_session_file: sessionFile,
    block_id: blockId,
    extraction_id: createExtractionId(new Date("2026-01-01T00:00:00Z"), "seed1234"),
    start_entry_id: entryIds[0] as string,
    end_entry_id: entryIds[entryIds.length - 1] as string,
    current_anchor_entry_id: entryIds[entryIds.length - 1] as string,
    native_entry_ids: entryIds,
    cwd: "/test",
    bank_id: "bank-1",
    source_chunk: chunk,
    request: { model: "test-model", provider: "test-provider" },
    created_at: "2026-01-01T00:00:00Z",
  };
  return { sessionId, sessionFile, descriptor };
}

function memory(chunkId: string, text: string, memoryId = 1) {
  return {
    ref: { chunk_id: chunkId, memory_id: memoryId },
    what: text,
    start: null,
    end: null,
    when: null,
    where: null,
    significance: null,
    hindsight_text: text,
    supporting_items: [],
    fact_type: "world" as const,
    context: "ctx",
    source_refs: [{ chunk_id: chunkId, content_index: 0 }],
    occurred_start: null,
    occurred_end: null,
    possible_earliest: null,
    possible_latest: null,
    entities: [],
    labels: [],
    causal_relations: [],
  };
}

function makeResult(
  chunkId: string,
  memories: LiveToolResult["memories"] = [memory(chunkId, "a fact")]
): LiveToolResult {
  return {
    memories,
    changes: {
      created: memories.map((entry) => entry.ref),
      updated: [],
      removed: [],
    },
  };
}

describe("enqueueLiveBlock", () => {
  test("persists block artifacts before state and keeps FIFO order", () => {
    const first = fixture("live-fifo");
    const second = fixture("live-fifo", "block-2", "b");
    expect(enqueueLiveBlock(first.sessionId, first.descriptor).status).toBe("reserved");
    expect(enqueueLiveBlock(second.sessionId, second.descriptor).block_id).toBe("block-2");

    const queue = loadLiveQueue(first.sessionId);
    expect(queue.blocks.map((block) => block.block_id)).toEqual(["block-1", "block-2"]);
    expect(queue.extraction_id).toBe(resolveLiveExtractionId(first.sessionId) as string);

    const blockDir = getLiveBlockDir(first.sessionId, "block-1");
    for (const name of ["descriptor.json", "chunk.json", "extraction-task.json"]) {
      expect(existsSync(join(blockDir, name))).toBe(true);
    }
    // No legacy run directory, snapshot, symlink, or shared chunk directory.
    const sessionDir = getLiveSessionExtractionDir(first.sessionId);
    expect(existsSync(join(sessionDir, "runs"))).toBe(false);
    expect(existsSync(join(sessionDir, "current"))).toBe(false);
    expect(existsSync(join(getLiveMethodDir(first.sessionId), "snapshot.json"))).toBe(false);
    expect(existsSync(join(getLiveMethodDir(first.sessionId), "queue.json"))).toBe(false);

    const stored = readLiveDescriptor(first.sessionId, "block-1");
    expect(stored.extraction_id).toBe(queue.extraction_id);
    expect(stored.block_id).toBe("block-1");
    // The descriptor never duplicates the conversation.
    expect(stored.source_chunk).toBeUndefined();
    expect(stored.source_chunk_id).toBe(first.descriptor.source_chunk?.chunk_id);

    const task = readLiveExtractionTask(first.sessionId, "block-1");
    expect(task.chunk_id).toBe(first.descriptor.source_chunk?.chunk_id as string);
    expect(task.boundaries.native_entry_ids).toEqual(first.descriptor.native_entry_ids);
    expect(task.citation_map).toHaveLength(2);
  });

  test("rejects a descriptor with credential metadata", () => {
    const { descriptor } = fixture("live-unsafe");
    const unsafe = {
      ...descriptor,
      request: { ...descriptor.request, apiKey: "secret" },
    };
    expect(validateLiveBlockDescriptor(unsafe).join("; ")).toMatch(/credential\/header key/);
  });

  test("rejects credentials on the descriptor wrapper before writing it", () => {
    const { sessionId, descriptor } = fixture("live-unsafe-wrapper");
    const unsafe = {
      ...descriptor,
      apiKey: "secret",
      headers: { Authorization: "Bearer secret" },
    } as unknown as LiveBlockDescriptor;
    const errors = validateLiveBlockDescriptor(unsafe).join("; ");
    expect(errors).toMatch(/credential\/header key apiKey/);
    expect(errors).toMatch(/credential\/header key headers/);
    // The persisted descriptor would write these fields, so enqueue fails closed.
    expect(() => enqueueLiveBlock(sessionId, unsafe)).toThrow(/credential\/header key/);
    expect(existsSync(getLiveBlockDir(sessionId, descriptor.block_id))).toBe(false);
  });

  test("enforces the active claim when one is supplied", () => {
    const { sessionId, descriptor } = fixture("live-claim");
    const fake = {
      claimId: "claim-not-active",
      pid: process.pid,
      hostname: "test-host",
      extractionId: descriptor.extraction_id,
      startedAt: "2026-01-01T00:00:00Z",
    };
    expect(() => enqueueLiveBlock(sessionId, descriptor, { claim: fake })).toThrow(
      /claim is not active/
    );
  });
});

describe("method-aware resolution", () => {
  test("creates one live subtree and preserves a foreign method directory", () => {
    const sessionId = "live-method";
    const foreignExtractionId = createExtractionId(new Date("2026-01-01T00:00:00Z"), "foreign1");
    mkdirSync(join(getLiveSessionExtractionDir(sessionId), "runs", foreignExtractionId), {
      recursive: true,
    });
    atomicWriteJsonSync(
      join(getLiveSessionExtractionDir(sessionId), "runs", foreignExtractionId, "manifest.json"),
      { method: "other-method" }
    );

    const live = ensureLiveRun(sessionId);
    expect(live.created).toBe(true);
    expect(resolveLiveExtractionId(sessionId)).toBe(live.extractionId);
    expect(listLiveRuns(sessionId)).toEqual([live.extractionId]);
    expect(existsSync(getLiveStatePath(sessionId))).toBe(true);
    // The foreign-method directory is preserved.
    expect(
      existsSync(join(getLiveSessionExtractionDir(sessionId), "runs", foreignExtractionId))
    ).toBe(true);
  });
});

describe("artifact read failures", () => {
  test("distinguishes an unreadable artifact from a missing one", () => {
    const sessionId = "live-read-failure";
    ensureLiveRun(sessionId);
    const path = getLiveStatePath(sessionId);
    const before = readFileSync(path, "utf8");
    expect(codeOf(() => readLiveStateFile("live-read-failure-absent"))).toBe("not-found");
    const realReadFileSync = nodeFs.readFileSync;
    const unreadable = spyOn(nodeFs, "readFileSync").mockImplementation(((
      file: Parameters<typeof realReadFileSync>[0],
      ...args: unknown[]
    ) => {
      if (file === path) {
        throw Object.assign(new Error("input/output error"), { code: "EIO" });
      }
      return (realReadFileSync as (...rest: unknown[]) => unknown)(file, ...args);
    }) as typeof nodeFs.readFileSync);
    try {
      // A failed read is not an absent artifact: callers must not default it.
      expect(codeOf(() => readLiveStateFile(sessionId))).toBe("io");
    } finally {
      unreadable.mockRestore();
    }
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  test("a snapshot with an unreadable accepted output is not an empty history", () => {
    // True absence is the only null snapshot.
    expect(readLiveSnapshot("live-snapshot-absent")).toBeNull();

    const { sessionId, descriptor } = fixture("live-snapshot-unreadable");
    enqueueLiveBlock(sessionId, descriptor);
    markLiveBlockRunning(sessionId, "block-1");
    const chunk = readLiveBlock(sessionId, "block-1").chunk;
    commitLiveBlock(sessionId, "block-1", { mode: "extract", result: makeResult(chunk.chunk_id) });
    expect(readLiveSnapshot(sessionId)?.memories.map((entry) => entry.what)).toEqual(["a fact"]);

    const acceptedOutput = join(
      getLiveBlockDir(sessionId, "block-1"),
      "attempts",
      "000001",
      "output.json"
    );
    const realReadFileSync = nodeFs.readFileSync;
    const unreadable = spyOn(nodeFs, "readFileSync").mockImplementation(((
      file: Parameters<typeof realReadFileSync>[0],
      ...args: unknown[]
    ) => {
      if (file === acceptedOutput) {
        throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      }
      return (realReadFileSync as (...rest: unknown[]) => unknown)(file, ...args);
    }) as typeof nodeFs.readFileSync);
    try {
      // Committed history is unknown, never a shorter (or empty) set.
      expect(() => readLiveSnapshot(sessionId)).toThrow(/unreadable/);
      expect(codeOf(() => readLiveSnapshot(sessionId))).toBe("io");
      expect(codeOf(() => readLiveMemoriesBeforeBlock(sessionId, "block-2"))).toBe("io");
    } finally {
      unreadable.mockRestore();
    }
    expect(readLiveSnapshot(sessionId)?.memories.map((entry) => entry.what)).toEqual(["a fact"]);
  });
});

describe("fork copy boundary", () => {
  test("a missing boundary reads as absent and is written once", () => {
    const sessionId = "live-fork-missing";
    expect(readLiveForkBaseline(sessionId)).toBeNull();
    writeLiveForkBaseline(sessionId, "a0");
    expect(readLiveForkBaseline(sessionId)?.baseline_entry_id).toBe("a0");
    // An existing record wins: a copy boundary never moves.
    writeLiveForkBaseline(sessionId, "a1");
    expect(readLiveForkBaseline(sessionId)?.baseline_entry_id).toBe("a0");
  });

  test("an unreadable existing boundary never reads as absent or gets replaced", () => {
    const sessionId = "live-fork-unreadable";
    writeLiveForkBaseline(sessionId, "a0");
    const path = getLiveForkBaselinePath(sessionId);
    const before = readFileSync(path, "utf8");
    const realReadFileSync = nodeFs.readFileSync;
    const unreadable = spyOn(nodeFs, "readFileSync").mockImplementation(((
      file: Parameters<typeof realReadFileSync>[0],
      ...args: unknown[]
    ) => {
      if (file === path) {
        throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      }
      return (realReadFileSync as (...rest: unknown[]) => unknown)(file, ...args);
    }) as typeof nodeFs.readFileSync);
    try {
      expect(() => readLiveForkBaseline(sessionId)).toThrow(/unreadable/);
      // The write-once writer refuses to replace evidence it cannot read.
      expect(() => writeLiveForkBaseline(sessionId, "a1")).toThrow(/unreadable/);
    } finally {
      unreadable.mockRestore();
    }
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  test("a corrupt existing boundary fails closed instead of reading as absent", () => {
    const sessionId = "live-fork-corrupt";
    writeLiveForkBaseline(sessionId, "a0");
    const path = getLiveForkBaselinePath(sessionId);
    writeFileSync(path, "{not json");
    expect(() => readLiveForkBaseline(sessionId)).toThrow(/not valid JSON/);
    expect(() => writeLiveForkBaseline(sessionId, "a1")).toThrow(/not valid JSON/);
    expect(readFileSync(path, "utf8")).toBe("{not json");
  });
});

describe("backfill flag and pending queue", () => {
  test("a claimless backfill flag write leaves an owner's state untouched", () => {
    const { sessionId } = fixture("live-backfill-owned");
    const { extractionId } = ensureLiveRun(sessionId);
    const acquired = acquireClaim(sessionId, extractionId);
    if (acquired.status !== "acquired") throw new Error("expected claim");
    try {
      setLiveCoveredMarkerIds(sessionId, ["owner-marker"], { claim: acquired.claim });

      // No claim under a foreign owner: refuse instead of rewriting its state.
      expect(() => setLiveBackfillPending(sessionId, true)).toThrow(/another claim is active/);
      let state = readLiveStateFile(sessionId);
      expect(state.covered_marker_ids).toEqual(["owner-marker"]);
      expect(state.backfill_pending).toBeUndefined();

      // A supplied stale claim is refused too.
      expect(() =>
        setLiveBackfillPending(sessionId, true, {
          claim: { ...acquired.claim, claimId: "stale-claim" },
        })
      ).toThrow(/not active/);
      state = readLiveStateFile(sessionId);
      expect(state.covered_marker_ids).toEqual(["owner-marker"]);
      expect(state.backfill_pending).toBeUndefined();
    } finally {
      releaseClaim(sessionId, acquired.claim);
    }
  });

  test("an unreadable pending block is reported instead of reading as empty", () => {
    const { sessionId, descriptor } = fixture("live-pending-unreadable");
    stashLivePendingBlock(sessionId, { descriptor });
    const path = getLivePendingBlockPath(sessionId, descriptor.block_id);
    const before = readFileSync(path, "utf8");
    const realReadFileSync = nodeFs.readFileSync;
    const unreadable = spyOn(nodeFs, "readFileSync").mockImplementation(((
      file: Parameters<typeof realReadFileSync>[0],
      ...args: unknown[]
    ) => {
      if (file === path) {
        throw Object.assign(new Error("input/output error"), { code: "EIO" });
      }
      return (realReadFileSync as (...rest: unknown[]) => unknown)(file, ...args);
    }) as typeof nodeFs.readFileSync);
    try {
      const read = readLivePendingBlocks(sessionId);
      // The block never vanishes into an empty list; the caller sees the failure.
      expect(read.blocks).toEqual([]);
      expect(read.failures).toHaveLength(1);
      expect(read.failures[0]?.path).toBe(path);
      expect(read.failures[0]?.error.code).toBe("io");
    } finally {
      unreadable.mockRestore();
    }
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  test("a pending directory that cannot be listed fails closed", () => {
    const { sessionId, descriptor } = fixture("live-pending-dir-unreadable");
    stashLivePendingBlock(sessionId, { descriptor });
    const dir = getLivePendingDir(sessionId);
    const realReaddirSync = nodeFs.readdirSync;
    const unreadable = spyOn(nodeFs, "readdirSync").mockImplementation(((
      path: Parameters<typeof realReaddirSync>[0],
      ...args: unknown[]
    ) => {
      if (path === dir) {
        throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      }
      return (realReaddirSync as (...rest: unknown[]) => unknown)(path, ...args);
    }) as unknown as typeof nodeFs.readdirSync);
    try {
      // No answer about pending work is safe when the directory is unreadable.
      expect(() => readLivePendingBlocks(sessionId)).toThrow(/unreadable/);
    } finally {
      unreadable.mockRestore();
    }
  });

  test("only absent pending work reads as empty", () => {
    expect(readLivePendingBlocks("live-pending-absent")).toEqual({
      items: [],
      blocks: [],
      failures: [],
    });

    // A malformed legacy list is never treated as nothing to migrate.
    const { sessionId } = fixture("live-pending-malformed-legacy");
    const path = getLiveLegacyPendingPath(sessionId);
    mkdirSync(getLiveMethodDir(sessionId), { recursive: true });
    writeFileSync(path, JSON.stringify({ version: 1 }));
    expect(() => readLivePendingBlocks(sessionId)).toThrow(/missing blocks/);
    expect(readFileSync(path, "utf8")).toBe(JSON.stringify({ version: 1 }));
  });

  test("a pending path that is not a directory fails closed instead of reading as empty", () => {
    const sessionId = "live-pending-not-a-dir";
    mkdirSync(getLiveMethodDir(sessionId), { recursive: true });
    const pendingPath = getLivePendingDir(sessionId);
    writeFileSync(pendingPath, "unknown pending data");
    // ENOTDIR means the path exists, so no answer about pending work is safe.
    expect(() => readLivePendingBlocks(sessionId)).toThrow(/unreadable/);
    expect(readFileSync(pendingPath, "utf8")).toBe("unknown pending data");
  });

  test("pending stash preserves the opaque prepared body's key order", () => {
    const first = fixture("live-pending-order");
    const second = fixture("live-pending-order", "block-2", "second-");
    // Provider bodies keep message keys in {role, content} order and tool schema
    // properties in declaration order; reordering either changes the replay digest.
    const prepared = (marker: string) => ({
      messages: [
        { role: "user", content: [{ type: "text", text: "hello" }] },
        { role: "assistant", content: [{ type: "text", text: "world" }] },
      ],
      tools: [
        {
          name: "hindsight",
          parameters: {
            type: "object",
            properties: { zeta: { type: "string" }, alpha: { type: "number" } },
          },
        },
      ],
      marker,
    });
    const firstBlock = { descriptor: first.descriptor, prepared: prepared("block-1") };
    const secondBlock = { descriptor: second.descriptor, prepared: prepared("block-2") };

    stashLivePendingBlock(first.sessionId, firstBlock);
    stashLivePendingBlock(second.sessionId, secondBlock);
    const stashed = readLivePendingBlocks(first.sessionId).blocks;
    expect(stashed.map((block) => block.descriptor.block_id)).toEqual(["block-1", "block-2"]);
    expect(JSON.stringify(stashed[0]?.prepared)).toBe(JSON.stringify(firstBlock.prepared));
    expect(JSON.stringify(stashed[1]?.prepared)).toBe(JSON.stringify(secondBlock.prepared));

    // Removing another block deletes only its own file; the survivor stays identical.
    const survivorPath = getLivePendingBlockPath(first.sessionId, "block-2");
    const survivorBytes = readFileSync(survivorPath, "utf8");
    removeLivePendingBlock(first.sessionId, "block-1");
    expect(readFileSync(survivorPath, "utf8")).toBe(survivorBytes);
    const remaining = readLivePendingBlocks(first.sessionId).blocks;
    expect(remaining.map((block) => block.descriptor.block_id)).toEqual(["block-2"]);
    expect(JSON.stringify(remaining[0]?.prepared)).toBe(JSON.stringify(secondBlock.prepared));
  });

  test("a re-stash replaces that block's file and moves it to the end", () => {
    const first = fixture("live-pending-restash");
    const second = fixture("live-pending-restash", "block-2", "second-");
    stashLivePendingBlock(first.sessionId, { descriptor: first.descriptor });
    stashLivePendingBlock(first.sessionId, { descriptor: second.descriptor });
    stashLivePendingBlock(first.sessionId, {
      descriptor: { ...first.descriptor, bank_id: "bank-2" },
    });

    const stashed = readLivePendingBlocks(first.sessionId).blocks;
    expect(stashed.map((block) => block.descriptor.block_id)).toEqual(["block-2", "block-1"]);
    expect(stashed[1]?.descriptor.bank_id).toBe("bank-2");
  });

  test("interleaved stashes and drains cannot lose a preserved block", () => {
    const first = fixture("live-pending-interleaved");
    const second = fixture("live-pending-interleaved", "block-2", "second-");
    const { sessionId } = first;

    // Process B stashes its settled run, then reads the pending work.
    stashLivePendingBlock(sessionId, { descriptor: first.descriptor });
    const view = readLivePendingBlocks(sessionId).blocks;
    expect(view.map((block) => block.descriptor.block_id)).toEqual(["block-1"]);

    // Process A stashes its own settled run after B's read. Under the old
    // whole-file read-modify-rename, B would have written its stale list back.
    stashLivePendingBlock(sessionId, { descriptor: second.descriptor });

    // B finishes draining: enqueue, then delete only its own block's file.
    enqueueLiveBlock(sessionId, view[0]!.descriptor);
    removeLivePendingBlock(sessionId, view[0]!.descriptor.block_id);

    expect(readLivePendingBlocks(sessionId).blocks.map((b) => b.descriptor.block_id)).toEqual([
      "block-2",
    ]);
    expect(loadLiveQueue(sessionId).blocks.map((block) => block.block_id)).toEqual(["block-1"]);
  });

  test("the legacy pending list fans out into one file per block, in order", () => {
    const { sessionId } = fixture("live-pending-migrate");
    const first = fixture(sessionId);
    const second = fixture(sessionId, "block-2", "second-");
    const prepared = (marker: string) => ({
      messages: [{ role: "user", content: [{ type: "text", text: marker }] }],
      tools: [
        {
          name: "hindsight",
          parameters: {
            type: "object",
            properties: { zeta: { type: "string" }, alpha: { type: "number" } },
          },
        },
      ],
      marker,
    });
    const legacyPath = getLiveLegacyPendingPath(sessionId);
    mkdirSync(getLiveMethodDir(sessionId), { recursive: true });
    writeFileSync(
      legacyPath,
      `${JSON.stringify({
        version: 1,
        blocks: [
          { descriptor: second.descriptor, prepared: prepared("block-2"), backfill: true },
          { descriptor: first.descriptor, prepared: prepared("block-1") },
        ],
      })}\n`
    );

    const read = readLivePendingBlocks(sessionId);
    expect(read.failures).toEqual([]);
    // The legacy list's own order is the drain order.
    expect(read.blocks.map((block) => block.descriptor.block_id)).toEqual(["block-2", "block-1"]);
    expect(read.blocks[0]?.backfill).toBe(true);
    expect(JSON.stringify(read.blocks[0]?.prepared)).toBe(JSON.stringify(prepared("block-2")));
    expect(JSON.stringify(read.blocks[1]?.prepared)).toBe(JSON.stringify(prepared("block-1")));
    // The list is deleted only after every valid entry is durable on its own.
    expect(existsSync(legacyPath)).toBe(false);
    expect(existsSync(getLivePendingBlockPath(sessionId, "block-1"))).toBe(true);
    expect(existsSync(getLivePendingBlockPath(sessionId, "block-2"))).toBe(true);
  });

  test("a partially written migration keeps the legacy list and skips written ids", () => {
    const { sessionId } = fixture("live-pending-migrate-retry");
    const first = fixture(sessionId);
    const second = fixture(sessionId, "block-2", "second-");
    const legacyPath = getLiveLegacyPendingPath(sessionId);
    mkdirSync(getLiveMethodDir(sessionId), { recursive: true });
    writeFileSync(
      legacyPath,
      `${JSON.stringify({
        version: 1,
        blocks: [{ descriptor: first.descriptor }, { descriptor: second.descriptor }],
      })}\n`
    );

    const firstPath = getLivePendingBlockPath(sessionId, "block-1");
    const secondPath = getLivePendingBlockPath(sessionId, "block-2");
    const realLinkSync = nodeFs.linkSync;
    const failing = spyOn(nodeFs, "linkSync").mockImplementation(((
      from: Parameters<typeof realLinkSync>[0],
      to: Parameters<typeof realLinkSync>[1]
    ) => {
      if (to === secondPath) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
      return realLinkSync(from, to);
    }) as typeof nodeFs.linkSync);
    try {
      expect(() => readLivePendingBlocks(sessionId)).toThrow(/could not be written/);
    } finally {
      failing.mockRestore();
    }
    // The legacy list survives, and the entry that made it is already durable.
    expect(existsSync(legacyPath)).toBe(true);
    expect(existsSync(firstPath)).toBe(true);
    expect(existsSync(secondPath)).toBe(false);
    const writtenMtimeNs = statSync(firstPath, { bigint: true }).mtimeNs;

    const retried = readLivePendingBlocks(sessionId);
    expect(retried.failures).toEqual([]);
    expect(retried.blocks.map((block) => block.descriptor.block_id)).toEqual([
      "block-1",
      "block-2",
    ]);
    expect(existsSync(legacyPath)).toBe(false);
    // The already-written entry was not rewritten by the retry.
    expect(statSync(firstPath, { bigint: true }).mtimeNs).toBe(writtenMtimeNs);
  });

  test("a migration timestamp write failure retries without reversing the drain order", () => {
    const { sessionId } = fixture("live-pending-migrate-stamp-retry");
    const first = fixture(sessionId, "A", "a-");
    const second = fixture(sessionId, "B", "b-");
    const legacyPath = getLiveLegacyPendingPath(sessionId);
    mkdirSync(getLiveMethodDir(sessionId), { recursive: true });
    writeFileSync(
      legacyPath,
      `${JSON.stringify({
        version: 1,
        blocks: [{ descriptor: first.descriptor }, { descriptor: second.descriptor }],
      })}\n`
    );
    const legacyMtime = new Date("2026-01-01T00:00:00Z");
    nodeFs.utimesSync(legacyPath, legacyMtime, legacyMtime);

    // The first stamp write fails, so nothing is published for that id: a retry
    // must re-attempt it instead of skipping a file that was stamped "now".
    const pendingDir = getLivePendingDir(sessionId);
    let failed = false;
    const realUtimesSync = nodeFs.utimesSync;
    const failing = spyOn(nodeFs, "utimesSync").mockImplementation(((
      path: Parameters<typeof realUtimesSync>[0],
      atime: Parameters<typeof realUtimesSync>[1],
      mtime: Parameters<typeof realUtimesSync>[2]
    ) => {
      if (String(path).startsWith(pendingDir) && !failed) {
        failed = true;
        throw Object.assign(new Error("timestamp write failed"), { code: "EIO" });
      }
      return realUtimesSync(path, atime, mtime);
    }) as typeof nodeFs.utimesSync);
    try {
      // Fail closed with the typed I/O contract; nothing becomes visible.
      expect(() => readLivePendingBlocks(sessionId)).toThrow(/could not be written/);
    } finally {
      failing.mockRestore();
    }
    expect(failed).toBe(true);
    expect(existsSync(getLivePendingBlockPath(sessionId, "A"))).toBe(false);
    // The temp file is cleaned up and the list is left for the retry.
    expect(nodeFs.readdirSync(pendingDir)).toEqual([]);
    expect(existsSync(legacyPath)).toBe(true);

    const retried = readLivePendingBlocks(sessionId);
    expect(retried.failures).toEqual([]);
    expect(retried.blocks.map((block) => block.descriptor.block_id)).toEqual(["A", "B"]);
    expect(existsSync(legacyPath)).toBe(false);
    // The retried entry carries its legacy-derived stamp rather than "now".
    for (const [index, blockId] of ["A", "B"].entries()) {
      const path = getLivePendingBlockPath(sessionId, blockId);
      expect(Math.round(statSync(path).mtimeMs)).toBe(legacyMtime.getTime() + index);
    }
  });

  test("a stash that lands while a legacy entry publishes is not overwritten", () => {
    const { sessionId } = fixture("live-pending-migrate-race");
    const { descriptor } = fixture(sessionId);
    const legacyPath = getLiveLegacyPendingPath(sessionId);
    mkdirSync(getLiveMethodDir(sessionId), { recursive: true });
    writeFileSync(
      legacyPath,
      `${JSON.stringify({
        version: 1,
        blocks: [{ descriptor, prepared: { marker: "legacy" } }],
      })}\n`
    );
    const dest = getLivePendingBlockPath(sessionId, descriptor.block_id);
    // Force the interleaving: a newer stash of the same block lands after the
    // migration stopped checking for an existing file, right before it publishes.
    let injected = false;
    let newerStashMtime = 0;
    const realLinkSync = nodeFs.linkSync;
    const inject = spyOn(nodeFs, "linkSync").mockImplementation(((
      from: Parameters<typeof realLinkSync>[0],
      to: Parameters<typeof realLinkSync>[1]
    ) => {
      if (to === dest && !injected) {
        injected = true;
        stashLivePendingBlock(sessionId, { descriptor, prepared: { marker: "newer" } });
        newerStashMtime = statSync(dest).mtimeMs;
      }
      return realLinkSync(from, to);
    }) as typeof nodeFs.linkSync);
    let read: ReturnType<typeof readLivePendingBlocks>;
    try {
      read = readLivePendingBlocks(sessionId);
    } finally {
      inject.mockRestore();
    }
    expect(injected).toBe(true);
    expect(read.failures).toEqual([]);
    // The newer stash wins; the migration's older payload never replaces it.
    expect(read.blocks).toHaveLength(1);
    expect(read.blocks[0]?.prepared).toEqual({ marker: "newer" });
    expect(readFileSync(dest, "utf8")).toContain('"marker":"newer"');
    // Nothing stamps the destination after publication, so the newer stash
    // keeps the ordering mtime it landed with.
    expect(statSync(dest).mtimeMs).toBe(newerStashMtime);
    expect(existsSync(legacyPath)).toBe(false);
  });
});

describe("attempt lifecycle", () => {
  test("a reserved block starts at attempt 1", () => {
    const { sessionId, descriptor } = fixture("live-paused-resume");
    enqueueLiveBlock(sessionId, descriptor);
    expect(readLiveBlock(sessionId, "block-1").block.attempt).toBe(0);
    const started = markLiveBlockRunning(sessionId, "block-1");
    expect(started.attempt).toBe(1);
    expect(started.attempts).toHaveLength(1);
    expect(started.attempts[0]?.attempt).toBe(1);
  });

  test("a blocked guard on a reserved block does not consume an attempt", () => {
    const { sessionId, descriptor } = fixture("live-guard-attempt");
    enqueueLiveBlock(sessionId, descriptor);
    const blocked = markLiveBlockBlocked(sessionId, "block-1", "guard failed");
    expect(blocked.status).toBe("blocked");
    expect(blocked.attempt).toBe(0);
    expect(blocked.attempts).toHaveLength(0);
    // An explicit retry still starts at the first real attempt.
    expect(markLiveBlockRunning(sessionId, "block-1").attempt).toBe(1);
  });

  test("preserves retry history and writes a committed state", () => {
    const { sessionId, descriptor } = fixture("live-retry");
    enqueueLiveBlock(sessionId, descriptor);
    markLiveBlockRunning(sessionId, "block-1");
    markLiveBlockFailed(sessionId, "block-1", { error: "provider error" });

    markLiveBlockRunning(sessionId, "block-1");
    const chunk = readLiveBlock(sessionId, "block-1").chunk;
    const committed = commitLiveBlock(sessionId, "block-1", {
      mode: "extract",
      result: makeResult(chunk.chunk_id),
      usage: { input: 10, output: 2 },
      metadata: { note: "attempt two" },
      output: { requests: [{ request_seq: 1 }] },
    });

    expect(committed.block.status).toBe("complete");
    expect(committed.block.attempts).toHaveLength(2);
    expect(committed.block.attempts.map((pointer) => pointer.status)).toEqual([
      "failed",
      "complete",
    ]);
    expect(committed.snapshot.chunks).toHaveLength(1);
    expect(committed.snapshot.history).toHaveLength(1);

    const snapshot = readLiveSnapshot(sessionId);
    expect(snapshot?.memories).toHaveLength(1);
    expect(snapshot?.history[0]?.chunk_id).toBe(chunk.chunk_id);

    const state = JSON.parse(readFileSync(getLiveStatePath(sessionId), "utf8"));
    expect(state.extracted_ranges).toHaveLength(1);
    expect(state.extracted_ranges[0].chunk_id).toBe(chunk.chunk_id);
    expect(state.memories.map((entry: { what: string }) => entry.what)).toEqual(["a fact"]);

    const blockDir = getLiveBlockDir(sessionId, "block-1");
    expect(existsSync(join(blockDir, "extractor-output.json"))).toBe(true);
    expect(existsSync(join(blockDir, "memories.json"))).toBe(true);
    // Import archives are assembled at import time, not rewritten per commit.
    expect(existsSync(join(getLiveMethodDir(sessionId), "import.zip"))).toBe(false);

    const attempt = loadLiveAttemptData(sessionId, "block-1", 2);
    expect(attempt.usage).toEqual({ input: 10, output: 2 });
    expect(attempt.output).toEqual({ requests: [{ request_seq: 1 }] });
    expect(loadLatestLiveAttemptData(sessionId, "block-1")?.attempt).toBe(2);
    expect(() => loadLiveAttemptData(sessionId, "block-1", 1)).toThrow(/no committed output/);
  });

  test("a later block's result memory set wins over the stale first set", () => {
    const first = fixture("live-two-sets");
    const second = fixture("live-two-sets", "block-2", "b");
    enqueueLiveBlock(first.sessionId, first.descriptor);
    enqueueLiveBlock(second.sessionId, second.descriptor);

    markLiveBlockRunning(first.sessionId, "block-1");
    const firstChunk = readLiveBlock(first.sessionId, "block-1").chunk;
    commitLiveBlock(first.sessionId, "block-1", {
      mode: "extract",
      result: makeResult(firstChunk.chunk_id, [memory(firstChunk.chunk_id, "first fact")]),
    });

    markLiveBlockRunning(first.sessionId, "block-2");
    const secondChunk = readLiveBlock(first.sessionId, "block-2").chunk;
    const secondMemory = memory(secondChunk.chunk_id, "second fact");
    commitLiveBlock(first.sessionId, "block-2", {
      mode: "extract",
      result: {
        memories: [memory(firstChunk.chunk_id, "first fact"), secondMemory],
        changes: { created: [secondMemory.ref], updated: [], removed: [] },
      },
    });

    const snapshot = readLiveSnapshot(first.sessionId);
    expect(snapshot?.memories.map((entry) => entry.what)).toEqual(["first fact", "second fact"]);
  });

  test("a zero-memory block still marks its range extracted", () => {
    const { sessionId, descriptor } = fixture("live-zero");
    enqueueLiveBlock(sessionId, descriptor);
    markLiveBlockRunning(sessionId, "block-1");
    const chunk = readLiveBlock(sessionId, "block-1").chunk;
    const committed = commitLiveBlock(sessionId, "block-1", {
      mode: "extract",
      result: { memories: [], changes: { created: [], updated: [], removed: [] } },
    });
    expect(committed.snapshot.memories).toEqual([]);
    expect(committed.snapshot.chunks).toHaveLength(1);
    const state = JSON.parse(readFileSync(getLiveStatePath(sessionId), "utf8"));
    expect(state.extracted_ranges[0].chunk_id).toBe(chunk.chunk_id);
    expect(state.status).toBe("extracted");
  });

  test("rejects a later range that re-includes already-extracted entries", () => {
    const first = fixture("live-overlap");
    const second = fixture("live-overlap", "block-2");
    enqueueLiveBlock(first.sessionId, first.descriptor);
    // Reuse the same session file so the second chunk covers the same entries.
    const duplicate: LiveBlockDescriptor = {
      ...second.descriptor,
      block_id: "block-2",
      source_chunk: first.descriptor.source_chunk,
      native_entry_ids: first.descriptor.native_entry_ids,
      start_entry_id: first.descriptor.start_entry_id,
      end_entry_id: first.descriptor.end_entry_id,
      current_anchor_entry_id: first.descriptor.current_anchor_entry_id,
    };
    enqueueLiveBlock(first.sessionId, duplicate);

    markLiveBlockRunning(first.sessionId, "block-1");
    const chunk = readLiveBlock(first.sessionId, "block-1").chunk;
    commitLiveBlock(first.sessionId, "block-1", {
      mode: "extract",
      result: makeResult(chunk.chunk_id),
    });

    markLiveBlockRunning(first.sessionId, "block-2");
    expect(() =>
      commitLiveBlock(first.sessionId, "block-2", {
        mode: "extract",
        result: makeResult(chunk.chunk_id),
      })
    ).toThrow(/already extracted|re-includes/);
  });

  test("requeues an abandoned running block for automatic retry", () => {
    const { sessionId, descriptor } = fixture("live-reconcile");
    enqueueLiveBlock(sessionId, descriptor);
    markLiveBlockRunning(sessionId, "block-1");
    const reconciled = reconcileLiveQueue(sessionId);
    expect(reconciled.blocks[0]?.status).toBe("reserved");
    expect(reconciled.blocks[0]?.attempt).toBe(1);
    expect(reconciled.blocks[0]?.error).toBeUndefined();
    expect(reconciled.blocks[0]?.attempts[0]?.status).toBe("failed");
    expect(reconciled.blocks[0]?.attempts[0]?.failure_path).toBeDefined();
    expect(reconcileLiveQueue(sessionId).blocks[0]?.status).toBe("reserved");
    const retried = markLiveBlockRunning(sessionId, "block-1");
    expect(retried.attempt).toBe(2);
    expect(retried.attempts.map((pointer) => pointer.status)).toEqual(["failed", "running"]);
  });

  test("does not autoqueue a genuine failure", () => {
    const { sessionId, descriptor } = fixture("live-reconcile-failed");
    enqueueLiveBlock(sessionId, descriptor);
    markLiveBlockRunning(sessionId, "block-1");
    markLiveBlockFailed(sessionId, "block-1", { error: "provider error" });
    const reconciled = reconcileLiveQueue(sessionId);
    expect(reconciled.blocks[0]?.status).toBe("failed");
    expect(reconciled.blocks[0]?.error).toBe("provider error");
    expect(reconciled.blocks[0]?.attempts[0]?.status).toBe("failed");
  });

  test("rejects reconcile while another process holds the claim", () => {
    const { sessionId, descriptor } = fixture("live-reconcile-claim");
    enqueueLiveBlock(sessionId, descriptor);
    markLiveBlockRunning(sessionId, "block-1");
    const extractionId = resolveLiveExtractionId(sessionId) as string;
    const acquired = acquireClaim(sessionId, extractionId);
    if (acquired.status !== "acquired") throw new Error("expected to acquire the claim");
    try {
      expect(() => reconcileLiveQueue(sessionId)).toThrow(/another claim is active/);
      const wrong = { ...acquired.claim, claimId: "claim-other" };
      expect(() => reconcileLiveQueue(sessionId, { claim: wrong })).toThrow(
        /supplied claim is not active/
      );
      expect(loadLiveQueue(sessionId).blocks[0]?.status).toBe("running");
      const reconciled = reconcileLiveQueue(sessionId, { claim: acquired.claim });
      expect(reconciled.blocks[0]?.status).toBe("reserved");
    } finally {
      releaseClaim(sessionId, acquired.claim);
    }
  });

  test("recovers a crash without adopting a second result", () => {
    const { sessionId, descriptor } = fixture("live-reconcile-crash");
    enqueueLiveBlock(sessionId, descriptor);
    markLiveBlockRunning(sessionId, "block-1");
    const chunk = readLiveBlock(sessionId, "block-1").chunk;
    const first = commitLiveBlock(sessionId, "block-1", {
      mode: "extract",
      result: makeResult(chunk.chunk_id, [memory(chunk.chunk_id, "first adopted fact")]),
    });
    expect(first.snapshot.history).toHaveLength(1);

    // Simulate a crash after the state write but before the queue pointer: the
    // extracted range exists while the block still looks running.
    const state = JSON.parse(readFileSync(getLiveStatePath(sessionId), "utf8"));
    atomicWriteJsonSync(getLiveStatePath(sessionId), {
      ...state,
      blocks: state.blocks.map((block: Record<string, unknown>) => ({
        ...block,
        status: "running",
        finished_at: undefined,
      })),
    });

    const reconciled = reconcileLiveQueue(sessionId);
    expect(reconciled.blocks[0]?.status).toBe("reserved");
    markLiveBlockRunning(sessionId, "block-1");
    const second = commitLiveBlock(sessionId, "block-1", {
      mode: "recover-accepted",
      result: makeResult(chunk.chunk_id, [memory(chunk.chunk_id, "second attempt fact")]),
    });
    expect(second.snapshot.history).toHaveLength(1);
    expect(second.snapshot.chunks).toHaveLength(1);
    expect(second.snapshot.chunks[0]?.chunk_id).toBe(chunk.chunk_id);
    // The first committed result stays authoritative; the retry is not adopted.
    expect(second.snapshot.memories[0]?.what).toBe("first adopted fact");
    expect(second.block.attempts.map((pointer) => pointer.status)).toEqual(["failed", "complete"]);
  });

  test("pauseLiveBlock requeues a running block for recovery", () => {
    const { sessionId, descriptor } = fixture("live-pause");
    enqueueLiveBlock(sessionId, descriptor);
    markLiveBlockRunning(sessionId, "block-1");
    const paused = pauseLiveBlock(sessionId, "block-1");
    expect(paused.status).toBe("reserved");
    expect(paused.attempts[0]?.status).toBe("failed");
  });

  test("requires explicit resume to re-enter a running block", () => {
    const { sessionId, descriptor } = fixture("live-resume");
    enqueueLiveBlock(sessionId, descriptor);
    markLiveBlockRunning(sessionId, "block-1");
    expect(() => markLiveBlockRunning(sessionId, "block-1")).toThrow(/already running/);
    const resumed = markLiveBlockRunning(sessionId, "block-1", { allowResume: true });
    expect(resumed.attempt).toBe(2);
  });

  test("marks blocked blocks without deleting them", () => {
    const { sessionId, descriptor } = fixture("live-blocked");
    enqueueLiveBlock(sessionId, descriptor);
    const blocked = markLiveBlockBlocked(sessionId, "block-1", "source missing");
    expect(blocked.status).toBe("blocked");
    expect(loadLiveQueue(sessionId).blocks[0]?.status).toBe("blocked");
  });
});

describe("reserved state hooks", () => {
  test("round-trips the archive receipt and cleared pending markers", () => {
    const { sessionId, descriptor } = fixture("live-hooks");
    enqueueLiveBlock(sessionId, descriptor);

    updateLiveArchiveReceipt(sessionId, {
      archive_sha256: `sha256:${"a".repeat(64)}`,
      operation_id: "op-1",
      submitted_at: "2026-01-02T00:00:00Z",
      status: "accepted",
    });
    setLiveCoveredMarkerIds(sessionId, ["marker-1", "marker-2"]);

    const state = readLiveStateFile(sessionId);
    expect(state.receipt?.operation_id).toBe("op-1");
    expect(state.receipt?.status).toBe("accepted");
    expect(state.covered_marker_ids).toEqual(["marker-1", "marker-2"]);
    // The queue is preserved across receipt/marker updates.
    expect(state.blocks.map((block) => block.block_id)).toEqual(["block-1"]);
  });
});

describe("fail-closed behavior", () => {
  test("loadLiveQueue rejects a corrupt state file", () => {
    const { sessionId, descriptor } = fixture("live-corrupt");
    enqueueLiveBlock(sessionId, descriptor);
    writeFileSync(getLiveStatePath(sessionId), "{not json");
    expect(() => loadLiveQueue(sessionId)).toThrow(/not valid JSON/);
  });

  test("commit rejects an out-of-range source citation", () => {
    const { sessionId, descriptor } = fixture("live-badref");
    enqueueLiveBlock(sessionId, descriptor);
    markLiveBlockRunning(sessionId, "block-1");
    const chunk = readLiveBlock(sessionId, "block-1").chunk;
    const result = makeResult(chunk.chunk_id);
    result.memories[0]!.source_refs = [{ chunk_id: chunk.chunk_id, content_index: 99 }];
    expect(() => commitLiveBlock(sessionId, "block-1", { mode: "extract", result })).toThrow(
      /out of range/
    );
  });

  test("verifyLiveBlockSource reports a missing source as an actionable block", () => {
    const { sessionId, descriptor } = fixture("live-missing");
    enqueueLiveBlock(sessionId, descriptor);
    writeFileSync(descriptor.source_session_file, "");
    const result = verifyLiveBlockSource(sessionId, "block-1");
    expect(result.ok).toBe(false);
    expect(result.errors.join("; ")).toMatch(/unavailable|blocked/);
  });

  test("verifyLiveBlockSource accepts a matching source session", () => {
    const { sessionId, descriptor } = fixture("live-source-ok", "block-ok");
    enqueueLiveBlock(sessionId, descriptor);
    expect(verifyLiveBlockSource(sessionId, "block-ok")).toEqual({ ok: true, errors: [] });
  });

  test("verifyLiveBlockSource re-applies the file-wide source cutoff", () => {
    const { sessionId, descriptor } = fixture("live-source-cutoff");
    enqueueLiveBlock(sessionId, descriptor);
    // Append a rotation marker after the block: everything physically before it
    // is now out of scope, so the queued range must block instead of extracting.
    const marker = {
      type: "custom",
      id: "late-boundary",
      parentId: null,
      timestamp: "2026-01-01T00:00:05Z",
      customType: "hindsight-ignore-prior",
      data: { version: 1 },
    };
    writeFileSync(
      descriptor.source_session_file,
      `${readFileSync(descriptor.source_session_file, "utf8")}${JSON.stringify(marker)}\n`
    );
    const result = verifyLiveBlockSource(sessionId, "block-1");
    expect(result.ok).toBe(false);
    expect(result.errors.join("; ")).toMatch(/before the file-wide source boundary/);
  });

  test("findLatestLiveRun returns null without a live run", () => {
    expect(findLatestLiveRun("live-none")).toBeNull();
    expect(resolveLiveExtractionId("live-none")).toBeNull();
  });

  test("readLiveSnapshot returns null before any commit", () => {
    const { sessionId, descriptor } = fixture("live-nosnapshot");
    enqueueLiveBlock(sessionId, descriptor);
    expect(readLiveSnapshot(sessionId)).toBeNull();
  });
});

describe("invalidation and open questions", () => {
  test("soft-invalidates a committed block without deleting its records", () => {
    const { sessionId, descriptor } = fixture("live-invalidate");
    enqueueLiveBlock(sessionId, descriptor);
    markLiveBlockRunning(sessionId, "block-1");
    const chunk = readLiveBlock(sessionId, "block-1").chunk;
    const result = makeResult(chunk.chunk_id);
    commitLiveBlock(sessionId, "block-1", { mode: "extract", result });
    const ref = result.memories[0]?.ref;
    if (!ref) throw new Error("expected a committed memory");

    const first = invalidateLiveBlocks(sessionId, ["block-1"], { reason: "test" });
    expect(first.invalidated).toEqual(["block-1"]);
    expect(liveInvalidatedBlockIds(sessionId)).toEqual(["block-1"]);
    expect(liveInvalidatedMemoryRefs(sessionId)).toEqual([ref]);
    expect(readLiveSnapshot(sessionId)?.memories).toHaveLength(1);

    // Idempotent: a second invalidation adds nothing and keeps the record.
    expect(invalidateLiveBlocks(sessionId, ["block-1"]).invalidated).toEqual([]);
    expect(readLiveStateFile(sessionId).invalidated_blocks[0]?.block_id).toBe("block-1");
  });

  test("persists questions written through the shared store and preserves answered history across a redo", () => {
    const { sessionId, descriptor } = fixture("live-questions");
    enqueueLiveBlock(sessionId, descriptor);
    markLiveBlockRunning(sessionId, "block-1");
    const chunk = readLiveBlock(sessionId, "block-1").chunk;
    commitLiveBlock(sessionId, "block-1", { mode: "extract", result: makeResult(chunk.chunk_id) });

    // Live extraction records no questions; the shared store API stays usable
    // for the historical method, which is the mechanism's real owner.
    applyCommittedLiveQuestions(sessionId, "block-1", [
      {
        question: "Was the date June 10 or June 11?",
        source_refs: [`${chunk.chunk_id}#0`],
        recorded: "Kept the month only.",
        suggestions: ["Check the calendar"],
      },
    ]);

    const questions = readLiveQuestions(sessionId).questions;
    expect(questions).toHaveLength(1);
    expect(questions[0]?.id).toBe("block-1:q1");
    expect(questions[0]?.status).toBe("open");

    const file = readLiveQuestions(sessionId);
    file.questions[0] = {
      ...(file.questions[0] as (typeof file.questions)[number]),
      status: "answered",
      answer: "June 11",
    };
    writeFileSync(getLiveQuestionsPath(sessionId), JSON.stringify(file));

    markLiveBlockRunning(sessionId, "block-1", { mode: "reroll" });
    commitLiveBlock(sessionId, "block-1", {
      mode: "reroll",
      result: makeResult(chunk.chunk_id),
    });
    const preserved = readLiveQuestions(sessionId).questions;
    expect(preserved).toHaveLength(1);
    expect(preserved[0]?.status).toBe("answered");

    markLiveQuestionsResolved(sessionId, [preserved[0]?.id as string], "block-1");
    expect(readLiveQuestions(sessionId).questions[0]?.resolved_at).toBeTruthy();
  });

  test("redo intent survives a failure and is discharged only by a commit", () => {
    const { sessionId, descriptor } = fixture("live-redo-intent");
    enqueueLiveBlock(sessionId, descriptor);
    markLiveBlockRunning(sessionId, "block-1");
    const chunk = readLiveBlock(sessionId, "block-1").chunk;
    commitLiveBlock(sessionId, "block-1", { mode: "extract", result: makeResult(chunk.chunk_id) });

    // A reroll that never reaches commit leaves its intent behind.
    expect(persistLiveRedoIntent(sessionId, "block-1").redo_pending).toBe("redo");
    markLiveBlockRunning(sessionId, "block-1", { mode: "reroll" });
    markLiveBlockFailed(sessionId, "block-1", { error: "provider exploded" });
    const failed = loadLiveQueue(sessionId).blocks[0];
    expect(failed?.redo_pending).toBe("redo");
    expect(failed?.status).toBe("failed");
    // The failed reroll did not disturb the committed block.
    expect(readLiveStateFile(sessionId).extracted_ranges).toHaveLength(1);

    // Only a committed redo discharges the intent.
    markLiveBlockRunning(sessionId, "block-1", { mode: "reroll" });
    commitLiveBlock(sessionId, "block-1", {
      mode: "reroll",
      result: makeResult(chunk.chunk_id),
    });
    expect(loadLiveQueue(sessionId).blocks[0]?.redo_pending).toBeUndefined();
  });

  test("commit modes fail closed when they disagree with accepted state", () => {
    const committed = fixture("live-mode-accepted");
    enqueueLiveBlock(committed.sessionId, committed.descriptor);
    markLiveBlockRunning(committed.sessionId, "block-1");
    const chunk = readLiveBlock(committed.sessionId, "block-1").chunk;
    commitLiveBlock(committed.sessionId, "block-1", {
      mode: "extract",
      result: makeResult(chunk.chunk_id),
    });

    // A committed block is only reopened to replace its result.
    expect(() => markLiveBlockRunning(committed.sessionId, "block-1")).toThrow(/already complete/);
    markLiveBlockRunning(committed.sessionId, "block-1", { mode: "reroll" });
    // It never adopts a second result: the fresh attempt may recover the
    // accepted commit but not replace it unless the mode says reroll.
    expect(() =>
      commitLiveBlock(committed.sessionId, "block-1", {
        mode: "extract",
        result: makeResult(chunk.chunk_id, [memory(chunk.chunk_id, "second result")]),
      })
    ).toThrow(/already committed/);
    const recovered = commitLiveBlock(committed.sessionId, "block-1", {
      mode: "recover-accepted",
      result: makeResult(chunk.chunk_id, [memory(chunk.chunk_id, "ignored result")]),
    });
    expect(recovered.snapshot.memories.map((entry) => entry.what)).toEqual(["a fact"]);

    // An uncommitted block cannot reroll or recover.
    const fresh = fixture("live-mode-fresh");
    enqueueLiveBlock(fresh.sessionId, fresh.descriptor);
    markLiveBlockRunning(fresh.sessionId, "block-1");
    const freshChunk = readLiveBlock(fresh.sessionId, "block-1").chunk;
    const freshResult = makeResult(freshChunk.chunk_id);
    expect(() =>
      commitLiveBlock(fresh.sessionId, "block-1", { mode: "reroll", result: freshResult })
    ).toThrow(/reroll requires a committed block/);
    expect(() =>
      commitLiveBlock(fresh.sessionId, "block-1", {
        mode: "recover-accepted",
        result: freshResult,
      })
    ).toThrow(/no accepted commit to recover/);
  });

  test("live extraction commits no questions", () => {
    const { sessionId, descriptor } = fixture("live-no-questions");
    enqueueLiveBlock(sessionId, descriptor);
    markLiveBlockRunning(sessionId, "block-1");
    const chunk = readLiveBlock(sessionId, "block-1").chunk;
    commitLiveBlock(sessionId, "block-1", { mode: "extract", result: makeResult(chunk.chunk_id) });
    expect(readLiveQuestions(sessionId).questions).toEqual([]);
  });

  test("loads a pre-invalidation state that lacks the new field", () => {
    const { sessionId, descriptor } = fixture("live-legacy-state");
    enqueueLiveBlock(sessionId, descriptor);
    const statePath = getLiveStatePath(sessionId);
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    delete state.invalidated_blocks;
    writeFileSync(statePath, JSON.stringify(state));
    expect(readLiveStateFile(sessionId).invalidated_blocks).toEqual([]);
  });
});

describe("crash-window artifact adoption", () => {
  test("a retry adopts the attempt marker an interrupted start left behind", () => {
    const { sessionId, descriptor } = fixture("live-crash-marker");
    enqueueLiveBlock(sessionId, descriptor);
    // Simulate the crash window: the marker was written, the state never moved.
    const attemptDir = join(getLiveBlockDir(sessionId, "block-1"), "attempts", "000001");
    mkdirSync(attemptDir, { recursive: true });
    writeFileSync(
      join(attemptDir, "attempt.json"),
      `${JSON.stringify({
        block_id: "block-1",
        attempt: 1,
        started_at: "2026-01-01T00:00:00.000Z",
        status: "running",
      })}\n`
    );
    // The retry adopts the leftover record instead of refusing the rewrite.
    const started = markLiveBlockRunning(sessionId, "block-1");
    expect(started.status).toBe("running");
    expect(started.attempt).toBe(1);
    expect(started.started_at).toBe("2026-01-01T00:00:00.000Z");
    expect(readFileSync(join(attemptDir, "attempt.json"), "utf8")).toContain(
      "2026-01-01T00:00:00.000Z"
    );
  });

  test("a conflicting attempt marker still fails closed", () => {
    const { sessionId, descriptor } = fixture("live-crash-marker-conflict");
    enqueueLiveBlock(sessionId, descriptor);
    const attemptDir = join(getLiveBlockDir(sessionId, "block-1"), "attempts", "000001");
    mkdirSync(attemptDir, { recursive: true });
    writeFileSync(
      join(attemptDir, "attempt.json"),
      `${JSON.stringify({ block_id: "block-1", attempt: 2, status: "running" })}\n`
    );
    expect(() => markLiveBlockRunning(sessionId, "block-1")).toThrow();
  });

  test("reconciliation adopts a failure record an interrupted failure left behind", () => {
    const { sessionId, descriptor } = fixture("live-crash-failure");
    enqueueLiveBlock(sessionId, descriptor);
    markLiveBlockRunning(sessionId, "block-1");
    // Simulate the crash window: failure.json written, the state still running.
    const attemptDir = join(getLiveBlockDir(sessionId, "block-1"), "attempts", "000001");
    writeFileSync(
      join(attemptDir, "failure.json"),
      `${JSON.stringify({
        block_id: "block-1",
        attempt: 1,
        failed_at: "2026-01-01T00:00:00.000Z",
        error: "provider exploded",
      })}\n`
    );
    // Recovery must adopt it instead of refusing the incompatible rewrite.
    reconcileLiveQueue(sessionId);
    const block = readLiveBlock(sessionId, "block-1").block;
    expect(block.status).toBe("reserved");
    expect(block.attempts[0]?.status).toBe("failed");
  });
});

describe("replacement restores what the superseded attempt changed", () => {
  test("an earlier update and removal revert unless the reroll re-asserts them", () => {
    const first = fixture("live-reroll-restore", "block-1", "a");
    const second = fixture("live-reroll-restore", "block-2", "b");
    enqueueLiveBlock(first.sessionId, first.descriptor);
    enqueueLiveBlock(first.sessionId, second.descriptor);
    const chunk1 = readLiveBlock(first.sessionId, "block-1").chunk;
    const chunk2 = readLiveBlock(first.sessionId, "block-2").chunk;

    // Block one creates two memories.
    const created = [
      memory(chunk1.chunk_id, "keep me", 1),
      memory(chunk1.chunk_id, "remove me", 2),
    ];
    markLiveBlockRunning(first.sessionId, "block-1");
    commitLiveBlock(first.sessionId, "block-1", {
      mode: "extract",
      result: {
        memories: created,
        changes: { created: created.map((entry) => entry.ref), updated: [], removed: [] },
      },
    });

    // Block two edits one and removes the other.
    markLiveBlockRunning(first.sessionId, "block-2");
    commitLiveBlock(first.sessionId, "block-2", {
      mode: "extract",
      result: {
        memories: [{ ...created[0]!, what: "edited by block two" }],
        changes: {
          created: [],
          updated: [created[0]!.ref],
          removed: [created[1]!.ref],
        },
      },
    });
    expect(readLiveSnapshot(first.sessionId)?.memories.map((entry) => entry.what)).toEqual([
      "edited by block two",
    ]);

    // The reroll replaces block two with an unrelated fact and does not
    // re-assert its edit or its removal: both revert to the pre-target state.
    markLiveBlockRunning(first.sessionId, "block-2", { mode: "reroll" });
    commitLiveBlock(first.sessionId, "block-2", {
      mode: "reroll",
      result: makeResult(chunk2.chunk_id),
    });
    expect(
      readLiveSnapshot(first.sessionId)
        ?.memories.map((entry) => entry.what)
        .sort()
    ).toEqual(["a fact", "keep me", "remove me"]);
  });
});
