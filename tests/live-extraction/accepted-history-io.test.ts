/**
 * Accepted-history read faults.
 *
 * Only true absence is an empty prior set. An unreadable accepted artifact
 * leaves committed history UNKNOWN, so the run must fail closed: no model
 * request, no adoption, no commit, prior state intact. These drive the real
 * pipeline, store, and display store; only the provider stream, the bank-config
 * boundary, and one filesystem read fault are faked.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as nodeFs from "node:fs";
import { appendFileSync, existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Api, AssistantMessage, Model, StopReason } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { HindsightClientWrapper } from "../../src/client";
import type { HindsightConfig } from "../../src/config";
import { parseSessionFile } from "../../src/document";
import {
  LIVE_EXTRACTION_METHOD,
  type LiveBlockDescriptor,
} from "../../src/live-extraction/descriptor";
import { writeLiveDisplayRecord } from "../../src/live-extraction/display-store";
import type { LiveDisplayRecord } from "../../src/live-extraction/display-types";
import { liveBlockIdFor, processLiveQueue } from "../../src/live-extraction/pipeline";
import { prepareLiveSourceChunk } from "../../src/live-extraction/source";
import {
  enqueueLiveBlock,
  getLiveBlockDir,
  readLiveSnapshot,
  readLiveStateFile,
} from "../../src/live-extraction/store";
import { markStartupReady, resetRuntimeState } from "../../src/runtime-state";
import { createMockContext, setupTempAgentDir, testConfig, writeSessionFile } from "../fixtures";

setupTempAgentDir("live-accepted-history-io");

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
              context: "accepted-history context",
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
  /** Scripted provider stream; `calls` counts every provider boundary hit. */
  stream: { script: (...messages: AssistantMessage[]) => void; calls: number };
}

function makeHarness(): Harness {
  sequence += 1;
  const sessionId = `live-history-io-${sequence}`;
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
  const responses: AssistantMessage[] = [];
  const stream: Harness["stream"] = {
    calls: 0,
    script: (...messages: AssistantMessage[]) => {
      responses.length = 0;
      responses.push(...messages);
    },
  };
  (ctx as unknown as Record<string, unknown>).modelRegistry = {
    find: () => model(),
    streamSimple: () => {
      stream.calls += 1;
      return {
        result: async () => {
          const message = responses.shift();
          if (!message) throw new Error("no more scripted responses");
          return message;
        },
      };
    },
  };
  return { sessionId, sessionPath, ctx, config: liveConfig(), stream };
}

function descriptorFor(harness: Harness, entryIds: string[], blockId: string): LiveBlockDescriptor {
  const { entries, header } = parseSessionFile(harness.sessionPath);
  return {
    method: LIVE_EXTRACTION_METHOD,
    session_id: harness.sessionId,
    source_session_file: harness.sessionPath,
    block_id: blockId,
    extraction_id: "2026-01-01T00-00-00.000Z-deadbeef",
    start_entry_id: entryIds[0] as string,
    end_entry_id: entryIds.at(-1) as string,
    current_anchor_entry_id: entryIds.at(-1) as string,
    native_entry_ids: entryIds,
    cwd: header.cwd,
    bank_id: harness.config.bankId,
    source_chunk: prepareLiveSourceChunk({
      entries,
      entryIds,
      config: harness.config,
      boundaryId: entryIds.at(-1),
    }),
    request: { model: "faux-model", provider: "faux", api: "faux" },
    created_at: new Date().toISOString(),
  };
}

function enqueueFirstBlock(harness: Harness): string {
  const parsed = parseSessionFile(harness.sessionPath);
  const entryIds = parsed.entries
    .filter((entry) => entry.type === "message" && entry.message)
    .map((entry) => entry.id);
  const blockId = liveBlockIdFor(harness.sessionId, entryIds.at(-1) as string);
  enqueueLiveBlock(harness.sessionId, descriptorFor(harness, entryIds, blockId));
  return blockId;
}

/** Append a fresh turn and queue it as a second block. */
function enqueueNextBlock(harness: Harness): string {
  const stamp = new Date().toISOString();
  const ids = [`u${sequence}-next`, `a${sequence}-next`];
  appendFileSync(
    harness.sessionPath,
    `${JSON.stringify({
      type: "message",
      id: ids[0],
      parentId: null,
      timestamp: stamp,
      message: { role: "user", content: [{ type: "text", text: "next turn" }] },
    })}\n${JSON.stringify({
      type: "message",
      id: ids[1],
      parentId: ids[0],
      timestamp: stamp,
      message: { role: "assistant", content: [{ type: "text", text: "next done" }] },
    })}\n`
  );
  const blockId = liveBlockIdFor(harness.sessionId, ids[1] as string);
  enqueueLiveBlock(harness.sessionId, descriptorFor(harness, ids, blockId));
  return blockId;
}

