/**
 * Integration tests for the main-agent-live queue runner.
 *
 * These drive the real durable store, real source preparation, the real memory
 * dispatcher, and the real bounded loop. Only the external provider stream and
 * bank-config boundary are faked.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as nodeFs from "node:fs";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Api, AssistantMessage, Model, StopReason, Usage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { HindsightClientWrapper } from "../../src/client";
import type { HindsightConfig } from "../../src/config";
import { parseSessionFile } from "../../src/document";
import type { ExtractionMethod } from "../../src/extraction/config";
import {
  acquireClaim,
  createExtractionId,
  getSessionExtractionDir,
  releaseClaim,
} from "../../src/extraction/store";
import {
  LIVE_EXTRACTION_METHOD,
  type LiveBlockDescriptor,
} from "../../src/live-extraction/descriptor";
import {
  liveDisplayRecordsLoader,
  readLiveDisplayRecords,
} from "../../src/live-extraction/display-store";
import type { LiveDisplayRecord } from "../../src/live-extraction/display-types";
import {
  isProviderErrorOnlyRange,
  liveBlockIdFor,
  processLiveQueue,
} from "../../src/live-extraction/pipeline";
import { getActiveLiveRuntime, registerLiveExtraction } from "../../src/live-extraction/runtime";
import { prepareLiveSourceChunk } from "../../src/live-extraction/source";
import {
  enqueueLiveBlock,
  ensureLiveRun,
  getLiveAttemptReportPath,
  getLiveBlockDir,
  getLiveForkBaselinePath,
  getLiveLogPath,
  getLiveMethodDir,
  invalidateLiveBlocks,
  listLiveAttempts,
  liveInvalidatedBlockIds,
  loadLiveAttemptData,
  loadLiveQueue,
  markLiveBlockBlocked,
  markLiveBlockFailed,
  markLiveBlockRunning,
  readLiveDescriptor,
  readLiveForkBaseline,
  readLivePendingBlocks,
  readLiveSnapshot,
  readLiveStateFile,
  setLiveBackfillPending,
  writeLiveForkBaseline,
} from "../../src/live-extraction/store";
import { markStartupReady, resetRuntimeState } from "../../src/runtime-state";
import {
  createMockContext,
  createMockPi,
  setupTempAgentDir,
  testConfig,
  writeSessionFile,
} from "../fixtures";

setupTempAgentDir("live-runtime");

let sequence = 0;

beforeEach(() => {
  resetRuntimeState();
  markStartupReady();
});

afterEach(() => resetRuntimeState());

function liveConfig(overrides: Partial<HindsightConfig> = {}): HindsightConfig {
  return { ...testConfig, defaultExtractionMethod: "main-agent-live", ...overrides };
}

function model(): Model<Api> {
  return {
    id: "faux-model",
    name: "Faux Model",
    api: "faux",
    provider: "faux",
    baseUrl: "http://localhost:0",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 4096,
  };
}

function usage(): Usage {
  return {
    input: 100,
    output: 10,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 110,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function assistant(
  content: AssistantMessage["content"],
  stopReason: StopReason = "toolUse"
): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: "faux",
    provider: "faux",
    model: "faux-model",
    usage: usage(),
    stopReason,
    timestamp: 0,
  };
}

/** One response's batch text, built from ops the model would send. */
function batchContent(ops: unknown[]) {
  return { type: "text" as const, text: JSON.stringify({ ops }) };
}

function finalizeCall(_id: string) {
  return batchContent([{ op: "finalize" }]);
}

function upsertCall(_id: string, text: string) {
  return batchContent([{ op: "upsert", memories: [memoryInput(text)] }]);
}

/** A response whose text is exactly one JSON batch (the primary carrier). */
function batchMessage(ops: unknown[], stopReason: StopReason = "stop"): AssistantMessage {
  return assistant([{ type: "text", text: JSON.stringify({ ops }) }], stopReason);
}

function memoryInput(text: string) {
  return {
    what: text,
    fact_type: "world",
    context: "integration context",
    source_refs: [{ content_index: 0 }],
    start: null,
    end: null,
    entities: [],
    causal_relations: [],
  };
}

/** A scripted stream boundary; each call returns the next assistant message. */
function scriptedStream(messages: AssistantMessage[]) {
  let index = 0;
  return {
    streamSimple: (_model: Model<Api>) => ({
      result: async () => {
        const message = messages[index];
        index += 1;
        if (!message) throw new Error("no more scripted responses");
        return message;
      },
    }),
  };
}

function fakeClient(): HindsightClientWrapper {
  return {
    getBankExtractionInputs: async () => ({
      success: true,
      inputs: { retainMission: "Remember durable facts.", entityLabels: [] },
    }),
  } as unknown as HindsightClientWrapper;
}

interface Harness {
  sessionId: string;
  sessionPath: string;
  ctx: ExtensionContext;
  config: HindsightConfig;
}

function makeHarness(): Harness {
  sequence += 1;
  const sessionId = `live-runtime-${sequence}`;
  const ctx = createMockContext({ _sessionId: sessionId });
  const dir = dirname(ctx.sessionManager.getSessionFile() as string);
  const sessionPath = writeSessionFile(dir, sessionId, {
    messages: [{ role: "user", content: [{ type: "text", text: "Hello world" }] }],
  });
  appendFileSync(
    sessionPath,
    `${JSON.stringify({
      type: "custom",
      id: `${sessionId}-live-method`,
      parentId: null,
      timestamp: new Date().toISOString(),
      customType: "hindsight-meta",
      data: { extractionMethod: LIVE_EXTRACTION_METHOD },
    })}\n`
  );
  (ctx.sessionManager as unknown as { getSessionFile: () => string }).getSessionFile = () =>
    sessionPath;
  return { sessionId, sessionPath, ctx, config: liveConfig() };
}

/** Build and enqueue a descriptor for one explicit range of the session. */
function enqueueRange(
  harness: Harness,
  nativeEntryIds: string[],
  overrides: Partial<LiveBlockDescriptor> = {}
): { blockId: string; descriptor: LiveBlockDescriptor } {
  const parsed = parseSessionFile(harness.sessionPath);
  const chunk = prepareLiveSourceChunk({
    entries: parsed.entries,
    entryIds: nativeEntryIds,
    config: harness.config,
    boundaryId: nativeEntryIds.at(-1),
  });
  const blockId = liveBlockIdFor(harness.sessionId, nativeEntryIds.at(-1) as string);
  const descriptor: LiveBlockDescriptor = {
    method: LIVE_EXTRACTION_METHOD,
    session_id: harness.sessionId,
    source_session_file: harness.sessionPath,
    block_id: blockId,
    extraction_id: "2026-01-01T00-00-00.000Z-deadbeef",
    start_entry_id: nativeEntryIds[0] as string,
    end_entry_id: nativeEntryIds.at(-1) as string,
    current_anchor_entry_id: nativeEntryIds.at(-1) as string,
    native_entry_ids: nativeEntryIds,
    cwd: parsed.header.cwd,
    bank_id: harness.config.bankId,
    source_chunk: chunk,
    request: { model: "faux-model", provider: "faux", api: "faux" },
    created_at: new Date().toISOString(),
    ...overrides,
  };
  enqueueLiveBlock(harness.sessionId, descriptor);
  return { blockId, descriptor };
}

function messageEntryIds(harness: Harness): string[] {
  return parseSessionFile(harness.sessionPath)
    .entries.filter((entry) => entry.type === "message" && entry.message)
    .map((entry) => entry.id);
}

function ctxWithRegistry(
  harness: Harness,
  stream: ReturnType<typeof scriptedStream>
): ExtensionContext {
  return {
    ...(harness.ctx as unknown as Record<string, unknown>),
    modelRegistry: { find: () => model(), streamSimple: stream.streamSimple },
  } as unknown as ExtensionContext;
}

function baseOptions(harness: Harness, stream: ReturnType<typeof scriptedStream>) {
  const registry = {
    find: () => model(),
    streamSimple: stream.streamSimple,
  } as unknown as ExtensionContext["modelRegistry"];
  return {
    sessionId: harness.sessionId,
    sessionPath: harness.sessionPath,
    config: harness.config,
    client: fakeClient(),
    ctx: ctxWithRegistry(harness, stream),
    getFrozenCapture: () => ({
      context: {
        messages: [
          { role: "user" as const, content: [{ type: "text" as const, text: "hi" }], timestamp: 0 },
        ],
      },
      model: model(),
      streamOptions: {},
      registry,
      metadata: { model: "faux-model", provider: "faux", api: "faux" },
      warnings: [],
    }),
  };
}

