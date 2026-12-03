/**
 * Live flush/import integration tests.
 *
 * These drive the real queue runner, real store, real question/invalidation
 * artifacts, and the real flush gate. Only the provider stream and the Hindsight
 * client boundary are faked.
 */

import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { appendFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Api, AssistantMessage, Model, StopReason, Usage } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { HindsightClientWrapper } from "../../src/client";
import type { HindsightConfig } from "../../src/config";
import { parseSessionFile } from "../../src/document";
import { getSessionExtractionDir } from "../../src/extraction/store";
import { createLiveExtractInvalidateAfterSubcommand } from "../../src/live-extraction/commands";
import {
  LIVE_EXTRACTION_METHOD,
  type LiveBlockDescriptor,
} from "../../src/live-extraction/descriptor";
import { writeLiveDisplayRecord } from "../../src/live-extraction/display-store";
import { LIVE_EXTRACTION_ENTRY_TYPE } from "../../src/live-extraction/display-types";
import {
  flushLiveImport,
  prepareLiveImportMemories,
} from "../../src/live-extraction/import-publish";
import { liveBlockIdFor, processLiveQueue } from "../../src/live-extraction/pipeline";
import { prepareLiveSourceChunk } from "../../src/live-extraction/source";
import {
  enqueueLiveBlock,
  getLiveBlockDir,
  getLiveReviewPath,
  invalidateLiveBlocks,
  liveInvalidatedBlockIds,
  liveInvalidatedMemoryRefs,
  loadLiveQueue,
  markLiveBlockFailed,
  markLiveBlockRunning,
  readLiveDescriptor,
  readLiveExtractionTask,
  readLivePendingBlocks,
  readLiveQuestions,
  readLiveSnapshot,
  readLiveStateFile,
  stashLivePendingBlock,
  updateLiveArchiveReceipt,
} from "../../src/live-extraction/store";
import { getPendingMarkerIds, hasPendingFlag, touchPendingFlag } from "../../src/queue";
import { markStartupReady, resetRuntimeState } from "../../src/runtime-state";
import {
  createMockContext,
  createMockPi,
  setupTempAgentDir,
  testConfig,
  writeSessionFile,
} from "../fixtures";

setupTempAgentDir("live-flush");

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

function finalizeCall(_id: string) {
  return { type: "text" as const, text: JSON.stringify({ ops: [{ op: "finalize" }] }) };
}

function upsertCall(
  _id: string,
  text: string,
  causal?: { chunk_id: string; memory_id: number },
  ref?: { chunk_id: string; memory_id: number }
) {
  return {
    type: "text" as const,
    text: JSON.stringify({
      ops: [
        {
          op: "upsert",
          memories: [
            {
              ...(ref ? { ref } : {}),
              what: text,
              fact_type: "world",
              context: "integration context",
              source_refs: [{ content_index: 0 }],
              start: null,
              end: null,
              entities: [],
              causal_relations: causal ? [{ target_memory_ref: causal }] : [],
            },
          ],
        },
      ],
    }),
  };
}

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

interface FakeClient {
  client: HindsightClientWrapper;
  importDocuments: ReturnType<typeof mock>;
  getOperationStatus: ReturnType<typeof mock>;
  getBankExtractionInputs: ReturnType<typeof mock>;
}

function fakeClient(
  options: {
    importResult?: { success: boolean; operationId?: string; error?: string };
    operationStatus?: string;
  } = {}
): FakeClient {
  const importDocuments = mock(
    async () => options.importResult ?? { success: true, operationId: "op-1" }
  );
  const getOperationStatus = mock(async () => ({
    success: true,
    status: options.operationStatus ?? "completed",
  }));
  const getBankExtractionInputs = mock(async () => ({
    success: true,
    inputs: { retainMission: "Remember durable facts.", entityLabels: [] },
  }));
  return {
    importDocuments,
    getOperationStatus,
    getBankExtractionInputs,
    client: {
      importDocuments,
      getOperationStatus,
      getBankExtractionInputs,
    } as unknown as HindsightClientWrapper,
  };
}

interface Harness {
  sessionId: string;
  sessionPath: string;
  ctx: ExtensionContext;
  config: HindsightConfig;
  stream: { current: ReturnType<typeof scriptedStream> };
}

function makeHarness(overrides: Partial<HindsightConfig> = {}): Harness {
  sequence += 1;
  const sessionId = `live-flush-${sequence}`;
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
  const manager = ctx.sessionManager as unknown as Record<string, unknown>;
  manager.getSessionFile = () => sessionPath;
  manager.getEntries = () => parseSessionFile(sessionPath).entries;
  manager.getBranch = () => parseSessionFile(sessionPath).entries;
  manager.getLeafId = () => parseSessionFile(sessionPath).entries.at(-1)?.id ?? null;
  const stream = { current: scriptedStream([]) };
  (ctx as unknown as Record<string, unknown>).modelRegistry = {
    find: () => model(),
    streamSimple: (...args: unknown[]) =>
      (
        stream.current as unknown as {
          streamSimple: (...inner: unknown[]) => unknown;
        }
      ).streamSimple(...args),
  };
  return { sessionId, sessionPath, ctx, config: liveConfig(overrides), stream };
}

