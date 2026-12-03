/**
 * recover-accepted operation-mode integration tests.
 *
 * The accepted commit exists but the queue record was left incomplete (the
 * documented crash window), so the next pass runs the attempt as a recovery:
 * it spends tokens and produces records, but adopts nothing. These drive the
 * real pipeline, store, and display store; only the provider stream and the
 * bank-config boundary are faked.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { appendFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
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
import {
  loadLiveDisplayRecords,
  writeLiveDisplayRecord,
} from "../../src/live-extraction/display-store";
import type { LiveDisplayRecord } from "../../src/live-extraction/display-types";
import { liveBlockIdFor, processLiveQueue } from "../../src/live-extraction/pipeline";
import { prepareLiveSourceChunk } from "../../src/live-extraction/source";
import {
  enqueueLiveBlock,
  getLiveBlockDir,
  getLiveStatePath,
  loadLiveAttemptData,
  loadLiveQueue,
  readLiveSnapshot,
  readLiveStateFile,
  reconcileLiveQueue,
} from "../../src/live-extraction/store";
import { markStartupReady, resetRuntimeState } from "../../src/runtime-state";
import { createMockContext, setupTempAgentDir, testConfig, writeSessionFile } from "../fixtures";

setupTempAgentDir("live-recover-accepted");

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
              context: "recovery context",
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
  const sessionId = `live-recover-${sequence}`;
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

function enqueueBlock(harness: Harness): string {
  const parsed = parseSessionFile(harness.sessionPath);
  const nativeEntryIds = parsed.entries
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

function queueOptions(harness: Harness, updates: LiveDisplayRecord[], persistDisplay = true) {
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
    onUpdate: (record: LiveDisplayRecord) => {
      updates.push(persistDisplay ? writeLiveDisplayRecord(harness.sessionId, record) : record);
    },
  };
}

/**
 * Commit an accepted result, reopen the documented crash window (the accepted
 * range survives while the queue record looks interrupted), let the real
 * recovery reconcile requeue it, then run the recovery pass.
 */
async function recoverAccepted({ publishAcceptedDisplay = true } = {}) {
  const harness = makeHarness();
  const blockId = enqueueBlock(harness);
  harness.stream.current = scriptedStream([
    assistant([upsertCall("accepted-1", "accepted fact")]),
    assistant([finalizeCall("accepted-2")]),
  ]);
  const accepted = await processLiveQueue(queueOptions(harness, [], publishAcceptedDisplay));
  expect(accepted.processed).toBe(1);
  expect(loadLiveQueue(harness.sessionId).blocks[0]?.committed?.attempt).toBe(1);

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
  expect(loadLiveQueue(harness.sessionId).blocks[0]?.status).toBe("reserved");

  const recoveryUpdates: LiveDisplayRecord[] = [];
  harness.stream.current = scriptedStream([
    assistant([upsertCall("recovery-1", "ignored recovery fact")]),
    assistant([finalizeCall("recovery-2")]),
  ]);
  const recovery = await processLiveQueue(queueOptions(harness, recoveryUpdates));
  expect(recovery.processed).toBe(1);
  return { harness, blockId, recoveryUpdates };
}

describe("recover-accepted", () => {
  it("keeps the accepted body and discloses that the recovery adopted nothing", async () => {
    const { harness, blockId, recoveryUpdates } = await recoverAccepted();
    const display = recoveryUpdates.at(-1);
    expect(display?.attempt).toBe(2);
    expect(display?.status).toBe("complete");
    expect(display?.memories.join("\n")).toContain("accepted fact");
    expect(display?.memories.join("\n")).not.toContain("ignored recovery fact");
    // The recovery's own accounting and disclosure survive the display merge.
    expect(display?.metrics?.requests).toHaveLength(2);
    expect(display?.adopted_nothing).toBe(true);
    // The body came from the immutable accepted attempt, not from a fallback.
    expect(display?.body_authoritative).toBe(true);
    const saved = loadLiveDisplayRecords(harness.sessionId)[0];
    expect(saved?.memories.join("\n")).toContain("accepted fact");
    expect(saved?.adopted_nothing).toBe(true);
    expect(saved?.body_authoritative).toBe(true);

    // The recovery adopted nothing: the active set and committed selection stay.
    expect(readLiveSnapshot(harness.sessionId)?.memories.map((memory) => memory.what)).toEqual([
      "accepted fact",
    ]);
    const block = loadLiveQueue(harness.sessionId).blocks.find(
      (candidate) => candidate.block_id === blockId
    );
    expect(block?.attempt).toBe(2);
    expect(block?.committed?.attempt).toBe(1);
  });

  it("shows the accepted body when no UI copy was ever published", async () => {
    const { harness, recoveryUpdates } = await recoverAccepted({
      publishAcceptedDisplay: false,
    });
    const display = recoveryUpdates.at(-1);
    expect(display?.attempt).toBe(2);
    expect(display?.status).toBe("complete");
    expect(display?.adopted_nothing).toBe(true);
    // The body comes from the immutable accepted attempt, not the recovery.
    expect(display?.memories.join("\n")).toContain("accepted fact");
    expect(display?.memories.join("\n")).not.toContain("ignored recovery fact");
    // This attempt's own accounting still stands.
    expect(display?.metrics?.requests).toHaveLength(2);

    // No accepted UI record was ever written; the completion's own persisted
    // copy carries the accepted body.
    const saved = loadLiveDisplayRecords(harness.sessionId);
    expect(saved).toHaveLength(1);
    expect(saved[0]?.memories.join("\n")).toContain("accepted fact");
    expect(saved[0]?.adopted_nothing).toBe(true);
    expect(saved[0]?.metrics?.requests).toHaveLength(2);
  });

  it("stores an internally consistent attempted delta for the recovery run", async () => {
    const { harness, blockId } = await recoverAccepted();
    const blockDir = getLiveBlockDir(harness.sessionId, blockId);
    const raw = JSON.parse(
      readFileSync(join(blockDir, "attempts", "000002", "output.json"), "utf8")
    ) as {
      result: {
        memories: Array<{ ref: unknown; what: string }>;
        changes: { created: unknown[]; updated: unknown[] };
      };
    };
    const changed = [...raw.result.changes.created, ...raw.result.changes.updated];
    // The attempt honestly records what it produced, never the accepted records.
    expect(raw.result.memories.map((memory) => memory.what)).toEqual(["ignored recovery fact"]);
    // Every stored record belongs to this attempt's change set and vice versa.
    for (const ref of changed) {
      expect(raw.result.memories).toContainEqual(expect.objectContaining({ ref }));
    }
    for (const memory of raw.result.memories) expect(changed).toContainEqual(memory.ref);
    // The real parse funnel accepts the delta.
    expect(
      loadLiveAttemptData(harness.sessionId, blockId, 2).result.memories.map(
        (memory) => memory.what
      )
    ).toEqual(["ignored recovery fact"]);
    // extractor-output.json carries the same internally consistent delta.
    const extractorOutput = JSON.parse(
      readFileSync(join(blockDir, "extractor-output.json"), "utf8")
    );
    expect(extractorOutput.result).toEqual(raw.result);
    // The accepted attempt's immutable output is untouched.
    expect(
      loadLiveAttemptData(harness.sessionId, blockId, 1).result.memories.map(
        (memory) => memory.what
      )
    ).toEqual(["accepted fact"]);
  });
});