describe("provider-error-only detection", () => {
  it("is true only when the whole range is an errored assistant turn", () => {
    const entries = [
      {
        type: "message",
        id: "a1",
        parentId: null,
        timestamp: "2026-01-01T00:00:00.000Z",
        message: { role: "assistant", content: [], stopReason: "error", errorMessage: "boom" },
      },
      {
        type: "message",
        id: "a2",
        parentId: "a1",
        timestamp: "2026-01-01T00:00:01.000Z",
        message: { role: "assistant", content: [{ type: "text", text: "hi" }], stopReason: "stop" },
      },
    ];
    expect(isProviderErrorOnlyRange(entries, ["a1"])).toBe(true);
    expect(isProviderErrorOnlyRange(entries, ["a1", "a2"])).toBe(false);
    expect(isProviderErrorOnlyRange(entries, ["a2"])).toBe(false);
  });
});

describe("processLiveQueue", () => {
  it("commits a finalized result and builds a local archive without publishing", async () => {
    const harness = makeHarness();
    const nativeEntryIds = messageEntryIds(harness);
    const { blockId } = enqueueRange(harness, nativeEntryIds);
    const stream = scriptedStream([
      assistant([upsertCall("c1", "The user likes integration tests.")]),
      assistant([finalizeCall("c2")]),
    ]);
    const client = fakeClient();

    const result = await processLiveQueue({ ...baseOptions(harness, stream), client });

    expect(result.processed).toBe(1);
    expect(result.paused).toBe(false);

    const snapshot = readLiveSnapshot(harness.sessionId);
    expect(snapshot?.memories.map((memory) => memory.what)).toEqual([
      "The user likes integration tests.",
    ]);
    expect(snapshot?.history).toHaveLength(1);

    const queue = loadLiveQueue(harness.sessionId);
    expect(queue.blocks.find((block) => block.block_id === blockId)?.status).toBe("complete");

    const runDir = getLiveMethodDir(harness.sessionId);
    expect(existsSync(`${runDir}/review.md`)).toBe(true);
    // The import archive is assembled at import time, not per commit.
    expect(existsSync(`${runDir}/import.zip`)).toBe(false);
  });

  it("restores persisted request settings on the cold path", async () => {
    const harness = makeHarness();
    enqueueRange(harness, messageEntryIds(harness), {
      request: {
        model: "faux-model",
        provider: "faux",
        api: "faux",
        request_options: {
          stream_options: {
            temperature: 0.25,
            maxTokens: 1234,
            samplingParams: { top_p: 0.5 },
          },
        },
      },
    });

    let received: Record<string, unknown> | undefined;
    const stream = {
      streamSimple: (_model: Model<Api>, _context: unknown, options: unknown) => {
        received = options as Record<string, unknown>;
        return { result: async () => assistant([finalizeCall("c1")]) };
      },
    };
    const result = await processLiveQueue({
      ...baseOptions(harness, stream as unknown as ReturnType<typeof scriptedStream>),
      getFrozenCapture: () => undefined,
    });

    expect(result.processed).toBe(1);
    expect(received?.temperature).toBe(0.25);
    expect(received?.maxTokens).toBe(1234);
    expect(received?.samplingParams).toEqual({ top_p: 0.5 });
  });

  it("completes a provider-error-only block with zero memories and no model call", async () => {
    const harness = makeHarness();
    appendFileSync(
      harness.sessionPath,
      `${JSON.stringify({
        type: "message",
        id: "error-assistant",
        parentId: null,
        timestamp: new Date().toISOString(),
        message: { role: "assistant", content: [], stopReason: "error", errorMessage: "boom" },
      })}\n`
    );
    enqueueRange(harness, ["error-assistant"]);

    let requested = false;
    const stream = {
      streamSimple: () => ({
        result: async () => {
          requested = true;
          return assistant([finalizeCall("c1")]);
        },
      }),
    };

    const result = await processLiveQueue({
      ...baseOptions(harness, stream as ReturnType<typeof scriptedStream>),
    });

    expect(result.processed).toBe(1);
    expect(requested).toBe(false);
    const snapshot = readLiveSnapshot(harness.sessionId);
    expect(snapshot?.memories).toHaveLength(0);
    expect(snapshot?.chunks).toHaveLength(1);
  });

  it("blocks a reserved block when the file-wide boundary marker is invalid", async () => {
    const harness = makeHarness();
    enqueueRange(harness, messageEntryIds(harness));
    appendFileSync(
      harness.sessionPath,
      `${JSON.stringify({
        type: "custom",
        id: "invalid-boundary",
        parentId: null,
        timestamp: new Date().toISOString(),
        customType: "hindsight-ignore-prior",
        data: { version: 2 },
      })}\n`
    );

    let requested = false;
    const stream = {
      streamSimple: () => ({
        result: async () => {
          requested = true;
          return assistant([finalizeCall("c1")]);
        },
      }),
    };

    const result = await processLiveQueue({
      ...baseOptions(harness, stream as ReturnType<typeof scriptedStream>),
    });

    expect(requested).toBe(false);
    expect(result.paused).toBe(true);
    const block = loadLiveQueue(harness.sessionId).blocks[0];
    expect(block?.status).toBe("blocked");
    expect(block?.error).toContain("version = 1");
    expect(readLiveSnapshot(harness.sessionId)).toBeNull();
  });

  it("pauses later blocks behind a failed head without discarding them", async () => {
    const harness = makeHarness();
    enqueueRange(harness, messageEntryIds(harness));
    appendFileSync(
      harness.sessionPath,
      `${JSON.stringify({
        type: "message",
        id: "second-user",
        parentId: null,
        timestamp: new Date().toISOString(),
        message: { role: "user", content: [{ type: "text", text: "second turn" }] },
      })}\n`
    );
    enqueueRange(harness, ["second-user"]);

    const stream = scriptedStream([assistant([{ type: "text", text: "stopped" }], "stop")]);
    const result = await processLiveQueue({
      ...baseOptions(harness, stream),
      maxCorrectiveReminders: 0,
    });

    expect(result.failed).toBe(1);
    expect(result.paused).toBe(true);
    const queue = loadLiveQueue(harness.sessionId);
    expect(queue.blocks.map((block) => block.status)).toEqual(["failed", "reserved"]);
  });

  it("retries a failed head only when explicitly requested", async () => {
    const harness = makeHarness();
    enqueueRange(harness, messageEntryIds(harness));
    const stopStream = scriptedStream([assistant([{ type: "text", text: "stopped" }], "stop")]);
    await processLiveQueue({ ...baseOptions(harness, stopStream), maxCorrectiveReminders: 0 });
    expect(loadLiveQueue(harness.sessionId).blocks[0]?.status).toBe("failed");

    const retryStream = scriptedStream([
      assistant([upsertCall("c1", "Recovered memory.")]),
      assistant([finalizeCall("c2")]),
    ]);
    const result = await processLiveQueue({
      ...baseOptions(harness, retryStream),
      retryFailed: true,
    });
    expect(result.processed).toBe(1);
    expect(loadLiveQueue(harness.sessionId).blocks[0]?.status).toBe("complete");
    expect(readLiveSnapshot(harness.sessionId)?.memories.map((m) => m.what)).toEqual([
      "Recovered memory.",
    ]);
  });

  it("retries every failed block oldest-first and re-arms the gate after each success", async () => {
    const harness = makeHarness();
    const { blockId: firstId } = enqueueRange(harness, messageEntryIds(harness));
    appendFileSync(
      harness.sessionPath,
      `${JSON.stringify({
        type: "message",
        id: "second-user",
        parentId: null,
        timestamp: new Date().toISOString(),
        message: { role: "user", content: [{ type: "text", text: "second turn" }] },
      })}\n`
    );
    const { blockId: secondId } = enqueueRange(harness, ["second-user"]);
    for (const [blockId, error] of [
      [firstId, "boom one"],
      [secondId, "boom two"],
    ] as const) {
      markLiveBlockRunning(harness.sessionId, blockId);
      markLiveBlockFailed(harness.sessionId, blockId, { error });
    }

    const stream = scriptedStream([
      assistant([upsertCall("c1", "First recovered.")]),
      assistant([finalizeCall("c2")]),
      assistant([upsertCall("c3", "Second recovered.")]),
      assistant([finalizeCall("c4")]),
    ]);
    const result = await processLiveQueue({
      ...baseOptions(harness, stream),
      retryFailed: true,
    });

    expect(result.processed).toBe(2);
    expect(result.paused).toBe(false);
    const queue = loadLiveQueue(harness.sessionId);
    expect(queue.blocks.map((block) => block.status)).toEqual(["complete", "complete"]);
    expect(readLiveSnapshot(harness.sessionId)?.memories.map((m) => m.what)).toEqual([
      "First recovered.",
      "Second recovered.",
    ]);
  });

  it("resumes a blocked head once its guards are satisfiable", async () => {
    const harness = makeHarness();
    const { blockId } = enqueueRange(harness, messageEntryIds(harness));
    markLiveBlockRunning(harness.sessionId, blockId);
    markLiveBlockBlocked(harness.sessionId, blockId, "Session does not allow retention");

    const stream = scriptedStream([
      assistant([upsertCall("c1", "Recovered after the blocker cleared.")]),
      assistant([finalizeCall("c2")]),
    ]);
    const result = await processLiveQueue({ ...baseOptions(harness, stream) });

    expect(result.processed).toBe(1);
    expect(result.paused).toBe(false);
    expect(loadLiveQueue(harness.sessionId).blocks[0]?.status).toBe("complete");
    expect(readLiveSnapshot(harness.sessionId)?.memories.map((m) => m.what)).toEqual([
      "Recovered after the blocker cleared.",
    ]);
  });

  it("keeps a blocked head while its blocker persists", async () => {
    const harness = makeHarness();
    const { blockId } = enqueueRange(harness, messageEntryIds(harness));
    markLiveBlockRunning(harness.sessionId, blockId);
    markLiveBlockBlocked(harness.sessionId, blockId, "Session does not allow retention");
    // Retention is still disabled, so the blocked block must not consume a call.
    appendFileSync(
      harness.sessionPath,
      `${JSON.stringify({
        type: "custom",
        id: `${harness.sessionId}-retain-off`,
        parentId: null,
        timestamp: new Date().toISOString(),
        customType: "hindsight-meta",
        data: { retained: false },
      })}\n`
    );

    let requested = false;
    const stream = {
      streamSimple: () => ({
        result: async () => {
          requested = true;
          return assistant([finalizeCall("c1")]);
        },
      }),
    };
    const result = await processLiveQueue({
      ...baseOptions(harness, stream as ReturnType<typeof scriptedStream>),
      retryFailed: true,
    });

    expect(requested).toBe(false);
    expect(result.paused).toBe(true);
    expect(loadLiveQueue(harness.sessionId).blocks[0]?.status).toBe("blocked");
  });
});