function enqueueRange(harness: Harness, nativeEntryIds: string[]): string {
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
  };
  enqueueLiveBlock(harness.sessionId, descriptor);
  return blockId;
}

function messageEntryIds(harness: Harness): string[] {
  return parseSessionFile(harness.sessionPath)
    .entries.filter((entry) => entry.type === "message" && entry.message)
    .map((entry) => entry.id);
}

let appendedMessages = 0;

function appendUserMessage(harness: Harness, text: string): string {
  appendedMessages += 1;
  const entryId = `${harness.sessionId}-appended-${appendedMessages}`;
  const entries = parseSessionFile(harness.sessionPath).entries;
  appendFileSync(
    harness.sessionPath,
    `${JSON.stringify({
      type: "message",
      id: entryId,
      parentId: entries.at(-1)?.id ?? null,
      timestamp: new Date().toISOString(),
      message: { role: "user", content: [{ type: "text", text }] },
    })}\n`
  );
  return entryId;
}

/** A model-invisible anchor may follow the last extracted range. */
function appendAnchor(harness: Harness): void {
  const entries = parseSessionFile(harness.sessionPath).entries;
  appendFileSync(
    harness.sessionPath,
    `${JSON.stringify({
      type: "custom",
      id: `${harness.sessionId}-anchor`,
      parentId: entries.at(-1)?.id ?? null,
      timestamp: new Date().toISOString(),
      customType: "hindsight-extraction-anchor",
      data: {},
    })}\n`
  );
}

/** Record a session metadata change (e.g. retention) mid-flush. */
function appendMeta(harness: Harness, data: Record<string, unknown>): void {
  const entries = parseSessionFile(harness.sessionPath).entries;
  appendFileSync(
    harness.sessionPath,
    `${JSON.stringify({
      type: "custom",
      id: `${harness.sessionId}-meta-${entries.length}`,
      parentId: entries.at(-1)?.id ?? null,
      timestamp: new Date().toISOString(),
      customType: "hindsight-meta",
      data,
    })}\n`
  );
}

/** Preserve a committed block as if its run had just settled. */
function stashBlock(harness: Harness, blockId: string): void {
  stashLivePendingBlock(harness.sessionId, {
    descriptor: readLiveDescriptor(harness.sessionId, blockId),
  });
}

/** Run `action` while the flush awaits the bank extraction inputs. */
function duringBankAwait(fake: FakeClient, action: () => void): void {
  fake.getBankExtractionInputs.mockImplementationOnce(async () => {
    action();
    return {
      success: true,
      inputs: { retainMission: "Remember durable facts.", entityLabels: [] },
    };
  });
}

function queueOptions(harness: Harness, client: HindsightClientWrapper) {
  const registry = (harness.ctx as unknown as { modelRegistry: unknown }).modelRegistry;
  return {
    sessionId: harness.sessionId,
    sessionPath: harness.sessionPath,
    config: harness.config,
    client,
    ctx: harness.ctx,
    getFrozenCapture: () => ({
      context: {
        messages: [
          { role: "user" as const, content: [{ type: "text" as const, text: "hi" }], timestamp: 0 },
        ],
      },
      model: model(),
      streamOptions: {},
      registry: registry as never,
      metadata: { model: "faux-model", provider: "faux", api: "faux" },
      warnings: [],
    }),
  };
}

async function commitBlock(
  harness: Harness,
  client: HindsightClientWrapper,
  messages: AssistantMessage[],
  entryIds = messageEntryIds(harness)
): Promise<string> {
  const blockId = enqueueRange(harness, entryIds);
  harness.stream.current = scriptedStream(messages);
  const result = await processLiveQueue(queueOptions(harness, client));
  expect(result.processed).toBe(1);
  return blockId;
}

function flushOptions(harness: Harness, client: HindsightClientWrapper, autoFlush = false) {
  return {
    sessionId: harness.sessionId,
    sessionPath: harness.sessionPath,
    config: harness.config,
    client,
    ctx: harness.ctx,
    autoFlush,
  };
}

function warningTexts(ctx: ExtensionContext): string[] {
  return (ctx.ui.notify as ReturnType<typeof mock>).mock.calls
    .filter((call) => call[1] === "warning")
    .map((call) => String(call[0]));
}