function queueOptions(harness: Harness, updates: LiveDisplayRecord[] = []) {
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
      updates.push(writeLiveDisplayRecord(harness.sessionId, record));
    },
  };
}

/** Make one path unreadable; every other read passes through. */
function unreadablePath(path: string) {
  const realReadFileSync = nodeFs.readFileSync;
  return spyOn(nodeFs, "readFileSync").mockImplementation(((
    file: Parameters<typeof realReadFileSync>[0],
    ...args: unknown[]
  ) => {
    if (file === path) {
      throw Object.assign(new Error("accepted output unreadable"), { code: "EACCES" });
    }
    return (realReadFileSync as (...rest: unknown[]) => unknown)(file, ...args);
  }) as typeof nodeFs.readFileSync);
}

/** Commit block A with one accepted fact through the real pipeline. */
async function acceptFirstBlock(harness: Harness): Promise<string> {
  const blockId = enqueueFirstBlock(harness);
  harness.stream.script(
    assistant([upsertCall("a1", "accepted fact")]),
    assistant([finalizeCall("a2")])
  );
  const accepted = await processLiveQueue(queueOptions(harness));
  expect(accepted.processed).toBe(1);
  expect(activeMemories(harness)).toEqual(["accepted fact"]);
  return blockId;
}

function activeMemories(harness: Harness): string[] {
  return readLiveStateFile(harness.sessionId).memories.map((memory) => memory.what);
}

describe("unreadable accepted history", () => {
  it("blocks the next run before any model request and keeps the accepted set", async () => {
    const harness = makeHarness();
    const firstId = await acceptFirstBlock(harness);
    const acceptedOutput = join(
      getLiveBlockDir(harness.sessionId, firstId),
      "attempts",
      "000001",
      "output.json"
    );
    expect(existsSync(acceptedOutput)).toBe(true);

    const secondId = enqueueNextBlock(harness);
    const callsBefore = harness.stream.calls;
    // The next attempt would finalize an empty set and adopt it as complete.
    harness.stream.script(assistant([finalizeCall("b1")]));

    const unreadable = unreadablePath(acceptedOutput);
    let result: Awaited<ReturnType<typeof processLiveQueue>>;
    try {
      result = await processLiveQueue(queueOptions(harness));
    } finally {
      unreadable.mockRestore();
    }

    // History was unknown, so no request was ever sent.
    expect(harness.stream.calls).toBe(callsBefore);
    // The accepted set is untouched: no empty baseline was adopted.
    expect(activeMemories(harness)).toEqual(["accepted fact"]);
    const state = readLiveStateFile(harness.sessionId);
    const second = state.blocks.find((block) => block.block_id === secondId);
    expect(second?.status).not.toBe("complete");
    expect(second?.committed).toBeUndefined();
    expect(state.extracted_ranges.map((range) => range.block_id)).toEqual([firstId]);
    // The attempt was opened but never recorded an accepted output.
    const attemptsDir = join(getLiveBlockDir(harness.sessionId, secondId), "attempts");
    const attemptFiles = readdirSync(join(attemptsDir, "000001"));
    expect(attemptFiles).not.toContain("output.json");
    // The typed store error is what surfaces.
    expect(result.failed).toBe(1);
    expect(result.lastError).toContain("unreadable");
    expect(result.lastError).toContain(acceptedOutput);
  });

  it("resumes with the accepted fact intact once the artifact is readable", async () => {
    const harness = makeHarness();
    const firstId = await acceptFirstBlock(harness);
    const acceptedOutput = join(
      getLiveBlockDir(harness.sessionId, firstId),
      "attempts",
      "000001",
      "output.json"
    );
    enqueueNextBlock(harness);
    harness.stream.script(assistant([finalizeCall("b1")]));
    const unreadable = unreadablePath(acceptedOutput);
    try {
      await processLiveQueue(queueOptions(harness));
    } finally {
      unreadable.mockRestore();
    }
    expect(activeMemories(harness)).toEqual(["accepted fact"]);

    // The fault clears; the retried run reads the accepted history again.
    harness.stream.script(assistant([finalizeCall("b1")]));
    const retried = await processLiveQueue({ ...queueOptions(harness), retryFailed: true });
    expect(retried.processed).toBe(1);
    expect(retried.lastError).toBeUndefined();
    expect(activeMemories(harness)).toEqual(["accepted fact"]);

    const snapshot = readLiveSnapshot(harness.sessionId);
    expect(snapshot?.memories.map((memory) => memory.what)).toEqual(["accepted fact"]);
    // No committed block ever recorded a removal, and A's own record survives.
    expect(snapshot?.history.flatMap((entry) => entry.changes.removed)).toEqual([]);
    expect(snapshot?.history.map((entry) => entry.block_id)).toContain(firstId);
    expect(readLiveStateFile(harness.sessionId).extracted_ranges).toHaveLength(2);
  });
});