describe("live request metrics", () => {
  it("a batch-only round reports its operations to the running metrics", async () => {
    const harness = makeHarness();
    enqueueRange(harness, messageEntryIds(harness));
    const updates: LiveDisplayRecord[] = [];
    const stream = scriptedStream([
      batchMessage([
        { op: "upsert", memories: [memoryInput("first fact")] },
        { op: "upsert", memories: [memoryInput("second fact")] },
      ]),
      batchMessage([{ op: "finalize" }]),
    ]);

    const result = await processLiveQueue({
      ...baseOptions(harness, stream),
      onUpdate: (record) => updates.push(record),
    });

    expect(result.processed).toBe(1);
    // The record carries the requested batch count before the observer fires,
    // so its running update already shows both operations instead of a zero.
    const running = updates.find(
      (record) => record.status === "running" && record.metrics?.requests.length === 1
    );
    expect(running?.metrics?.requests[0]?.toolCalls).toBe(2);
    const complete = updates.findLast((record) => record.status === "complete");
    expect(complete?.metrics?.requests.map((request) => request.toolCalls)).toEqual([2, 1]);
  });

  it("counts emitted native calls as zero memory operations", async () => {
    const harness = makeHarness();
    enqueueRange(harness, messageEntryIds(harness));
    const updates: LiveDisplayRecord[] = [];
    const stream = scriptedStream([
      assistant([
        {
          type: "toolCall",
          id: "batch-native-valid",
          name: "hindsight_finalize_turn",
          arguments: {},
        },
      ]),
      batchMessage([{ op: "finalize" }]),
    ]);

    const result = await processLiveQueue({
      ...baseOptions(harness, stream),
      onUpdate: (record) => updates.push(record),
    });

    expect(result.processed).toBe(1);
    const running = updates.find(
      (record) => record.status === "running" && record.metrics?.requests.length === 1
    );
    // The stray call is captured but never executed or counted.
    expect(running?.metrics?.requests[0]?.toolCalls).toBe(0);
    const complete = updates.findLast((record) => record.status === "complete");
    expect(complete?.metrics?.requests.map((request) => request.toolCalls)).toEqual([0, 1]);
  });
});

describe("extraction pause", () => {
  it("starts no request and preserves queued work while paused", async () => {
    const harness = makeHarness();
    const { blockId } = enqueueRange(harness, messageEntryIds(harness));
    let requested = false;
    const stream = {
      streamSimple: () => ({
        result: async () => {
          requested = true;
          return assistant([finalizeCall("c1")]);
        },
      }),
    };
    const result = await processLiveQueue({
      ...baseOptions(harness, stream as ReturnType<typeof scriptedStream>),
      config: { ...harness.config, extractionPause: true },
    });

    expect(requested).toBe(false);
    expect(result.paused).toBe(true);
    const block = loadLiveQueue(harness.sessionId).blocks.find((c) => c.block_id === blockId);
    expect(block?.status).toBe("reserved");
    expect(block?.attempt).toBe(0);
  });

  it("finishes the in-flight request, then requeues without failing the block", async () => {
    const harness = makeHarness();
    const { blockId } = enqueueRange(harness, messageEntryIds(harness));
    const config = { ...harness.config, extractionPause: false };
    let requests = 0;
    const stream = {
      streamSimple: () => ({
        result: async () => {
          requests += 1;
          return requests === 1
            ? assistant([upsertCall("c1", "Should not commit.")])
            : assistant([finalizeCall("c2")]);
        },
      }),
    };
    let updates = 0;
    const result = await processLiveQueue({
      ...baseOptions(harness, stream as ReturnType<typeof scriptedStream>),
      config,
      onUpdate: () => {
        updates += 1;
        // The second update follows the first provider response; pause before
        // the next request so the in-flight request finishes at its boundary.
        if (updates === 2) config.extractionPause = true;
      },
    });

    expect(requests).toBe(1);
    expect(result.paused).toBe(true);
    expect(result.failed).toBe(0);
    const block = loadLiveQueue(harness.sessionId).blocks.find((c) => c.block_id === blockId);
    expect(block?.status).toBe("reserved");
    expect(block?.attempt).toBe(1);
    expect(readLiveSnapshot(harness.sessionId)).toBeNull();
  });

  it("pauses an automatically retried reroll like any background work", async () => {
    const harness = makeHarness();
    const { blockId } = enqueueRange(harness, messageEntryIds(harness));
    await processLiveQueue({
      ...baseOptions(
        harness,
        scriptedStream([
          assistant([upsertCall("c1", "Accepted fact.")]),
          assistant([finalizeCall("c2")]),
        ])
      ),
    });
    // A reroll fails, leaving ordinary redo intent on the block.
    await processLiveQueue({
      ...baseOptions(harness, scriptedStream([])),
      explicitBlockId: blockId,
    });
    const failed = loadLiveQueue(harness.sessionId).blocks.find(
      (candidate) => candidate.block_id === blockId
    );
    expect(failed?.status).toBe("failed");
    expect(failed?.redo_pending).toBe("redo");
    expect(readLiveSnapshot(harness.sessionId)?.memories.map((m) => m.what)).toEqual([
      "Accepted fact.",
    ]);

    // The automatic retry starts its reroll, then the pause stops it at the
    // next request boundary instead of letting it replace the accepted work.
    const config = { ...harness.config, extractionPause: false };
    let requests = 0;
    const retryStream = {
      streamSimple: () => ({
        result: async () => {
          requests += 1;
          return requests === 1
            ? assistant([upsertCall("c3", "Uncommitted reroll fact.")])
            : assistant([finalizeCall("c4")]);
        },
      }),
    };
    const result = await processLiveQueue({
      ...baseOptions(harness, retryStream as unknown as ReturnType<typeof scriptedStream>),
      config,
      retryFailed: true,
      onUpdate: (record) => {
        if (record.status === "running" && record.metrics?.requests.length === 1) {
          config.extractionPause = true;
        }
      },
    });

    expect(requests).toBe(1);
    expect(result.paused).toBe(true);
    expect(readLiveSnapshot(harness.sessionId)?.memories.map((m) => m.what)).toEqual([
      "Accepted fact.",
    ]);
    const paused = loadLiveQueue(harness.sessionId).blocks.find(
      (candidate) => candidate.block_id === blockId
    );
    expect(paused?.status).toBe("reserved");
    expect(paused?.redo_pending).toBe("redo");
    expect(paused?.committed).toBeDefined();

    // The preserved intent resumes the reroll after unpause: it replaces the
    // accepted body in place instead of appending a second block.
    config.extractionPause = false;
    await processLiveQueue({
      ...baseOptions(
        harness,
        scriptedStream([
          assistant([upsertCall("c5", "Resumed reroll fact.")]),
          assistant([finalizeCall("c6")]),
        ])
      ),
      config,
      retryFailed: true,
    });
    expect(readLiveSnapshot(harness.sessionId)?.memories.map((m) => m.what)).toEqual([
      "Resumed reroll fact.",
    ]);
    const resumed = loadLiveQueue(harness.sessionId).blocks.find(
      (candidate) => candidate.block_id === blockId
    );
    expect(resumed?.status).toBe("complete");
    expect(resumed?.redo_pending).toBeUndefined();
    expect(loadLiveQueue(harness.sessionId).blocks).toHaveLength(1);
  });
});