function makeBranchedHarness(): Harness {
  sequence += 1;
  const sessionId = `live-branch-${sequence}`;
  const ctx = createMockContext({ _sessionId: sessionId });
  const dir = dirname(ctx.sessionManager.getSessionFile() as string);
  const sessionPath = join(dir, `${sessionId}.jsonl`);
  const timestamp = (offset: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, offset)).toISOString();
  const lines = [
    { type: "session", id: sessionId, timestamp: timestamp(0), cwd: "/test" },
    {
      type: "custom",
      id: `${sessionId}-meta`,
      parentId: null,
      timestamp: timestamp(0),
      customType: "hindsight-meta",
      data: { retained: true, extractionMethod: LIVE_EXTRACTION_METHOD },
    },
    {
      type: "message",
      id: "m1",
      parentId: null,
      timestamp: timestamp(1),
      message: { role: "user", content: [{ type: "text", text: "First turn" }] },
    },
    {
      type: "message",
      id: "m2",
      parentId: "m1",
      timestamp: timestamp(2),
      message: { role: "assistant", content: [{ type: "text", text: "First reply" }] },
    },
    {
      type: "message",
      id: "m3",
      parentId: "m2",
      timestamp: timestamp(3),
      message: { role: "user", content: [{ type: "text", text: "Abandoned turn" }] },
    },
    {
      type: "message",
      id: "m4",
      parentId: "m3",
      timestamp: timestamp(4),
      message: { role: "assistant", content: [{ type: "text", text: "Abandoned reply" }] },
    },
  ];
  writeFileSync(sessionPath, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
  const manager = ctx.sessionManager as unknown as Record<string, unknown>;
  manager.getSessionFile = () => sessionPath;
  manager.getEntries = () => parseSessionFile(sessionPath).entries;
  manager.getBranch = () =>
    parseSessionFile(sessionPath).entries.filter((entry) => entry.id === "m1" || entry.id === "m2");
  manager.getLeafId = () => "m2";
  const stream = { current: scriptedStream([]) };
  (ctx as unknown as Record<string, unknown>).modelRegistry = {
    find: () => model(),
    streamSimple: (...args: unknown[]) =>
      (
        stream.current as unknown as {
          streamSimple: (...inner: unknown[]) => unknown;
        }
      ).streamSimple(...args),
  };
  return { sessionId, sessionPath, ctx, config: liveConfig(), stream };
}

describe("live flush import gate", () => {
  it("defers while extraction work is still queued", async () => {
    const harness = makeHarness();
    const fake = fakeClient();
    await commitBlock(harness, fake.client, [
      assistant([upsertCall("c1", "First memory.")]),
      assistant([finalizeCall("c2")]),
    ]);
    enqueueRange(harness, [appendUserMessage(harness, "A second queued turn")]);

    const result = await flushLiveImport(flushOptions(harness, fake.client));

    expect(result.imported).toBe(false);
    expect(result.deferred).toBe(true);
    expect(fake.importDocuments).not.toHaveBeenCalled();
    expect(warningTexts(harness.ctx).join("\n")).toContain("extraction block(s)");
  });

  it("defers queued work even before any block is committed", async () => {
    const harness = makeHarness();
    const fake = fakeClient();
    enqueueRange(harness, messageEntryIds(harness));

    const result = await flushLiveImport(flushOptions(harness, fake.client));

    expect(result.imported).toBe(false);
    expect(result.deferred).toBe(true);
    expect(fake.importDocuments).not.toHaveBeenCalled();
    expect(warningTexts(harness.ctx).join("\n")).toContain("not complete");
  });

  it("imports a drained document, records the receipt, and clears covered markers", async () => {
    const harness = makeHarness();
    const fake = fakeClient();
    touchPendingFlag(harness.sessionId);
    const markerIds = getPendingMarkerIds(harness.sessionId);
    await commitBlock(harness, fake.client, [
      assistant([upsertCall("c1", "First memory.")]),
      assistant([finalizeCall("c2")]),
    ]);

    const result = await flushLiveImport(flushOptions(harness, fake.client));

    expect(result.imported).toBe(true);
    expect(result.operationId).toBe("op-1");
    expect(fake.importDocuments).toHaveBeenCalledTimes(1);
    const state = readLiveStateFile(harness.sessionId);
    expect(state.receipt?.status).toBe("accepted");
    expect(state.receipt?.operation_id).toBe("op-1");
    expect(state.receipt?.archive_sha256).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(state.covered_marker_ids.sort()).toEqual([...markerIds].sort());
    expect(hasPendingFlag(harness.sessionId)).toBe(false);
    const review = readFileSync(getLiveReviewPath(harness.sessionId), "utf8");
    expect(review).toContain("Import: accepted (operation op-1)");
  });

  it("preserves markers and work when submission fails", async () => {
    const harness = makeHarness();
    const fake = fakeClient({ importResult: { success: false, error: "network down" } });
    touchPendingFlag(harness.sessionId);
    const markerIds = getPendingMarkerIds(harness.sessionId);
    await commitBlock(harness, fake.client, [
      assistant([upsertCall("c1", "First memory.")]),
      assistant([finalizeCall("c2")]),
    ]);

    const result = await flushLiveImport(flushOptions(harness, fake.client));

    expect(result.imported).toBe(false);
    expect(result.deferred).toBe(true);
    expect(hasPendingFlag(harness.sessionId)).toBe(true);
    expect(getPendingMarkerIds(harness.sessionId).sort()).toEqual([...markerIds].sort());
    expect(readLiveStateFile(harness.sessionId).receipt).toBeNull();
    expect(warningTexts(harness.ctx).join("\n")).toContain("submission failed");
  });
});

