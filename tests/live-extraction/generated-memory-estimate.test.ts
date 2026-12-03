/**
 * Generated-memory-text estimate integration tests.
 *
 * The estimate is presentation only (never billed usage), so it must size the
 * records a single attempt produced, not the complete active set or an accepted
 * body another attempt generated. These drive the real pipeline and store; only
 * the provider stream and bank-config boundary are faked.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { appendFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Api, AssistantMessage, Model, StopReason } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { HindsightClientWrapper } from "../../src/client";
import type { HindsightConfig } from "../../src/config";
import { parseSessionFile } from "../../src/document";
import { atomicWriteJsonSync } from "../../src/extraction/store";
import {
  LIVE_EXTRACTION_METHOD,
  type LiveBlockDescriptor,
} from "../../src/live-extraction/descriptor";
import type { LiveDisplayRecord } from "../../src/live-extraction/display-types";
import { liveBlockIdFor, processLiveQueue } from "../../src/live-extraction/pipeline";
import { prepareLiveSourceChunk } from "../../src/live-extraction/source";
import {
  enqueueLiveBlock,
  getLiveStatePath,
  loadLiveQueue,
  readLiveSnapshot,
  readLiveStateFile,
  reconcileLiveQueue,
} from "../../src/live-extraction/store";
import { markStartupReady, resetRuntimeState } from "../../src/runtime-state";
import { createMockContext, setupTempAgentDir, testConfig, writeSessionFile } from "../fixtures";

setupTempAgentDir("live-generated-memory-estimate");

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
    usage: {
      input: 100,
      output: 10,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 110,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: 0,
  };
}

function upsertCall(_id: string, text: string) {
  return {
    type: "text" as const,
    text: JSON.stringify({
      ops: [
        {
          op: "upsert",
          memories: [
            {
              what: text,
              fact_type: "world",
              context: "test context",
              source_refs: [{ content_index: 0 }],
              start: null,
              end: null,
              entities: [],
              causal_relations: [],
            },
          ],
        },
      ],
    }),
  };
}

function finalizeCall(_id: string) {
  return { type: "text" as const, text: JSON.stringify({ ops: [{ op: "finalize" }] }) };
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
  stream: { current: ReturnType<typeof scriptedStream> };
}

function makeHarness(): Harness {
  sequence += 1;
  const sessionId = `live-estimate-${sequence}`;
  const ctx = createMockContext({ _sessionId: sessionId });
  const dir = dirname(ctx.sessionManager.getSessionFile() as string);
  const sessionPath = writeSessionFile(dir, sessionId, {
    messages: [
      { role: "user", content: [{ type: "text", text: "Hello world" }] },
      { role: "assistant", content: [{ type: "text", text: "Hello back" }] },
    ],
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
  return { sessionId, sessionPath, ctx, config: liveConfig(), stream };
}

function enqueueBlock(harness: Harness, entryIds?: string[]): string {
  const parsed = parseSessionFile(harness.sessionPath);
  const nativeEntryIds =
    entryIds ??
    parsed.entries
      .filter((entry) => entry.type === "message" && entry.message)
      .map((entry) => entry.id);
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

function queueOptions(harness: Harness, updates: LiveDisplayRecord[]) {
  const registry = (harness.ctx as unknown as { modelRegistry: unknown }).modelRegistry;
  return {
    sessionId: harness.sessionId,
    sessionPath: harness.sessionPath,
    config: harness.config,
    client: fakeClient(),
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
    onUpdate: (record: LiveDisplayRecord) => updates.push(record),
  };
}

function appendNextTurn(harness: Harness, parentId: string): void {
  const stamp = new Date().toISOString();
  appendFileSync(
    harness.sessionPath,
    `${JSON.stringify({
      type: "message",
      id: "next-user",
      parentId,
      timestamp: stamp,
      message: { role: "user", content: [{ type: "text", text: "next turn" }] },
    })}\n${JSON.stringify({
      type: "message",
      id: "next-assistant",
      parentId: "next-user",
      timestamp: stamp,
      message: assistant([{ type: "text", text: "next done" }], "stop"),
    })}\n`
  );
}

async function acceptBlock(harness: Harness, text: string): Promise<LiveDisplayRecord[]> {
  const updates: LiveDisplayRecord[] = [];
  harness.stream.current = scriptedStream([
    assistant([upsertCall("accepted-upsert", text)]),
    assistant([finalizeCall("accepted-finalize")]),
  ]);
  const result = await processLiveQueue(queueOptions(harness, updates));
  expect(result.processed).toBe(1);
  return updates;
}

describe("generated memory text estimate", () => {
  it("a finalize-only block does not recount unchanged prior memory text", async () => {
    const harness = makeHarness();
    enqueueBlock(harness);
    await acceptBlock(harness, "accepted fact");
    expect(readLiveSnapshot(harness.sessionId)?.memories.map((memory) => memory.what)).toEqual([
      "accepted fact",
    ]);
    const acceptedEnd = parseSessionFile(harness.sessionPath)
      .entries.filter((entry) => entry.type === "message")
      .at(-1)?.id as string;
    appendNextTurn(harness, acceptedEnd);
    enqueueBlock(harness, ["next-user", "next-assistant"]);

    const updates: LiveDisplayRecord[] = [];
    harness.stream.current = scriptedStream([assistant([finalizeCall("b-finalize")])]);
    const result = await processLiveQueue(queueOptions(harness, updates));

    expect(result.processed).toBe(1);
    const complete = updates.findLast((record) => record.status === "complete");
    expect(complete?.memories).toEqual([]);
    expect(complete?.updated).toEqual([]);
    expect(complete?.removed).toEqual([]);
    expect(complete?.metrics?.estimatedMemoryTokens).toBe(0);
    // The prior accepted block is untouched by the finalize-only pass.
    expect(readLiveSnapshot(harness.sessionId)?.memories.map((memory) => memory.what)).toEqual([
      "accepted fact",
    ]);
  });

  it("a recovery sizes its attempted records, not the accepted body it displays", async () => {
    const harness = makeHarness();
    const blockId = enqueueBlock(harness);
    await acceptBlock(harness, "accepted fact");
    expect(loadLiveQueue(harness.sessionId).blocks[0]?.committed?.attempt).toBe(1);

    // Reopen the documented crash window, then let reconciliation requeue it.
    const state = readLiveStateFile(harness.sessionId);
    atomicWriteJsonSync(getLiveStatePath(harness.sessionId), {
      ...state,
      blocks: state.blocks.map((block) =>
        block.block_id === blockId
          ? { ...block, status: "running" as const, finished_at: undefined }
          : block
      ),
    });
    reconcileLiveQueue(harness.sessionId);

    const updates: LiveDisplayRecord[] = [];
    harness.stream.current = scriptedStream([
      assistant([upsertCall("recovery-upsert", "ignored recovery fact")]),
      assistant([finalizeCall("recovery-finalize")]),
    ]);
    const recovery = await processLiveQueue(queueOptions(harness, updates));

    expect(recovery.processed).toBe(1);
    const display = updates.findLast((record) => record.status === "complete");
    expect(display?.attempt).toBe(2);
    expect(display?.adopted_nothing).toBe(true);
    expect(display?.memories.join("\n")).toContain("accepted fact");
    expect(display?.memories.join("\n")).not.toContain("ignored recovery fact");
    // "ignored recovery fact" (21 chars -> ~6 tokens), not the displayed
    // "accepted fact" (13 chars -> ~4 tokens).
    expect(display?.metrics?.estimatedMemoryTokens).toBe(6);
    expect(readLiveSnapshot(harness.sessionId)?.memories.map((memory) => memory.what)).toEqual([
      "accepted fact",
    ]);
  });
});