describe("one block at a time (extract-redo / extract-step)", () => {
  it("replaces the newest block and supersedes the prior attempt", async () => {
    const harness = makeHarness();
    const { blockId } = enqueueRange(harness, messageEntryIds(harness));
    const firstStream = scriptedStream([
      assistant([upsertCall("c1", "First memory.")]),
      assistant([finalizeCall("c2")]),
    ]);
    await processLiveQueue({ ...baseOptions(harness, firstStream) });
    const before = readLiveSnapshot(harness.sessionId);
    expect(before?.memories.map((m) => m.what)).toEqual(["First memory."]);
    const oldRef = before?.memories[0]?.ref;
    if (!oldRef) throw new Error("expected a committed memory to redo");

    const redoStream = scriptedStream([
      assistant([
        {
          type: "toolCall",
          id: "r1",
          name: "hindsight_remove_memories",
          arguments: {
            refs: [{ chunk_id: oldRef.chunk_id, memory_id: oldRef.memory_id }],
            evidence_refs: [{ content_index: 0 }],
            reason: "reroll",
          },
        },
      ]),
      assistant([upsertCall("c3", "Redone memory.")]),
      assistant([finalizeCall("c4")]),
    ]);
    const result = await processLiveQueue({
      ...baseOptions(harness, redoStream),
      explicitBlockId: blockId,
    });

    expect(result.processed).toBe(1);
    expect(readLiveSnapshot(harness.sessionId)?.memories.map((m) => m.what)).toEqual([
      "Redone memory.",
    ]);

    const block = loadLiveQueue(harness.sessionId).blocks.find((c) => c.block_id === blockId);
    expect(block?.status).toBe("complete");
    expect(block?.attempt).toBe(2);
    const attempts = listLiveAttempts(harness.sessionId, blockId);
    expect(attempts.map((pointer) => pointer.attempt)).toEqual([1, 2]);
    expect(attempts[0]?.superseded).toBe(true);
    expect(attempts[1]?.superseded).toBeUndefined();
    // The superseded attempt is never deleted; it stays in the artifacts.
    const oldAttempt = loadLiveAttemptData(harness.sessionId, blockId, 1);
    expect(oldAttempt.result.memories.map((m) => m.what)).toEqual(["First memory."]);
  });

  it("keeps the extraction model's thinking in output.json and writes attempt.md", async () => {
    const harness = makeHarness();
    const { blockId } = enqueueRange(harness, messageEntryIds(harness));
    await processLiveQueue({
      ...baseOptions(
        harness,
        scriptedStream([
          assistant([
            { type: "thinking", thinking: "The user prefers lightweight models." },
            upsertCall("c1", "First memory."),
          ]),
          assistant([finalizeCall("c2")]),
        ])
      ),
    });

    const attempt = loadLiveAttemptData(harness.sessionId, blockId, 1);
    expect(JSON.stringify(attempt.output)).toContain("The user prefers lightweight models.");

    const runPath = getLiveAttemptReportPath(harness.sessionId, blockId, 1);
    // The task is the block's artifact; the transcript lives with its attempt.
    expect(
      existsSync(join(getLiveBlockDir(harness.sessionId, blockId), "extraction-task.json"))
    ).toBe(true);
    const report = readFileSync(runPath, "utf8");
    expect(report).toContain("The user prefers lightweight models.");
    expect(report).toContain("hindsight_upsert_memories");
    expect(report).toContain("First memory.");
    expect(report).toContain("## Created records");
    // The UI's stats lines live here too: request/tool activity and the
    // token/context/cost accounting for the attempt.
    expect(report).toContain("## Stats");
    expect(report).toContain("2 requests · 2 memory ops");
    // The per-request in-progress rewrites are replaced by the final outcome.
    expect(report).toContain("- Attempt: 1 · complete");
    expect(report).not.toContain("in progress");
  });

  it("keeps a mid-attempt transcript and replaces it at failure", async () => {
    const harness = makeHarness();
    const { blockId } = enqueueRange(harness, messageEntryIds(harness));
    const reportPath = getLiveAttemptReportPath(harness.sessionId, blockId, 1);
    // The display update follows the transcript write, so its snapshots show
    // exactly what a crash would have left on disk.
    const snapshots: string[] = [];
    await processLiveQueue({
      ...baseOptions(
        harness,
        // The second request fails: the stream has no further responses.
        scriptedStream([
          assistant([
            { type: "thinking", thinking: "Partial thinking before the failure." },
            upsertCall("c1", "Partial memory."),
          ]),
        ])
      ),
      onUpdate: () => {
        if (existsSync(reportPath)) snapshots.push(readFileSync(reportPath, "utf8"));
      },
    });

    const partial = snapshots.find((report) => report.includes("· in progress"));
    expect(partial).toBeDefined();
    // The thinking and tool call up to the last completed request survive.
    expect(partial).toContain("Partial thinking before the failure.");
    expect(partial).toContain("hindsight_upsert_memories");
    expect(partial).not.toContain("## Created records");

    const final = readFileSync(reportPath, "utf8");
    expect(final).toContain("- Attempt: 1 · failed");
    expect(final).not.toContain("in progress");
    expect(final).toContain("Partial thinking before the failure.");
  });

  it("a reroll replaces its block's invalidation mark with the fresh result", async () => {
    const harness = makeHarness();
    const { blockId } = enqueueRange(harness, messageEntryIds(harness));
    const firstStream = scriptedStream([
      assistant([upsertCall("c1", "First memory.")]),
      assistant([finalizeCall("c2")]),
    ]);
    await processLiveQueue({ ...baseOptions(harness, firstStream) });
    invalidateLiveBlocks(harness.sessionId, [blockId], { reason: "regression" });
    expect(liveInvalidatedBlockIds(harness.sessionId)).toContain(blockId);

    const redoStream = scriptedStream([
      assistant([upsertCall("c3", "Redone memory.")]),
      assistant([finalizeCall("c4")]),
    ]);
    const updates: Array<{ status: string; invalidated?: boolean }> = [];
    await processLiveQueue({
      ...baseOptions(harness, redoStream),
      explicitBlockId: blockId,
      onUpdate: (record) => updates.push(record),
    });

    expect(updates.length).toBeGreaterThan(0);
    expect(updates.some((record) => record.invalidated === true)).toBe(false);
    expect(updates.some((record) => record.status === "complete")).toBe(true);
    // The fresh extraction is active again.
    expect(liveInvalidatedBlockIds(harness.sessionId)).not.toContain(blockId);
    expect(readLiveSnapshot(harness.sessionId)?.memories.map((m) => m.what)).toEqual([
      "Redone memory.",
    ]);
  });

  it("re-drives a reroll that failed earlier when extract-redo names it again", async () => {
    const harness = makeHarness();
    const { blockId } = enqueueRange(harness, messageEntryIds(harness));
    await processLiveQueue({
      ...baseOptions(
        harness,
        scriptedStream([
          assistant([upsertCall("c1", "First memory.")]),
          assistant([finalizeCall("c2")]),
        ])
      ),
    });

    // The reroll fails (e.g. a spending limit), leaving redo intent on the block.
    await processLiveQueue({
      ...baseOptions(harness, scriptedStream([])),
      explicitBlockId: blockId,
    });
    const failed = loadLiveQueue(harness.sessionId).blocks.find(
      (candidate) => candidate.block_id === blockId
    );
    expect(failed?.status).toBe("failed");
    // A failed attempt's transcript is written too.
    const failedReport = readFileSync(
      getLiveAttemptReportPath(harness.sessionId, blockId, 2),
      "utf8"
    );
    expect(failedReport).toContain("Failure:");

    // Naming the same block again re-drives the reroll instead of doing nothing.
    const result = await processLiveQueue({
      ...baseOptions(
        harness,
        scriptedStream([
          assistant([upsertCall("c3", "Redone memory.")]),
          assistant([finalizeCall("c4")]),
        ])
      ),
      explicitBlockId: blockId,
    });
    expect(result.processed).toBe(1);
    expect(loadLiveQueue(harness.sessionId).blocks[0]?.status).toBe("complete");
    expect(readLiveSnapshot(harness.sessionId)?.memories.map((m) => m.what)).toEqual([
      "Redone memory.",
    ]);
  });

  it("redoes one named block at a time and leaves the others alone", async () => {
    const harness = makeHarness();
    // Two settled turns on top of the harness's seed message: one block each.
    for (const [id, text] of [
      ["u1", "First turn"],
      ["u2", "Second turn"],
    ]) {
      appendFileSync(
        harness.sessionPath,
        `${JSON.stringify({
          type: "message",
          id,
          parentId: null,
          timestamp: new Date().toISOString(),
          message: { role: "user", content: [{ type: "text", text }], timestamp: 0 },
        })}\n`
      );
    }
    const first = enqueueRange(harness, ["u1"]);
    enqueueRange(harness, ["u2"]);
    await processLiveQueue({
      ...baseOptions(
        harness,
        scriptedStream([
          assistant([upsertCall("c1", "First memory.")]),
          assistant([finalizeCall("c2")]),
          assistant([upsertCall("c3", "Second memory.")]),
          assistant([finalizeCall("c4")]),
        ])
      ),
    });
    expect(
      readLiveSnapshot(harness.sessionId)
        ?.memories.map((memory) => memory.what)
        .sort()
    ).toEqual(["First memory.", "Second memory."]);

    // Only the named block rerolls; the later block keeps its records.
    await processLiveQueue({
      ...baseOptions(
        harness,
        scriptedStream([
          assistant([upsertCall("c5", "Redone first.")]),
          assistant([finalizeCall("c6")]),
        ])
      ),
      explicitBlockId: first.blockId,
    });
    expect(
      readLiveSnapshot(harness.sessionId)
        ?.memories.map((memory) => memory.what)
        .sort()
    ).toEqual(["Redone first.", "Second memory."]);

    // The reroll transcript exists at the linked path, beside the artifacts.
    const runPath = getLiveAttemptReportPath(harness.sessionId, first.blockId, 2);
    const report = readFileSync(runPath, "utf8");
    expect(report).toContain("Redone first.");
    const task = JSON.parse(
      readFileSync(
        join(getLiveBlockDir(harness.sessionId, first.blockId), "extraction-task.json"),
        "utf8"
      )
    ) as { prompt?: Record<string, string>; instructions?: Record<string, string> };
    // The reroll sees its own block's source map, not the session tail.
    expect(task.prompt?.SOURCE_MAPPING).toContain("First turn");
    expect(task.prompt?.SOURCE_MAPPING).not.toContain("Second turn");
    // Clean slate: the standard prompt, and the replaced attempt's records are
    // invisible — the model sees this as a first extraction of these turns.
    expect(task.instructions?.main).not.toContain("reroll");
    expect(JSON.stringify(task)).not.toContain("First memory.");
  });

  it("extracts exactly one queued run while extraction is paused", async () => {
    const harness = makeHarness();
    // Two settled turns on top of the harness's seed message: one block each.
    for (const [id, text] of [
      ["u1", "First turn"],
      ["u2", "Second turn"],
    ]) {
      appendFileSync(
        harness.sessionPath,
        `${JSON.stringify({
          type: "message",
          id,
          parentId: null,
          timestamp: new Date().toISOString(),
          message: { role: "user", content: [{ type: "text", text }], timestamp: 0 },
        })}\n`
      );
    }
    const first = enqueueRange(harness, ["u1"]);
    enqueueRange(harness, ["u2"]);
    const config = { ...harness.config, extractionPause: true };

    const result = await processLiveQueue({
      ...baseOptions(
        harness,
        scriptedStream([
          assistant([upsertCall("c1", "First memory.")]),
          assistant([finalizeCall("c2")]),
        ])
      ),
      config,
      explicitBlockId: first.blockId,
    });

    // One block extracted; the queued run behind it waits for the resume.
    expect(result).toEqual({ processed: 1, failed: 0, paused: false });
    expect(loadLiveQueue(harness.sessionId).blocks.map((block) => block.status)).toEqual([
      "complete",
      "reserved",
    ]);
    expect(readLiveSnapshot(harness.sessionId)?.memories.map((memory) => memory.what)).toEqual([
      "First memory.",
    ]);
  });

  it("refuses a run while earlier runs are still unextracted", async () => {
    const harness = makeHarness();
    for (const [id, text] of [
      ["u1", "First turn"],
      ["u2", "Second turn"],
    ]) {
      appendFileSync(
        harness.sessionPath,
        `${JSON.stringify({
          type: "message",
          id,
          parentId: null,
          timestamp: new Date().toISOString(),
          message: { role: "user", content: [{ type: "text", text }], timestamp: 0 },
        })}\n`
      );
    }
    enqueueRange(harness, ["u1"]);
    const second = enqueueRange(harness, ["u2"]);

    const result = await processLiveQueue({
      ...baseOptions(harness, scriptedStream([])),
      explicitBlockId: second.blockId,
    });

    expect(result.processed).toBe(0);
    expect(result.lastError).toContain("earlier run(s) are still unextracted");
    expect(loadLiveQueue(harness.sessionId).blocks.map((block) => block.status)).toEqual([
      "reserved",
      "reserved",
    ]);
  });

  it("an invalidated earlier block does not block a later run", async () => {
    const harness = makeHarness();
    for (const [id, text] of [
      ["u1", "First turn"],
      ["u2", "Second turn"],
    ]) {
      appendFileSync(
        harness.sessionPath,
        `${JSON.stringify({
          type: "message",
          id,
          parentId: null,
          timestamp: new Date().toISOString(),
          message: { role: "user", content: [{ type: "text", text }], timestamp: 0 },
        })}\n`
      );
    }
    const first = enqueueRange(harness, ["u1"]);
    const second = enqueueRange(harness, ["u2"]);
    const committed = await processLiveQueue({
      ...baseOptions(
        harness,
        scriptedStream([
          assistant([upsertCall("c1", "Superseded memory.")]),
          assistant([finalizeCall("c2")]),
        ])
      ),
      explicitBlockId: first.blockId,
    });
    expect(committed.processed).toBe(1);
    invalidateLiveBlocks(harness.sessionId, [first.blockId], { reason: "invalidate-after" });

    // Invalidation is bookkeeping on the accepted result: the block keeps its
    // `complete` status, so the later run extracts instead of waiting behind it.
    const result = await processLiveQueue({
      ...baseOptions(
        harness,
        scriptedStream([
          assistant([upsertCall("c3", "Fresh memory.")]),
          assistant([finalizeCall("c4")]),
        ])
      ),
      explicitBlockId: second.blockId,
    });

    expect(result).toEqual({ processed: 1, failed: 0, paused: false });
    expect(loadLiveQueue(harness.sessionId).blocks.map((block) => block.status)).toEqual([
      "complete",
      "complete",
    ]);
  });

  it("refuses a run whose confirmed state changed before processing", async () => {
    const harness = makeHarness();
    const { blockId } = enqueueRange(harness, messageEntryIds(harness));
    await processLiveQueue({
      ...baseOptions(
        harness,
        scriptedStream([
          assistant([upsertCall("c1", "Committed memory.")]),
          assistant([finalizeCall("c2")]),
        ])
      ),
    });
    // A reroll commits after the command's re-read but before processing.
    await processLiveQueue({
      ...baseOptions(
        harness,
        scriptedStream([
          assistant([upsertCall("c3", "Redone memory.")]),
          assistant([finalizeCall("c4")]),
        ])
      ),
      explicitBlockId: blockId,
    });
    const settled = readLiveSnapshot(harness.sessionId);
    expect(loadLiveQueue(harness.sessionId).blocks[0]?.attempt).toBe(2);

    // A step confirmed while the block was unextracted must not become a
    // replacement reroll just because a background attempt completed.
    const classChanged = await processLiveQueue({
      ...baseOptions(harness, scriptedStream([])),
      explicitBlockId: blockId,
      expectedExplicitBlock: { mode: "extract", attempt: 0 },
    });
    expect(classChanged.processed).toBe(0);
    expect(classChanged.paused).toBe(true);
    expect(classChanged.lastError).toContain("changed while you were confirming");
    expect(classChanged.lastError).toContain("nothing was replaced");

    // The same class on a newer attempt is still a different result than the
    // one the user confirmed; refuse instead of replacing it silently.
    const attemptChanged = await processLiveQueue({
      ...baseOptions(harness, scriptedStream([])),
      explicitBlockId: blockId,
      expectedExplicitBlock: { mode: "reroll", attempt: 1 },
    });
    expect(attemptChanged.processed).toBe(0);
    expect(attemptChanged.lastError).toContain("changed while you were confirming");

    expect(readLiveSnapshot(harness.sessionId)).toEqual(settled);
    const block = loadLiveQueue(harness.sessionId).blocks[0];
    expect(block?.status).toBe("complete");
    expect(block?.attempt).toBe(2);
  });
});