describe("late import guards", () => {
  it("defers when retention is revoked during the bank await", async () => {
    const harness = makeHarness();
    const fake = fakeClient();
    await commitBlock(harness, fake.client, [
      assistant([upsertCall("c1", "First memory.")]),
      assistant([finalizeCall("c2")]),
    ]);
    touchPendingFlag(harness.sessionId);
    const markerIds = getPendingMarkerIds(harness.sessionId);
    // The retain toggle does not take the extraction claim, so it can land
    // while the flush awaits the bank.
    duringBankAwait(fake, () =>
      appendMeta(harness, { retained: false, extractionMethod: LIVE_EXTRACTION_METHOD })
    );

    const result = await flushLiveImport(flushOptions(harness, fake.client));

    expect(result.imported).toBe(false);
    expect(result.deferred).toBe(true);
    expect(result.reason).toContain("retention");
    expect(fake.importDocuments).not.toHaveBeenCalled();
    expect(readLiveStateFile(harness.sessionId).receipt).toBeNull();
    expect(getPendingMarkerIds(harness.sessionId).sort()).toEqual([...markerIds].sort());
  });

  it("defers when a preserved run arrives during the bank await", async () => {
    const harness = makeHarness();
    const fake = fakeClient();
    const blockId = await commitBlock(harness, fake.client, [
      assistant([upsertCall("c1", "First memory.")]),
      assistant([finalizeCall("c2")]),
    ]);
    touchPendingFlag(harness.sessionId);
    const markerIds = getPendingMarkerIds(harness.sessionId);
    duringBankAwait(fake, () => stashBlock(harness, blockId));

    const result = await flushLiveImport(flushOptions(harness, fake.client));

    expect(result.imported).toBe(false);
    expect(result.deferred).toBe(true);
    expect(result.reason).toContain("preserved settled run");
    expect(fake.importDocuments).not.toHaveBeenCalled();
    expect(readLiveStateFile(harness.sessionId).receipt).toBeNull();
    // Claimed markers are restored and the arrived work stays preserved.
    expect(getPendingMarkerIds(harness.sessionId).sort()).toEqual([...markerIds].sort());
    expect(readLivePendingBlocks(harness.sessionId).blocks).toHaveLength(1);
  });

  it("defers an unchanged import when a preserved run arrives during the bank await", async () => {
    const harness = makeHarness();
    const fake = fakeClient();
    const blockId = await commitBlock(harness, fake.client, [
      assistant([upsertCall("c1", "First memory.")]),
      assistant([finalizeCall("c2")]),
    ]);
    expect((await flushLiveImport(flushOptions(harness, fake.client))).imported).toBe(true);
    // The marker is covered by the extracted range, so only the unchanged
    // path's marker clearing would consume it.
    touchPendingFlag(harness.sessionId);
    const markerIds = getPendingMarkerIds(harness.sessionId);
    duringBankAwait(fake, () => stashBlock(harness, blockId));

    const result = await flushLiveImport(flushOptions(harness, fake.client));

    expect(result.imported).toBe(false);
    expect(result.deferred).toBe(true);
    expect(result.reason).toContain("preserved settled run");
    expect(fake.importDocuments).toHaveBeenCalledTimes(1);
    expect(getPendingMarkerIds(harness.sessionId).sort()).toEqual([...markerIds].sort());
  });
});