/** Poll (bounded) for background runtime work to reach a condition. */
async function waitUntil(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timed out waiting for runtime work");
}

describe("manual requests while a reroll is in flight", () => {
  it("refuses a second manual request instead of dropping the pending one", async () => {
    const harness = makeHarness();
    for (const [id, text] of [
      ["u1", "First turn"],
      ["u2", "Second turn"],
    ]) {
      appendFileSync(
        harness.sessionPath,
        `${JSON.stringify({
          type: "message",
          id,
          parentId: null,
          timestamp: new Date().toISOString(),
          message: { role: "user", content: [{ type: "text", text }], timestamp: 0 },
        })}\n`
      );
    }
    const first = enqueueRange(harness, ["u1"]);
    const second = enqueueRange(harness, ["u2"]);
    await processLiveQueue({
      ...baseOptions(
        harness,
        scriptedStream([
          assistant([upsertCall("c1", "First memory.")]),
          assistant([finalizeCall("c2")]),
        ])
      ),
      explicitBlockId: first.blockId,
    });
    await processLiveQueue({
      ...baseOptions(
        harness,
        scriptedStream([
          assistant([upsertCall("c3", "Second memory.")]),
          assistant([finalizeCall("c4")]),
        ])
      ),
      explicitBlockId: second.blockId,
    });

    // The first manual reroll is held at the provider.
    let releaseHeld!: () => void;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => (markStarted = resolve));
    const held = new Promise<AssistantMessage>((resolve) => {
      releaseHeld = () => resolve(assistant([finalizeCall("held")]));
    });
    let calls = 0;
    const stream = {
      streamSimple: () => {
        calls += 1;
        const call = calls;
        if (call === 1) {
          return {
            result: () => {
              markStarted();
              return held;
            },
          };
        }
        return { result: async () => assistant([finalizeCall(`f${call}`)]) };
      },
    };
    const ctx = {
      ...(harness.ctx as unknown as Record<string, unknown>),
      model: model(),
      thinkingLevel: "off",
      modelRegistry: { find: () => model(), streamSimple: stream.streamSimple },
    } as unknown as ExtensionContext;
    const runtime = registerLiveExtraction({
      pi: createMockPi(),
      config: harness.config,
      client: fakeClient(),
      isReady: () => true,
    });
    const notify = ctx.ui.notify as unknown as { mock: { calls: unknown[][] } };
    try {
      runtime.requestExtractOne(harness.sessionId, ctx, second.blockId);
      await started;
      notify.mock.calls.length = 0;

      // Two confirmed requests arrive before the in-flight reroll finishes.
      runtime.requestExtractOne(harness.sessionId, ctx, first.blockId);
      runtime.requestExtractOne(harness.sessionId, ctx, second.blockId);
      const notices = notify.mock.calls.map((call) => String(call[0]));
      expect(notices.some((notice) => /already pending/.test(notice))).toBe(true);

      releaseHeld();
      await waitUntil(() => {
        const blocks = loadLiveQueue(harness.sessionId).blocks;
        return blocks.every((block) => block.status === "complete" && block.attempt === 2);
      });
      // Both the held reroll and the pending request finished: the request that
      // arrived first was not lost to the refused one.
      const attempts = Object.fromEntries(
        loadLiveQueue(harness.sessionId).blocks.map((block) => [block.block_id, block.attempt])
      );
      expect(attempts).toEqual({ [first.blockId]: 2, [second.blockId]: 2 });
    } finally {
      releaseHeld();
      runtime.dispose();
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  });
});