describe("live completion barrier", () => {
  it("never submits while the previous operation is unresolved", async () => {
    const harness = makeHarness();
    const fake = fakeClient({ operationStatus: "processing" });
    await commitBlock(harness, fake.client, [
      assistant([upsertCall("c1", "First memory.")]),
      assistant([finalizeCall("c2")]),
    ]);
    updateLiveArchiveReceipt(harness.sessionId, {
      archive_sha256: `sha256:${"a".repeat(64)}`,
      operation_id: "op-previous",
      submitted_at: new Date().toISOString(),
      status: "accepted",
    });

    const result = await flushLiveImport(flushOptions(harness, fake.client));

    expect(result.imported).toBe(false);
    expect(result.deferred).toBe(true);
    expect(fake.getOperationStatus).toHaveBeenCalledWith("op-previous", undefined);
    expect(fake.importDocuments).not.toHaveBeenCalled();
    expect(readLiveStateFile(harness.sessionId).receipt?.status).toBe("accepted");
  });

  it("treats a terminal non-committed operation as unresolved", async () => {
    const harness = makeHarness();
    const fake = fakeClient({ operationStatus: "failed" });
    await commitBlock(harness, fake.client, [
      assistant([upsertCall("c1", "First memory.")]),
      assistant([finalizeCall("c2")]),
    ]);
    updateLiveArchiveReceipt(harness.sessionId, {
      archive_sha256: `sha256:${"a".repeat(64)}`,
      operation_id: "op-failed",
      submitted_at: new Date().toISOString(),
      status: "accepted",
    });

    const result = await flushLiveImport(flushOptions(harness, fake.client));

    expect(result.imported).toBe(false);
    expect(fake.importDocuments).not.toHaveBeenCalled();
    expect(readLiveStateFile(harness.sessionId).receipt?.status).toBe("failed");
  });

  it("resolves a completed operation and submits the next replacement", async () => {
    const harness = makeHarness();
    const fake = fakeClient({ operationStatus: "completed" });
    await commitBlock(harness, fake.client, [
      assistant([upsertCall("c1", "First memory.")]),
      assistant([finalizeCall("c2")]),
    ]);
    updateLiveArchiveReceipt(harness.sessionId, {
      archive_sha256: `sha256:${"a".repeat(64)}`,
      operation_id: "op-previous",
      submitted_at: new Date().toISOString(),
      status: "accepted",
    });

    const result = await flushLiveImport(flushOptions(harness, fake.client));

    expect(result.imported).toBe(true);
    expect(fake.getOperationStatus).toHaveBeenCalledWith("op-previous", undefined);
    expect(fake.importDocuments).toHaveBeenCalledTimes(1);
    expect(readLiveStateFile(harness.sessionId).receipt?.operation_id).toBe("op-1");
  });
});

describe("open questions", () => {
  it("does not gate the import on questions (live records none)", async () => {
    const harness = makeHarness();
    const fake = fakeClient();
    await commitBlock(harness, fake.client, [
      assistant([upsertCall("c1", "The date was June 11.")]),
      assistant([finalizeCall("f1")]),
    ]);

    expect(readLiveQuestions(harness.sessionId).questions).toEqual([]);

    const result = await flushLiveImport(flushOptions(harness, fake.client));
    expect(result.imported).toBe(true);
    expect(fake.importDocuments).toHaveBeenCalledTimes(1);
    expect(warningTexts(harness.ctx).join("\n")).not.toContain("open review question");
  });

  it("offers no question tool to the extractor", async () => {
    const harness = makeHarness();
    const fake = fakeClient();
    const blockId = await commitBlock(harness, fake.client, [
      assistant([
        {
          type: "toolCall",
          id: "q1",
          name: "hindsight_record_questions",
          arguments: {
            questions: [
              {
                question: "Was the date June 10 or June 11?",
                source_refs: [{ content_index: 0 }],
                recorded: "Kept the less-specific grounded version.",
              },
            ],
          },
        },
      ]),
      assistant([finalizeCall("f1")]),
    ]);

    const task = readLiveExtractionTask(harness.sessionId, blockId);
    expect(JSON.stringify(task)).not.toContain("hindsight_record_questions");
    expect(readLiveQuestions(harness.sessionId).questions).toEqual([]);
  });
});

describe("auto-flush cost warning", () => {
  it("warns once per session and can be silenced in config", async () => {
    const harness = makeHarness();
    const fake = fakeClient();
    await commitBlock(harness, fake.client, [
      assistant([upsertCall("c1", "First memory.")]),
      assistant([finalizeCall("c2")]),
    ]);

    await flushLiveImport(flushOptions(harness, fake.client, true));
    await flushLiveImport(flushOptions(harness, fake.client, true));
    const warnings = warningTexts(harness.ctx).filter((text) =>
      text.includes("Auto-flush will replace")
    );
    expect(warnings).toHaveLength(1);

    const quiet = makeHarness({ suppressAutoFlushCostWarning: true });
    const quietFake = fakeClient();
    await commitBlock(quiet, quietFake.client, [
      assistant([upsertCall("c1", "Quiet memory.")]),
      assistant([finalizeCall("c2")]),
    ]);
    await flushLiveImport(flushOptions(quiet, quietFake.client, true));
    expect(
      warningTexts(quiet.ctx).filter((text) => text.includes("Auto-flush will replace"))
    ).toHaveLength(0);
  });
});

describe("invalidated blocks", () => {
  it("persists invalidation and excludes its memories and causal links from import", async () => {
    const harness = makeHarness();
    const fake = fakeClient();
    const firstBlockId = await commitBlock(harness, fake.client, [
      assistant([upsertCall("c1", "First memory.")]),
      assistant([finalizeCall("c2")]),
    ]);
    const snapshot = readLiveSnapshot(harness.sessionId);
    const firstRef = snapshot?.memories[0]?.ref;
    if (!firstRef) throw new Error("expected a committed memory");

    const secondBlockId = await commitBlock(
      harness,
      fake.client,
      [assistant([upsertCall("c3", "Second memory.", firstRef)]), assistant([finalizeCall("c4")])],
      [appendUserMessage(harness, "A second extracted turn")]
    );
    expect(firstBlockId).not.toBe(secondBlockId);

    invalidateLiveBlocks(harness.sessionId, [firstBlockId], { reason: "test" });
    expect(liveInvalidatedBlockIds(harness.sessionId)).toEqual([firstBlockId]);
    expect(readLiveStateFile(harness.sessionId).invalidated_blocks[0]?.block_id).toBe(firstBlockId);

    const current = readLiveSnapshot(harness.sessionId);
    if (!current) throw new Error("expected a snapshot");
    const prepared = prepareLiveImportMemories(
      current.memories,
      liveInvalidatedMemoryRefs(harness.sessionId)
    );
    expect(prepared.memories.map((memory) => memory.what)).toEqual(["Second memory."]);
    expect(prepared.memories[0]?.causal_relations).toEqual([]);
    expect(prepared.droppedCausalLinks).toHaveLength(1);

    const result = await flushLiveImport(flushOptions(harness, fake.client));
    expect(result.imported).toBe(true);
    expect(fake.importDocuments).toHaveBeenCalledTimes(1);
  });

  it("invalidated blocks do not gate later extraction or the import", async () => {
    const harness = makeHarness();
    const fake = fakeClient();
    const firstBlockId = await commitBlock(harness, fake.client, [
      assistant([upsertCall("c1", "Superseded memory.")]),
      assistant([finalizeCall("c2")]),
    ]);
    invalidateLiveBlocks(harness.sessionId, [firstBlockId], { reason: "invalidate-after" });
    // Invalidation is bookkeeping: the block keeps its committed queue status.
    expect(loadLiveQueue(harness.sessionId).blocks[0]?.status).toBe("complete");

    // A later run still extracts; the invalidated block does not gate the queue.
    const secondBlockId = await commitBlock(
      harness,
      fake.client,
      [assistant([upsertCall("c3", "Fresh memory.")]), assistant([finalizeCall("c4")])],
      [appendUserMessage(harness, "A later extracted turn")]
    );
    expect(secondBlockId).not.toBe(firstBlockId);
    expect(loadLiveQueue(harness.sessionId).blocks.map((block) => block.status)).toEqual([
      "complete",
      "complete",
    ]);

    // Nothing awaits extraction, so the import is not gated either.
    const result = await flushLiveImport(flushOptions(harness, fake.client));
    expect(result.imported).toBe(true);
    expect(fake.importDocuments).toHaveBeenCalledTimes(1);
  });

  it("a failed run still blocks the import even when it is invalidated", async () => {
    const harness = makeHarness();
    const fake = fakeClient();
    const blockId = await commitBlock(harness, fake.client, [
      assistant([upsertCall("c1", "Committed memory.")]),
      assistant([finalizeCall("c2")]),
    ]);
    // A reroll that failed leaves the block failed while its accepted commit
    // stays in state; invalidating that result is still only bookkeeping.
    markLiveBlockRunning(harness.sessionId, blockId, { mode: "reroll" });
    markLiveBlockFailed(harness.sessionId, blockId, { error: "provider exploded" });
    invalidateLiveBlocks(harness.sessionId, [blockId], { reason: "invalidate-after" });
    expect(loadLiveQueue(harness.sessionId).blocks[0]?.status).toBe("failed");

    const result = await flushLiveImport(flushOptions(harness, fake.client));
    expect(result.imported).toBe(false);
    expect(result.deferred).toBe(true);
    expect(result.reason).toContain("failed");
    expect(fake.importDocuments).not.toHaveBeenCalled();
  });

  it("invalidates only the abandoned lineage after the current tree position", async () => {
    const harness = makeBranchedHarness();
    const fake = fakeClient();
    await commitBlock(
      harness,
      fake.client,
      [assistant([upsertCall("c1", "Kept memory.")]), assistant([finalizeCall("c2")])],
      ["m1", "m2"]
    );
    const abandonedBlockId = await commitBlock(
      harness,
      fake.client,
      [assistant([upsertCall("c3", "Abandoned memory.")]), assistant([finalizeCall("c4")])],
      ["m3", "m4"]
    );
    writeLiveDisplayRecord(harness.sessionId, {
      version: 1,
      session_id: harness.sessionId,
      block_id: abandonedBlockId,
      source_anchor_entry_id: "m4",
      attempt: 1,
      status: "complete",
      memories: ["Abandoned memory."],
      updated: [],
      removed: [],
    });
    (harness.ctx.ui.confirm as ReturnType<typeof mock>).mockResolvedValue(true);
    const pi = createMockPi();

    await createLiveExtractInvalidateAfterSubcommand(pi).handler("", harness.ctx);

    expect(liveInvalidatedBlockIds(harness.sessionId)).toEqual([abandonedBlockId]);
    const appended = pi.appendedEntries.find(
      (entry) =>
        entry.customType === LIVE_EXTRACTION_ENTRY_TYPE &&
        (entry.data as { block_id?: string; invalidated?: boolean }).block_id === abandonedBlockId
    );
    expect((appended?.data as { invalidated?: boolean } | undefined)?.invalidated).toBe(true);
  });
});