describe("local display history", () => {
  it("discloses an unreadable display source instead of reading it as empty", () => {
    const harness = makeHarness();
    const displayDir = join(getSessionExtractionDir(harness.sessionId), "display-records");
    mkdirSync(dirname(displayDir), { recursive: true });
    writeFileSync(displayDir, "not a directory");

    const loaded = readLiveDisplayRecords(harness.sessionId);
    expect(loaded.records).toEqual([]);
    expect(loaded.problem).toContain("ENOTDIR");
    // The diagnostic lands in the session log for renderer hydration.
    expect(readFileSync(getLiveLogPath(harness.sessionId), "utf8")).toContain(
      "Display records unreadable"
    );
    // Hydration keeps native-session records instead of failing.
    expect(liveDisplayRecordsLoader(harness.ctx)).toEqual([]);
  });
});

type RawEntry = Record<string, unknown>;

interface EventHarness {
  sessionId: string;
  sessionPath: string;
  ctx: ExtensionContext;
  append(entry: RawEntry): void;
  /** Override the active branch (null restores the full entry list). */
  setBranch(ids: string[] | null): void;
}

/** Temp dirs created by the harness factories below, removed when the file finishes. */
const tempDirs = new Set<string>();

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.add(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  tempDirs.clear();
});

/** A session file plus mock context through which real handlers can be driven. */
function makeEventHarness(
  options: {
    headerTimestamp?: string;
    parentSession?: string;
    /** Recorded extraction method; `null` leaves the session unrecorded. */
    recordedMethod?: ExtractionMethod | null;
  } = {}
): EventHarness {
  sequence += 1;
  const sessionId = `live-runtime-events-${sequence}`;
  const dir = makeTempDir("live-runtime-events-");
  const sessionPath = join(dir, `${sessionId}.jsonl`);
  const header = {
    type: "session",
    id: sessionId,
    timestamp: options.headerTimestamp ?? new Date().toISOString(),
    cwd: "/test",
    ...(options.parentSession ? { parentSession: options.parentSession } : {}),
  };
  const recordedMethod =
    options.recordedMethod === undefined ? LIVE_EXTRACTION_METHOD : options.recordedMethod;
  const entries: RawEntry[] = [
    {
      type: "custom",
      id: `${sessionId}-meta`,
      parentId: null,
      timestamp: new Date().toISOString(),
      customType: "hindsight-meta",
      data: {
        retained: true,
        ...(recordedMethod === null ? {} : { extractionMethod: recordedMethod }),
      },
    },
  ];
  const flush = (): void => {
    writeFileSync(
      sessionPath,
      `${[header, ...entries].map((entry) => JSON.stringify(entry)).join("\n")}\n`,
      "utf8"
    );
  };
  flush();
  const ctx = createMockContext({ _sessionId: sessionId });
  const manager = ctx.sessionManager as unknown as Record<string, unknown>;
  let branch: RawEntry[] | null = null;
  manager.getSessionFile = () => sessionPath;
  manager.getEntries = () => entries;
  manager.getHeader = () => header;
  manager.getBranch = () => branch ?? entries;
  (ctx as unknown as Record<string, unknown>).model = model();
  (ctx as unknown as Record<string, unknown>).thinkingLevel = "off";
  return {
    sessionId,
    sessionPath,
    ctx,
    append(entry) {
      entries.push(entry);
      flush();
    },
    setBranch(ids) {
      branch =
        ids === null ? null : ids.map((id) => entries.find((entry) => entry.id === id) as RawEntry);
    },
  };
}

function turnEntry(
  role: "user" | "assistant",
  id: string,
  text: string,
  timestamp?: string
): RawEntry {
  return {
    type: "message",
    id,
    parentId: null,
    timestamp: timestamp ?? new Date().toISOString(),
    message:
      role === "user"
        ? { role, content: [{ type: "text", text }], timestamp: 0 }
        : { role, content: [{ type: "text", text }], stopReason: "stop", timestamp: 0 },
  };
}

const START_EVENT = {
  type: "before_agent_start",
  prompt: "x",
  systemPrompt: "system",
  systemPromptOptions: { hiddenTools: [], forceSystemPrompt: undefined },
};

async function invokeHandler(
  pi: ExtensionAPI,
  event: string,
  payload: unknown,
  ctx: ExtensionContext
): Promise<void> {
  const handler = (
    pi as unknown as { handlers: Map<string, (...args: unknown[]) => unknown> }
  ).handlers.get(event);
  if (!handler) throw new Error(`no handler for ${event}`);
  await handler(payload, ctx);
}

/** Drive one logical turn: baseline, observed prompt, persisted entries, settle. */
async function settleTurn(
  pi: ExtensionAPI,
  harness: EventHarness,
  text: string,
  ids: readonly [string, string]
): Promise<void> {
  await invokeHandler(pi, "before_agent_start", START_EVENT, harness.ctx);
  await invokeHandler(
    pi,
    "context_with_system",
    {
      type: "context_with_system",
      messages: [{ role: "user", content: [{ type: "text", text }], timestamp: 0 }],
    },
    harness.ctx
  );
  harness.append(turnEntry("user", ids[0], text));
  harness.append(turnEntry("assistant", ids[1], `reply to ${text}`));
  await invokeHandler(pi, "agent_settled", { type: "agent_settled" }, harness.ctx);
}

function blockRanges(sessionId: string): string[][] {
  return loadLiveQueue(sessionId).blocks.map(
    (block) => readLiveDescriptor(sessionId, block.block_id).native_entry_ids
  );
}