describe("unchanged archive", () => {
  it("does not resubmit an identical live document", async () => {
    const harness = makeHarness();
    const fake = fakeClient();
    await commitBlock(harness, fake.client, [
      assistant([upsertCall("c1", "First memory.")]),
      assistant([finalizeCall("c2")]),
    ]);

    expect((await flushLiveImport(flushOptions(harness, fake.client))).imported).toBe(true);
    // The receipt is only checked once, at the next flush.
    const second = await flushLiveImport(flushOptions(harness, fake.client));

    expect(fake.getOperationStatus).toHaveBeenCalledTimes(1);
    expect(fake.importDocuments).toHaveBeenCalledTimes(1);
    expect(second.imported).toBe(false);
    expect(second.reason).toBe("archive is unchanged");
  });

  it("clears covered markers without resubmitting", async () => {
    const harness = makeHarness();
    const fake = fakeClient();
    // The marker predates the extracted range, so that range covers it.
    touchPendingFlag(harness.sessionId);
    await commitBlock(harness, fake.client, [
      assistant([upsertCall("c1", "First memory.")]),
      assistant([finalizeCall("c2")]),
    ]);
    appendAnchor(harness);

    expect((await flushLiveImport(flushOptions(harness, fake.client))).imported).toBe(true);
    expect(getPendingMarkerIds(harness.sessionId)).toEqual([]);
  });

  it("submits a second replacement after a real extraction change", async () => {
    const harness = makeHarness();
    const fake = fakeClient();
    await commitBlock(harness, fake.client, [
      assistant([upsertCall("c1", "First memory.")]),
      assistant([finalizeCall("c2")]),
    ]);
    await flushLiveImport(flushOptions(harness, fake.client));

    await commitBlock(
      harness,
      fake.client,
      [assistant([upsertCall("c3", "Second memory.")]), assistant([finalizeCall("c4")])],
      [appendUserMessage(harness, "A second extracted turn")]
    );
    const result = await flushLiveImport(flushOptions(harness, fake.client));

    expect(result.imported).toBe(true);
    expect(fake.importDocuments).toHaveBeenCalledTimes(2);
  });
});

describe("redo intent", () => {
  it("a retry after a failed redo replaces the committed block instead of appending", async () => {
    const harness = makeHarness();
    const fake = fakeClient();
    const blockId = await commitBlock(harness, fake.client, [
      assistant([upsertCall("c1", "OLD fact.")]),
      assistant([finalizeCall("c2")]),
    ]);
    const committed = readLiveSnapshot(harness.sessionId)?.memories.map((entry) => entry.what);
    expect(committed).toEqual(["OLD fact."]);

    // The reroll request fails before it produces anything.
    harness.stream.current = scriptedStream([]);
    const failed = await processLiveQueue({
      ...queueOptions(harness, fake.client),
      explicitBlockId: blockId,
    });
    expect(failed.failed).toBe(1);
    expect(loadLiveQueue(harness.sessionId).blocks[0]?.status).toBe("failed");
    // The committed block is still the live document while the reroll is pending.
    expect(readLiveSnapshot(harness.sessionId)?.memories.map((entry) => entry.what)).toEqual([
      "OLD fact.",
    ]);

    // An ordinary retry honours the persisted redo intent: the reroll is a
    // clean-slate re-derivation (the replaced record is invisible to the model),
    // and its fresh output replaces the block's contribution exactly.
    harness.stream.current = scriptedStream([
      assistant([upsertCall("c3", "NEW fact.")]),
      assistant([finalizeCall("c4")]),
    ]);
    const retried = await processLiveQueue({
      ...queueOptions(harness, fake.client),
      retryFailed: true,
    });

    expect(retried.processed).toBe(1);
    const state = readLiveStateFile(harness.sessionId);
    expect(state.extracted_ranges).toHaveLength(1);
    expect(readLiveSnapshot(harness.sessionId)?.memories.map((entry) => entry.what)).toEqual([
      "NEW fact.",
    ]);
    expect(loadLiveQueue(harness.sessionId).blocks[0]?.redo_pending).toBeUndefined();

    // A second explicit redo still works on the same block.
    harness.stream.current = scriptedStream([
      assistant([upsertCall("c5", "THIRD fact.")]),
      assistant([finalizeCall("c6")]),
    ]);
    const redone = await processLiveQueue({
      ...queueOptions(harness, fake.client),
      explicitBlockId: blockId,
    });
    expect(redone.processed).toBe(1);
    expect(readLiveSnapshot(harness.sessionId)?.memories.map((entry) => entry.what)).toEqual([
      "THIRD fact.",
    ]);
  });

  it("a reroll can re-assert its block's earlier-record removal", async () => {
    const harness = makeHarness();
    const fake = fakeClient();
    const removeCall = (_id: string, refs: Array<{ chunk_id: string; memory_id: number }>) => ({
      type: "text" as const,
      text: JSON.stringify({
        ops: [{ op: "remove", refs, evidence_refs: [{ content_index: 0 }], reason: "retracted" }],
      }),
    });

    // Block one creates OLD; block two removes it with current-turn evidence.
    await commitBlock(harness, fake.client, [
      assistant([upsertCall("c1", "OLD fact.")]),
      assistant([finalizeCall("c2")]),
    ]);
    const blockRef = readLiveSnapshot(harness.sessionId)?.memories[0]?.ref;
    if (!blockRef) throw new Error("expected a committed memory");
    const secondId = await commitBlock(
      harness,
      fake.client,
      [assistant([removeCall("c3", [blockRef])]), assistant([finalizeCall("c4")])],
      [appendUserMessage(harness, "Retract that")]
    );
    expect(readLiveSnapshot(harness.sessionId)?.memories).toEqual([]);

    // The reroll re-asserts the same removal by ref. The tool must see the
    // removed record in the reroll baseline to be able to re-remove it.
    harness.stream.current = scriptedStream([
      assistant([removeCall("c5", [blockRef])]),
      assistant([finalizeCall("c6")]),
    ]);
    const rerolled = await processLiveQueue({
      ...queueOptions(harness, fake.client),
      explicitBlockId: secondId,
    });
    expect(rerolled.failed).toBe(0);
    expect(readLiveSnapshot(harness.sessionId)?.memories).toEqual([]);
  });
});

describe("unreadable saved bank identity", () => {
  it("refuses to import committed work when its descriptor cannot be read", async () => {
    const harness = makeHarness();
    const fake = fakeClient();
    await commitBlock(harness, fake.client, [
      assistant([upsertCall("c1", "Bank A memory.")]),
      assistant([finalizeCall("c2")]),
    ]);
    const blockId = loadLiveQueue(harness.sessionId).blocks[0]?.block_id as string;

    // Committed under bank A, never imported; the user then switches to bank B.
    const configB = { ...harness.config, bankId: "bank-b" };
    const stillA = await flushLiveImport({
      ...flushOptions(harness, fake.client),
      config: configB,
    });
    expect(stillA.imported).toBe(false);
    expect(stillA.deferred).toBe(true);
    expect(fake.importDocuments).not.toHaveBeenCalled();

    // The saved descriptor is now unreadable, so its bank is unknown rather
    // than "no bank": that must fail closed, never fall back to the config bank.
    writeFileSync(
      join(getLiveBlockDir(harness.sessionId, blockId), "descriptor.json"),
      "{ not json"
    );

    const corrupted = await flushLiveImport({
      ...flushOptions(harness, fake.client),
      config: configB,
    });
    expect(corrupted.imported).toBe(false);
    expect(corrupted.deferred).toBe(true);
    expect(fake.importDocuments).not.toHaveBeenCalled();
  });

  it("imports under the configured bank when no live work exists", async () => {
    const harness = makeHarness();
    const fake = fakeClient();
    await commitBlock(harness, fake.client, [
      assistant([upsertCall("c1", "Only memory.")]),
      assistant([finalizeCall("c2")]),
    ]);
    const blockId = loadLiveQueue(harness.sessionId).blocks[0]?.block_id as string;

    // A genuinely empty live run has no frozen bank, so the config bank is used.
    rmSync(getLiveBlockDir(harness.sessionId, blockId), { recursive: true, force: true });
    const statePath = join(getSessionExtractionDir(harness.sessionId), "live", "state.json");
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    // Consistently empty: a dangling extracted range would reference an
    // artifact that no longer exists, which is a corrupt state, not no work.
    writeFileSync(
      statePath,
      JSON.stringify({ ...state, blocks: [], extracted_ranges: [], memories: [] })
    );

    const result = await flushLiveImport(flushOptions(harness, fake.client));
    // An empty queue records no bank, so it is never treated as unknown state:
    // the flush proceeds under the configured bank instead of deferring.
    expect(result.deferred).toBe(false);
    expect(result.reason).not.toContain("bank");
    expect(warningTexts(harness.ctx).join("\n")).not.toContain("bank");
  });
});