describe("pending backfill intent at settlement", () => {
  it("consumes the intent when the settled run already starts at the first uncovered entry", async () => {
    const harness = makeEventHarness();
    const pi = createMockPi();
    registerLiveExtraction({
      pi,
      config: liveConfig(),
      client: fakeClient(),
      isReady: () => false,
    });
    const notify = harness.ctx.ui.notify as unknown as { mock: { calls: unknown[][] } };
    try {
      // History exists from birth but is not covered yet.
      await invokeHandler(pi, "before_agent_start", START_EVENT, harness.ctx);
      await invokeHandler(
        pi,
        "context_with_system",
        {
          type: "context_with_system",
          messages: [{ role: "user", content: [{ type: "text", text: "hello" }], timestamp: 0 }],
        },
        harness.ctx
      );
      harness.append(turnEntry("user", "u1", "hello"));
      harness.append(turnEntry("assistant", "a1", "world"));
      getActiveLiveRuntime()?.requestBackfill(harness.sessionId, harness.ctx);
      expect(readLiveStateFile(harness.sessionId).backfill_pending).toBe(true);
      expect(blockRanges(harness.sessionId)).toEqual([]);

      // The first run starts exactly at the first uncovered entry, so the
      // pending range is satisfied by that block.
      await invokeHandler(pi, "agent_settled", { type: "agent_settled" }, harness.ctx);
      expect(blockRanges(harness.sessionId)).toEqual([["u1", "a1"]]);
      expect(readLiveStateFile(harness.sessionId).backfill_pending).toBeUndefined();

      // A plain later settle is not turned into an unsolicited from-source
      // backfill of the current turn.
      await settleTurn(pi, harness, "more", ["u2", "a2"]);
      expect(blockRanges(harness.sessionId)).toEqual([
        ["u1", "a1"],
        ["u2", "a2"],
      ]);
      expect(readLiveStateFile(harness.sessionId).backfill_pending).toBeUndefined();
      const queuedNotices = notify.mock.calls
        .map((call) => String(call[0]))
        .filter((message) => message.startsWith("Backfill queued:"));
      expect(queuedNotices).toEqual([
        "Backfill queued: the next settled run will cover these 2 earlier entries in its own block.",
      ]);
      expect(
        queuedNotices.filter((message) => message.includes("will be extracted as one block"))
      ).toEqual([]);
    } finally {
      getActiveLiveRuntime()?.dispose();
    }
  });

  it("keeps the intent on a preserved settled run and consumes it under ownership", async () => {
    const harness = makeEventHarness();
    const pi = createMockPi();
    registerLiveExtraction({
      pi,
      config: liveConfig(),
      client: fakeClient(),
      isReady: () => false,
    });
    try {
      harness.append(turnEntry("user", "u0", "old one"));
      harness.append(turnEntry("assistant", "a0", "old reply"));

      // Seed the pending intent under an owned claim, as requestBackfill does.
      const seed = acquireClaim(harness.sessionId, createExtractionId(new Date()));
      if (seed.status !== "acquired") throw new Error(`expected claim, got ${seed.status}`);
      try {
        ensureLiveRun(harness.sessionId, { claim: seed.claim });
        setLiveBackfillPending(harness.sessionId, true, { claim: seed.claim });
      } finally {
        releaseClaim(harness.sessionId, seed.claim);
      }

      // Another owner holds the claim while this turn settles.
      const foreign = acquireClaim(harness.sessionId, createExtractionId(new Date()));
      if (foreign.status !== "acquired") throw new Error(`expected claim, got ${foreign.status}`);
      try {
        await invokeHandler(pi, "before_agent_start", START_EVENT, harness.ctx);
        await invokeHandler(
          pi,
          "context_with_system",
          {
            type: "context_with_system",
            messages: [
              { role: "user", content: [{ type: "text", text: "new turn" }], timestamp: 0 },
            ],
          },
          harness.ctx
        );
        harness.append(turnEntry("user", "u1", "new turn"));
        harness.append(turnEntry("assistant", "a1", "new reply"));
        await invokeHandler(pi, "agent_settled", { type: "agent_settled" }, harness.ctx);

        // The settled run is preserved with the absorbed backfill intent, and
        // the claim-owned flag is left for the owner to clear.
        expect(blockRanges(harness.sessionId)).toEqual([]);
        const preserved = readLivePendingBlocks(harness.sessionId).blocks;
        expect(preserved).toHaveLength(1);
        expect(preserved[0]?.backfill).toBe(true);
        expect(preserved[0]?.descriptor.native_entry_ids).toEqual(["u0", "a0", "u1", "a1"]);
        expect(readLiveStateFile(harness.sessionId).backfill_pending).toBe(true);
      } finally {
        releaseClaim(harness.sessionId, foreign.claim);
      }

      // The next settle drains the preserved run first, then queues its own,
      // and only then clears the consumed intent.
      await settleTurn(pi, harness, "more", ["u2", "a2"]);
      expect(readLivePendingBlocks(harness.sessionId).blocks).toEqual([]);
      expect(blockRanges(harness.sessionId)).toEqual([
        ["u0", "a0", "u1", "a1"],
        ["u2", "a2"],
      ]);
      expect(readLiveStateFile(harness.sessionId).backfill_pending).toBeUndefined();
    } finally {
      getActiveLiveRuntime()?.dispose();
    }
  });
});

describe("fork copy boundary", () => {
  function noticed(ctx: ExtensionContext): string[] {
    return (ctx.ui.notify as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((call) =>
      String(call[0])
    );
  }

  function register(pi: ExtensionAPI): void {
    registerLiveExtraction({
      pi,
      config: liveConfig(),
      client: fakeClient(),
      isReady: () => false,
    });
  }

  it("survives an extension reload so copied history stays out of the source", async () => {
    const harness = makeEventHarness();
    let pi = createMockPi();
    register(pi);
    try {
      harness.append(turnEntry("user", "u0", "copied user"));
      harness.append(turnEntry("assistant", "a0", "copied reply"));
      await invokeHandler(
        pi,
        "session_start",
        { type: "session_start", reason: "fork" },
        harness.ctx
      );
      getActiveLiveRuntime()?.requestBackfill(harness.sessionId, harness.ctx);
      expect(noticed(harness.ctx)).toContain("No uncovered history to backfill");
      expect(readLiveForkBaseline(harness.sessionId)?.baseline_entry_id).toBe("a0");

      // A reload loses every in-RAM map; the durable boundary must restore.
      getActiveLiveRuntime()?.dispose();
      pi = createMockPi();
      register(pi);
      await invokeHandler(
        pi,
        "session_start",
        { type: "session_start", reason: "reload" },
        harness.ctx
      );
      expect(readLiveForkBaseline(harness.sessionId)?.baseline_entry_id).toBe("a0");
      getActiveLiveRuntime()?.requestBackfill(harness.sessionId, harness.ctx);
      expect(noticed(harness.ctx)).toContain("No uncovered history to backfill");
      expect(noticed(harness.ctx).some((message) => message.startsWith("Backfill queued"))).toBe(
        false
      );

      await settleTurn(pi, harness, "owned turn", ["u1", "a1"]);
      expect(blockRanges(harness.sessionId)).toEqual([["u1", "a1"]]);
    } finally {
      getActiveLiveRuntime()?.dispose();
    }
  });

  it("keeps the boundary when navigation moves to another branch", async () => {
    const createdAt = "2026-06-01T00:00:00.000Z";
    // Copied source clocks are ahead of the fork's header (imported history or
    // clock skew): only the physical copy point may decide ownership.
    const copiedAt = "2099-01-01T00:00:00.000Z";
    const harness = makeEventHarness({ headerTimestamp: createdAt });
    let pi = createMockPi();
    register(pi);
    try {
      harness.append(turnEntry("user", "u0", "copied user", copiedAt));
      harness.append(turnEntry("assistant", "a0", "copied reply", copiedAt));
      await invokeHandler(
        pi,
        "session_start",
        { type: "session_start", reason: "fork" },
        harness.ctx
      );
      harness.append(turnEntry("user", "u1", "owned user", "2026-06-01T00:10:00.000Z"));
      harness.append(turnEntry("assistant", "a1", "owned reply", "2026-06-01T00:11:00.000Z"));

      // Navigation changes the active branch; the boundary is the copied entry
      // identity, so retiring the current pointer must not move it.
      harness.setBranch(["u0", "a0", "u1", "a1"]);
      await invokeHandler(pi, "session_tree", { type: "session_tree" }, harness.ctx);
      harness.setBranch(["u0"]);
      await invokeHandler(pi, "session_tree", { type: "session_tree" }, harness.ctx);

      getActiveLiveRuntime()?.dispose();
      pi = createMockPi();
      register(pi);
      await invokeHandler(
        pi,
        "session_start",
        { type: "session_start", reason: "reload" },
        harness.ctx
      );
      expect(readLiveForkBaseline(harness.sessionId)?.baseline_entry_id).toBe("a0");

      // The stored copy point is off this branch but still in the physical
      // file; u0 sits before it there, so it remains copied history.
      getActiveLiveRuntime()?.requestBackfill(harness.sessionId, harness.ctx);
      expect(noticed(harness.ctx)).toContain("No uncovered history to backfill");
      expect(noticed(harness.ctx).some((message) => message.startsWith("Backfill queued"))).toBe(
        false
      );

      // Back on the full branch, a new owned turn still extracts normally.
      harness.setBranch(null);
      await settleTurn(pi, harness, "owned turn", ["u2", "a2"]);
      expect(blockRanges(harness.sessionId)).toEqual([["u2", "a2"]]);
    } finally {
      getActiveLiveRuntime()?.dispose();
    }
  });

  it("fails closed when a recorded boundary becomes unreadable", async () => {
    const createdAt = "2026-06-01T00:00:00.000Z";
    // Copied clocks are ahead of the fork header, so only the physical copy
    // point may decide ownership: an inferred boundary would claim both turns.
    const copiedAt = "2099-01-01T00:00:00.000Z";
    const harness = makeEventHarness({ headerTimestamp: createdAt, parentSession: "parent-1" });
    let pi = createMockPi();
    register(pi);
    const realReadFileSync = nodeFs.readFileSync;
    let unreadable: ReturnType<typeof spyOn> | undefined;
    try {
      harness.append(turnEntry("user", "u0", "copied user", copiedAt));
      harness.append(turnEntry("assistant", "a0", "copied reply", copiedAt));
      await invokeHandler(
        pi,
        "session_start",
        { type: "session_start", reason: "fork" },
        harness.ctx
      );
      const boundaryPath = getLiveForkBaselinePath(harness.sessionId);
      const before = realReadFileSync(boundaryPath, "utf8");

      // A new process reloads the session, and the recorded boundary cannot be
      // read. Absence is the only state that may fall back to inference.
      getActiveLiveRuntime()?.dispose();
      pi = createMockPi();
      register(pi);
      unreadable = spyOn(nodeFs, "readFileSync").mockImplementation(((
        file: Parameters<typeof realReadFileSync>[0],
        ...args: unknown[]
      ) => {
        if (file === boundaryPath) {
          throw Object.assign(new Error("permission denied"), { code: "EACCES" });
        }
        return (realReadFileSync as (...rest: unknown[]) => unknown)(file, ...args);
      }) as typeof nodeFs.readFileSync);
      await invokeHandler(
        pi,
        "session_start",
        { type: "session_start", reason: "reload" },
        harness.ctx
      );

      // The backfill refuses instead of inferring ownership from the header.
      getActiveLiveRuntime()?.requestBackfill(harness.sessionId, harness.ctx);
      expect(
        noticed(harness.ctx).some((message) =>
          message.startsWith("Live extraction cannot use the fork copy boundary")
        )
      ).toBe(true);
      expect(noticed(harness.ctx).some((message) => message.startsWith("Backfill queued"))).toBe(
        false
      );

      // Settlement is blocked too: no block may claim copied history.
      await settleTurn(pi, harness, "owned turn", ["u1", "a1"]);
      expect(blockRanges(harness.sessionId)).toEqual([]);
      expect(realReadFileSync(boundaryPath, "utf8")).toBe(before);
      expect(readFileSync(getLiveLogPath(harness.sessionId), "utf8")).toContain(
        "Fork copy boundary is unusable; extraction blocked"
      );
    } finally {
      unreadable?.mockRestore();
      getActiveLiveRuntime()?.dispose();
    }
  });

  it("fails closed when a recorded boundary is corrupt", async () => {
    const createdAt = "2026-06-01T00:00:00.000Z";
    const copiedAt = "2099-01-01T00:00:00.000Z";
    const harness = makeEventHarness({ headerTimestamp: createdAt, parentSession: "parent-1" });
    let pi = createMockPi();
    register(pi);
    try {
      harness.append(turnEntry("user", "u0", "copied user", copiedAt));
      harness.append(turnEntry("assistant", "a0", "copied reply", copiedAt));
      await invokeHandler(
        pi,
        "session_start",
        { type: "session_start", reason: "fork" },
        harness.ctx
      );
      const boundaryPath = getLiveForkBaselinePath(harness.sessionId);

      getActiveLiveRuntime()?.dispose();
      writeFileSync(boundaryPath, "{not json");
      pi = createMockPi();
      register(pi);
      await invokeHandler(
        pi,
        "session_start",
        { type: "session_start", reason: "reload" },
        harness.ctx
      );

      getActiveLiveRuntime()?.requestBackfill(harness.sessionId, harness.ctx);
      expect(
        noticed(harness.ctx).some((message) =>
          message.startsWith("Live extraction cannot use the fork copy boundary")
        )
      ).toBe(true);
      expect(noticed(harness.ctx).some((message) => message.startsWith("Backfill queued"))).toBe(
        false
      );

      await settleTurn(pi, harness, "owned turn", ["u1", "a1"]);
      expect(blockRanges(harness.sessionId)).toEqual([]);
      // The unreadable evidence is preserved, not replaced.
      expect(readFileSync(boundaryPath, "utf8")).toBe("{not json");
    } finally {
      getActiveLiveRuntime()?.dispose();
    }
  });

  it("fails closed for a fork with no recorded copy point", async () => {
    const createdAt = "2026-06-01T00:00:00.000Z";
    const copiedAt = "2026-05-31T00:00:00.000Z";
    const harness = makeEventHarness({ headerTimestamp: createdAt, parentSession: "parent-1" });
    const pi = createMockPi();
    register(pi);
    try {
      harness.append(turnEntry("user", "u0", "copied user", copiedAt));
      harness.append(turnEntry("assistant", "a0", "copied reply", copiedAt));
      harness.append(turnEntry("user", "u1", "owned user", "2026-06-01T00:10:00.000Z"));
      harness.append(turnEntry("assistant", "a1", "owned reply", "2026-06-01T00:11:00.000Z"));
      expect(readLiveForkBaseline(harness.sessionId)).toBeNull();

      await invokeHandler(
        pi,
        "session_start",
        { type: "session_start", reason: "reload" },
        harness.ctx
      );
      // Nothing is inferred from the header's timestamps: a fork without a
      // stored copy point owns no history and blocks instead.
      getActiveLiveRuntime()?.requestBackfill(harness.sessionId, harness.ctx);
      expect(
        noticed(harness.ctx).some((message) =>
          message.startsWith("Live extraction cannot use the fork copy boundary")
        )
      ).toBe(true);
      expect(noticed(harness.ctx).some((message) => message.startsWith("Backfill queued"))).toBe(
        false
      );

      await settleTurn(pi, harness, "owned turn", ["u2", "a2"]);
      expect(blockRanges(harness.sessionId)).toEqual([]);
      expect(readFileSync(getLiveLogPath(harness.sessionId), "utf8")).not.toContain(
        "inferred from session header timestamps"
      );
    } finally {
      getActiveLiveRuntime()?.dispose();
    }
  });

  it("fails closed when the recorded copy point is gone from the session file", async () => {
    const harness = makeEventHarness();
    const pi = createMockPi();
    register(pi);
    try {
      harness.append(turnEntry("user", "u0", "copied user"));
      harness.append(turnEntry("assistant", "a0", "copied reply"));
      // A rebuilt session file can lose the entry the stored copy point named.
      writeLiveForkBaseline(harness.sessionId, "gone-entry");

      await invokeHandler(
        pi,
        "session_start",
        { type: "session_start", reason: "reload" },
        harness.ctx
      );
      getActiveLiveRuntime()?.requestBackfill(harness.sessionId, harness.ctx);
      expect(
        noticed(harness.ctx).some(
          (message) =>
            message.startsWith("Live extraction cannot use the fork copy boundary") &&
            message.includes("gone-entry")
        )
      ).toBe(true);
      expect(noticed(harness.ctx).some((message) => message.startsWith("Backfill queued"))).toBe(
        false
      );

      await settleTurn(pi, harness, "owned turn", ["u1", "a1"]);
      expect(blockRanges(harness.sessionId)).toEqual([]);
    } finally {
      getActiveLiveRuntime()?.dispose();
    }
  });
});

describe("startup backfill notice", () => {
  function notices(ctx: ExtensionContext): string[] {
    return (ctx.ui.notify as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((call) =>
      String(call[0])
    );
  }

  function liveWaiting(ctx: ExtensionContext): boolean {
    return notices(ctx).some((message) => message.includes("Live extraction is waiting"));
  }

  async function startSession(
    harness: EventHarness,
    config: HindsightConfig,
    isReady = true
  ): Promise<void> {
    const pi = createMockPi();
    registerLiveExtraction({ pi, config, client: fakeClient(), isReady: () => isReady });
    try {
      await invokeHandler(
        pi,
        "session_start",
        { type: "session_start", reason: "resume" },
        harness.ctx
      );
    } finally {
      getActiveLiveRuntime()?.dispose();
    }
  }

  it("stays silent for an unrecorded session that follows a retain default", async () => {
    const harness = makeEventHarness({ recordedMethod: null });
    harness.append(turnEntry("user", "u0", "existing history"));
    await startSession(harness, liveConfig({ defaultExtractionMethod: "retain" }));
    expect(liveWaiting(harness.ctx)).toBe(false);
  });

  it("still warns when an unrecorded session follows a live default", async () => {
    const harness = makeEventHarness({ recordedMethod: null });
    harness.append(turnEntry("user", "u0", "existing history"));
    await startSession(harness, liveConfig());
    expect(liveWaiting(harness.ctx)).toBe(true);
  });

  it("stays silent for a recorded Retain session under a live default", async () => {
    const harness = makeEventHarness({ recordedMethod: "retain" });
    harness.append(turnEntry("user", "u0", "existing history"));
    await startSession(harness, liveConfig());
    expect(liveWaiting(harness.ctx)).toBe(false);
  });
});
