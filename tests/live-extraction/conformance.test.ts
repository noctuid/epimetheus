/**
 * Conformance regressions for main-agent-live recovery and publishing.
 *
 * Drives the real registered runtime handlers, the real Pi `SessionManager`,
 * the real durable store, and the real flush path. Only the external provider
 * stream and bank-config/import boundaries are faked.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import {
  type ExtensionAPI,
  type ExtensionContext,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import type { HindsightClientWrapper } from "../../src/client";
import type { HindsightConfig } from "../../src/config";
import { parseSessionFile } from "../../src/document";
import {
  createLiveExtractInvalidateAfterSubcommand,
  createLiveExtractRedoSubcommand,
  createLiveExtractRetrySubcommand,
} from "../../src/live-extraction/commands";
import {
  LIVE_EXTRACTION_METHOD,
  type LiveBlockDescriptor,
} from "../../src/live-extraction/descriptor";
import { loadLiveDisplayRecords } from "../../src/live-extraction/display-store";
import {
  LIVE_EXTRACTION_ENTRY_TYPE,
  type LiveDisplayRecord,
} from "../../src/live-extraction/display-types";
import { coveredMarkerCutoffMs } from "../../src/live-extraction/import-publish";
import { liveBlockIdFor } from "../../src/live-extraction/pipeline";
import { registerLiveExtractionRenderers } from "../../src/live-extraction/render";
import {
  getLiveRoutingRecordPath,
  readLiveRoutingRecord,
} from "../../src/live-extraction/routing-store";
import { getActiveLiveRuntime, registerLiveExtraction } from "../../src/live-extraction/runtime";
import { prepareLiveSourceChunk } from "../../src/live-extraction/source";
import {
  commitLiveBlock,
  enqueueLiveBlock,
  getLiveAttemptReportPath,
  type LiveExtractionState,
  listLiveRuns,
  liveInvalidatedBlockIds,
  loadLiveQueue,
  markLiveBlockRunning,
  readLiveQuestions,
  readLiveSnapshot,
  readLiveStateFile,
} from "../../src/live-extraction/store";
import { getHindsightMeta } from "../../src/meta";
import { getPendingMarkerIds } from "../../src/queue";
import { ensureQueueDir, getPendingTokenPath } from "../../src/queue-paths";
import { flushCurrentSession } from "../../src/retention";
import { markStartupReady, resetRuntimeState } from "../../src/runtime-state";
import { type CapturedExtension, createMockPi, setupTempAgentDir, testConfig } from "../fixtures";

setupTempAgentDir("live-conformance");

let sequence = 0;

beforeEach(() => {
  resetRuntimeState();
  markStartupReady();
});

afterEach(() => {
  getActiveLiveRuntime()?.dispose();
  resetRuntimeState();
});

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

function usage() {
  return {
    input: 1,
    output: 1,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 2,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function userMessage(text: string) {
  return {
    role: "user" as const,
    content: [{ type: "text" as const, text }],
    timestamp: Date.now(),
  };
}

function assistantMessage(text: string) {
  return {
    role: "assistant" as const,
    content: [{ type: "text" as const, text }],
    api: "faux",
    provider: "faux",
    model: "faux-model",
    usage: usage(),
    stopReason: "stop" as const,
    timestamp: Date.now(),
  };
}

function assistant(content: AssistantMessage["content"], stopReason: "toolUse" | "stop") {
  return {
    role: "assistant" as const,
    content,
    api: "faux",
    provider: "faux",
    model: "faux-model",
    usage: usage(),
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
              context: "conformance context",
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

function fakeClient(overrides: Partial<HindsightClientWrapper> = {}): HindsightClientWrapper {
  return {
    getBankExtractionInputs: async () => ({
      success: true,
      inputs: { retainMission: "Remember durable facts.", entityLabels: [] },
    }),
    importDocuments: async () => ({ success: true, operationId: "op-conformance" }),
    ...overrides,
  } as unknown as HindsightClientWrapper;
}

interface Harness {
  sessionId: string;
  sessionPath: string;
  manager: SessionManager;
  ctx: ExtensionContext;
  pi: ExtensionAPI;
  config: HindsightConfig;
  notify: ReturnType<typeof mock>;
  calls: () => number;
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

function makeHarness(
  options: {
    fresh?: boolean;
    config?: Partial<HindsightConfig>;
    stream?: { streamSimple: () => { result: () => Promise<AssistantMessage> } };
  } = {}
): Harness {
  sequence += 1;
  const dir = makeTempDir("live-conformance-");
  let manager: SessionManager;
  if (options.fresh) {
    const sessionId = `live-conformance-${sequence}`;
    const path = join(dir, `${sessionId}.jsonl`);
    const timestamp = new Date().toISOString();
    writeFileSync(
      path,
      `${JSON.stringify({
        type: "session",
        id: sessionId,
        timestamp,
        cwd: "/test/project",
      })}\n${JSON.stringify({
        type: "custom",
        id: `${sessionId}-setup`,
        parentId: null,
        timestamp,
        customType: "hindsight-meta",
        data: {},
      })}\n`,
      "utf8"
    );
    manager = SessionManager.open(path, dir);
  } else {
    manager = SessionManager.create("/test/project", dir);
    manager.appendCustomEntry("hindsight-meta", {
      retained: true,
      extractionMethod: LIVE_EXTRACTION_METHOD,
    });
    manager.appendMessage(userMessage("seed"));
  }
  const sessionId = manager.getSessionId();
  const sessionPath = manager.getSessionFile();
  if (!sessionPath) throw new Error("expected a persisted session file");
  let calls = 0;
  const stream = options.stream ?? {
    streamSimple: () => ({
      result: async () => {
        calls += 1;
        throw new Error("unexpected provider call");
      },
    }),
  };
  const notify = mock((_message: string, _level?: string) => {});
  const ctx = {
    sessionManager: manager,
    model: model(),
    thinkingLevel: "off",
    modelRegistry: {
      find: () => model(),
      streamSimple: (_model: unknown, _context: unknown) => {
        calls += 1;
        return stream.streamSimple();
      },
    },
    cwd: "/test/project",
    ui: { notify, setStatus: mock(), confirm: mock(async () => true) },
  } as unknown as ExtensionContext;
  return {
    sessionId,
    sessionPath,
    manager,
    ctx,
    pi: createMockPi(),
    config: { ...liveConfig(), ...options.config },
    notify,
    calls: () => calls,
  };
}

/** Invoke a registered handler exactly as Pi does (awaiting async handlers). */
async function invoke(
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

const START_OPTIONS = { hiddenTools: [], forceSystemPrompt: undefined };

/** Drive the real baseline → persist → observe → settle flow. */
async function settleRun(harness: Harness, text = "Hello world", route?: string): Promise<void> {
  await invoke(
    harness.pi,
    "before_agent_start",
    {
      type: "before_agent_start",
      prompt: text,
      systemPrompt: "system",
      systemPromptOptions: START_OPTIONS,
    },
    harness.ctx
  );
  harness.manager.appendMessage(userMessage(text));
  await invoke(
    harness.pi,
    "context_with_system",
    { type: "context_with_system", messages: [userMessage(text)] },
    harness.ctx
  );
  // The foreground provider request fires the real header/payload hooks; only a
  // run with a route carries the allowlisted affinity header.
  await invoke(
    harness.pi,
    "before_provider_headers",
    {
      type: "before_provider_headers",
      headers: route !== undefined ? { "X-NW-Conversation-ID": route } : {},
    },
    harness.ctx
  );
  await invoke(
    harness.pi,
    "before_provider_request",
    { type: "before_provider_request" },
    harness.ctx
  );
  harness.manager.appendMessage(assistantMessage("final answer"));
  await invoke(harness.pi, "agent_settled", { type: "agent_settled" }, harness.ctx);
}

async function waitFor(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  if (!condition()) throw new Error("timed out waiting for condition");
}

function queueBlock(sessionId: string) {
  return loadLiveQueue(sessionId).blocks[0];
}

/** Enqueue and commit a real block for one explicit range; empty memories are valid. */
function commitRange(harness: Harness, entryIds: string[]): string {
  const parsed = parseSessionFile(harness.sessionPath);
  const chunk = prepareLiveSourceChunk({
    entries: parsed.entries,
    entryIds,
    config: harness.config,
    boundaryId: entryIds.at(-1),
    fullFileEntries: parsed.entries,
  });
  const blockId = liveBlockIdFor(harness.sessionId, entryIds.at(-1) as string);
  const descriptor: LiveBlockDescriptor = {
    method: LIVE_EXTRACTION_METHOD,
    session_id: harness.sessionId,
    source_session_file: harness.sessionPath,
    block_id: blockId,
    extraction_id: "unused",
    start_entry_id: entryIds[0] as string,
    end_entry_id: entryIds.at(-1) as string,
    current_anchor_entry_id: entryIds.at(-1) as string,
    native_entry_ids: entryIds,
    cwd: parsed.header.cwd,
    bank_id: harness.config.bankId,
    source_chunk: chunk,
    request: { model: "faux-model", provider: "faux", api: "faux" },
    created_at: new Date().toISOString(),
  };
  enqueueLiveBlock(harness.sessionId, descriptor);
  markLiveBlockRunning(harness.sessionId, blockId);
  commitLiveBlock(harness.sessionId, blockId, {
    mode: "extract",
    result: { memories: [], changes: { created: [], updated: [], removed: [] } },
  });
  return blockId;
}

function entryTimestamp(harness: Harness, entryId: string): string {
  const entry = harness.manager.getEntries().find((candidate) => candidate.id === entryId);
  if (!entry) throw new Error(`missing entry ${entryId}`);
  return entry.timestamp;
}

function writeMarker(sessionId: string, id: string, createdAt: string): void {
  ensureQueueDir(sessionId);
  writeFileSync(
    getPendingTokenPath(sessionId, id),
    JSON.stringify({ id, sessionId, createdAt, reason: "message_end" }),
    "utf8"
  );
}

describe("runtime memory", () => {
  it("keeps only the captures still needed after blocks commit", async () => {
    let requested = 0;
    const stream = {
      streamSimple: () => ({
        result: async () => {
          requested += 1;
          return requested % 2 === 1
            ? assistant([upsertCall(`c${requested}`, `Fact ${requested}`)], "toolUse")
            : assistant([finalizeCall(`f${requested}`)], "toolUse");
        },
      }),
    };
    const harness = makeHarness({ stream });
    registerLiveExtraction({
      pi: harness.pi,
      config: harness.config,
      client: fakeClient(),
      isReady: () => true,
    });

    for (let round = 0; round < 4; round += 1) {
      const before = loadLiveQueue(harness.sessionId).blocks.length;
      await settleRun(harness, `Turn ${round}`);
      await waitFor(() => loadLiveQueue(harness.sessionId).blocks.length === before + 1);
      await waitFor(() =>
        loadLiveQueue(harness.sessionId).blocks.every((block) => block.status === "complete")
      );
    }

    const runtime = getActiveLiveRuntime() as unknown as {
      frozenCaptures: Map<string, unknown>;
    };
    const queue = loadLiveQueue(harness.sessionId);
    expect(queue.blocks).toHaveLength(4);
    // Completed blocks are not replayed, so their full-prefix captures are
    // dropped: only the newest block stays rerollable.
    expect(runtime.frozenCaptures.size).toBe(1);
    expect([...runtime.frozenCaptures.keys()]).toEqual([queue.blocks.at(-1)?.block_id as string]);
  });
});

describe("live extraction recovery", () => {
  it("keeps a running extraction alive across /tree and commits its result", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let requested = 0;
    const stream = {
      streamSimple: () => ({
        result: async () => {
          requested += 1;
          if (requested === 1) {
            await gate;
            return assistant([upsertCall("c1", "Survived the tree navigation.")], "toolUse");
          }
          return assistant([finalizeCall("c2")], "toolUse");
        },
      }),
    };
    const harness = makeHarness({ stream });
    registerLiveExtraction({
      pi: harness.pi,
      config: harness.config,
      client: fakeClient(),
      isReady: () => true,
    });

    await settleRun(harness);
    await waitFor(() => queueBlock(harness.sessionId)?.status === "running");

    // /tree is a lifecycle event, not an extraction pause.
    await invoke(
      harness.pi,
      "session_tree",
      { type: "session_tree", newLeafId: harness.manager.getLeafId(), oldLeafId: null },
      harness.ctx
    );
    release?.();

    await waitFor(() => queueBlock(harness.sessionId)?.status === "complete");
    const block = queueBlock(harness.sessionId);
    expect(block?.attempt).toBe(1);
    expect(block?.attempts[0]?.status).toBe("complete");
    expect(requested).toBe(2);
    expect(readLiveSnapshot(harness.sessionId)?.memories.map((memory) => memory.what)).toEqual([
      "Survived the tree navigation.",
    ]);
  });

  it("resumes a blocked queue in order after retention is re-enabled", async () => {
    let requested = 0;
    const stream = {
      streamSimple: () => ({
        result: async () => {
          requested += 1;
          if (requested === 1) {
            // The blocker appears before the next guard check.
            harness.manager.appendCustomEntry("hindsight-meta", { retained: false });
            return assistant([upsertCall("c1", "Dropped by the blocker.")], "toolUse");
          }
          if (requested === 2) {
            return assistant([upsertCall("c2", "Committed after recovery.")], "toolUse");
          }
          return assistant([finalizeCall("c3")], "toolUse");
        },
      }),
    };
    const harness = makeHarness({ stream });
    registerLiveExtraction({
      pi: harness.pi,
      config: harness.config,
      client: fakeClient(),
      isReady: () => true,
    });

    await settleRun(harness);
    await waitFor(() => queueBlock(harness.sessionId)?.status === "blocked");
    expect(requested).toBe(1);

    // While the blocker persists, a pass does not start a request.
    getActiveLiveRuntime()?.requestProcessing(harness.sessionId, harness.ctx);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(queueBlock(harness.sessionId)?.status).toBe("blocked");
    expect(requested).toBe(1);

    harness.manager.appendCustomEntry("hindsight-meta", { retained: true });
    getActiveLiveRuntime()?.requestProcessing(harness.sessionId, harness.ctx);
    await waitFor(() => queueBlock(harness.sessionId)?.status === "complete");

    const block = queueBlock(harness.sessionId);
    expect(block?.attempt).toBe(2);
    expect(block?.attempts[0]?.status).toBe("blocked");
    expect(block?.attempts[1]?.status).toBe("complete");
    expect(requested).toBe(3);
    expect(readLiveSnapshot(harness.sessionId)?.memories.map((memory) => memory.what)).toEqual([
      "Committed after recovery.",
    ]);
  });

  it("enrolls a fresh session without forcing retention", async () => {
    const harness = makeHarness({
      fresh: true,
      config: { retainSessionsByDefault: false },
    });
    registerLiveExtraction({
      pi: harness.pi,
      config: harness.config,
      client: fakeClient(),
      isReady: () => true,
    });

    await invoke(
      harness.pi,
      "session_start",
      { type: "session_start", reason: "startup" },
      harness.ctx
    );

    // The real Pi persists the appended meta entry; the mock records it, so
    // replay it into the real session manager before settling.
    const appended = (
      harness.pi as unknown as {
        appendedEntries: Array<{ customType: string; data?: unknown }>;
      }
    ).appendedEntries.find((entry) => entry.customType === "hindsight-meta");
    expect(appended?.data).toMatchObject({ extractionMethod: LIVE_EXTRACTION_METHOD });
    expect(appended?.data).not.toHaveProperty("retained");
    harness.manager.appendCustomEntry("hindsight-meta", appended?.data);

    const meta = getHindsightMeta(harness.manager.getEntries());
    expect(meta?.extractionMethod).toBe(LIVE_EXTRACTION_METHOD);
    expect(meta?.retained).toBeUndefined();

    await settleRun(harness);
    expect(listLiveRuns(harness.sessionId)).toEqual([]);
    expect(harness.calls()).toBe(0);
  });
});

describe("live extraction publishing guards", () => {
  it("invalidates only the just-abandoned sibling lineage", async () => {
    const harness = makeHarness();
    const root = harness.manager.getLeafId() as string;
    harness.manager.appendMessage(userMessage("older abandoned branch"));
    const oldUser = harness.manager.getLeafId() as string;
    harness.manager.appendMessage(assistantMessage("older abandoned answer"));
    const oldEnd = harness.manager.getLeafId() as string;
    harness.manager.branch(root);
    harness.manager.appendMessage(userMessage("just-abandoned branch"));
    const newUser = harness.manager.getLeafId() as string;
    harness.manager.appendMessage(assistantMessage("just-abandoned answer"));
    const newEnd = harness.manager.getLeafId() as string;
    harness.manager.branch(root);

    const oldBlock = commitRange(harness, [oldUser, oldEnd]);
    const newBlock = commitRange(harness, [newUser, newEnd]);

    const commandCtx = {
      ...(harness.ctx as unknown as Record<string, unknown>),
      sessionManager: harness.manager,
      ui: { notify: mock(), confirm: mock(async () => true) },
    } as unknown as ExtensionContext;
    const subcommand = createLiveExtractInvalidateAfterSubcommand(harness.pi);
    await subcommand.handler("", commandCtx);

    expect(liveInvalidatedBlockIds(harness.sessionId)).toEqual([newBlock]);
    expect(liveInvalidatedBlockIds(harness.sessionId)).not.toContain(oldBlock);
  });

  it("never clears markers for an unextracted tail", async () => {
    const harness = makeHarness();
    const seedId = harness.manager.getBranch().at(-1)?.id as string;
    harness.manager.appendMessage(assistantMessage("extracted answer"));
    const extractedEnd = harness.manager.getLeafId() as string;
    commitRange(harness, [seedId, extractedEnd]);
    harness.manager.appendMessage(userMessage("unextracted tail"));
    const tailId = harness.manager.getLeafId() as string;

    const coveredId = "covered-marker";
    const tailMarkerId = "tail-marker";
    const coveredAt = entryTimestamp(harness, extractedEnd);
    const tailAt = new Date(Date.parse(entryTimestamp(harness, tailId)) + 1_000).toISOString();
    writeMarker(harness.sessionId, coveredId, coveredAt);
    writeMarker(harness.sessionId, tailMarkerId, tailAt);

    const client = fakeClient();
    await flushCurrentSession(
      harness.sessionId,
      harness.sessionPath,
      harness.config,
      client,
      harness.ctx,
      undefined,
      { autoFlush: true }
    );

    expect(readLiveStateFile(harness.sessionId).receipt?.status).toBe("accepted");
    expect(getPendingMarkerIds(harness.sessionId)).toEqual([tailMarkerId]);
  });

  it("clears nothing when no extracted range end resolves", () => {
    const entries = [
      {
        type: "message",
        id: "a",
        parentId: null,
        timestamp: "2026-01-01T00:00:00.000Z",
        message: userMessage("hello"),
      },
    ] as Parameters<typeof coveredMarkerCutoffMs>[0];
    const state = {
      extracted_ranges: [{ end_entry_id: "missing" }],
    } as unknown as LiveExtractionState;
    expect(Number.isNaN(coveredMarkerCutoffMs(entries, state))).toBe(true);
  });

  it("does not gate the import on questions nobody records", async () => {
    const harness = makeHarness();
    const seedId = harness.manager.getBranch().at(-1)?.id as string;
    harness.manager.appendMessage(assistantMessage("extracted answer"));
    const extractedEnd = harness.manager.getLeafId() as string;
    const blockId = commitRange(harness, [seedId, extractedEnd]);
    // Live extraction records no questions, so nothing may ever block a flush.
    expect(readLiveQuestions(harness.sessionId).questions).toEqual([]);

    const importDocuments = mock(async () => ({ success: true, operationId: "op-live" }));
    const client = fakeClient({ importDocuments } as unknown as Partial<HindsightClientWrapper>);
    await flushCurrentSession(
      harness.sessionId,
      harness.sessionPath,
      harness.config,
      client,
      harness.ctx,
      undefined,
      { autoFlush: true }
    );
    expect(importDocuments).toHaveBeenCalledTimes(1);
    expect(readLiveStateFile(harness.sessionId).receipt?.status).toBe("accepted");
    expect(
      harness.notify.mock.calls.some((call) => String(call[0]).includes("open review question"))
    ).toBe(false);
    expect(blockId).toBeTruthy();
  });
});

describe("runtime memory across sessions", () => {
  it("publishing in one session keeps another session's captures", async () => {
    // Session A settles while its provider call is held open, so its capture is
    // still needed and must survive while session B publishes.
    let releaseA: (() => void) | undefined;
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    const harnessA = makeHarness({
      stream: {
        streamSimple: () => ({
          result: async () => {
            await gateA;
            return assistant([finalizeCall("fA")], "toolUse");
          },
        }),
      },
    });
    const harnessB = makeHarness({
      stream: {
        streamSimple: () => ({
          result: async () => assistant([finalizeCall("fB")], "toolUse"),
        }),
      },
    });
    registerLiveExtraction({
      pi: harnessA.pi,
      config: harnessA.config,
      client: fakeClient(),
      isReady: () => true,
    });
    await settleRun(harnessA, "Session A turn");
    // A's block is mid-flight; its frozen capture is the only full prefix copy.
    await waitFor(() => loadLiveQueue(harnessA.sessionId).blocks[0]?.status === "running");
    const runtime = getActiveLiveRuntime() as unknown as {
      frozenCaptures: Map<string, unknown>;
    };
    const blockA = loadLiveQueue(harnessA.sessionId).blocks[0]?.block_id as string;
    expect(runtime.frozenCaptures.has(blockA)).toBe(true);

    // The foreground switches to session B while A's work is still in flight.
    const switchToB = (): void => {
      const mutable = harnessA.ctx as unknown as Record<string, unknown>;
      mutable.sessionManager = harnessB.manager;
      mutable.modelRegistry = (harnessB.ctx as unknown as { modelRegistry: unknown }).modelRegistry;
    };
    switchToB();
    await invoke(
      harnessA.pi,
      "before_agent_start",
      {
        type: "before_agent_start",
        prompt: "Session B turn",
        systemPrompt: "system",
        systemPromptOptions: START_OPTIONS,
      },
      harnessA.ctx
    );
    harnessB.manager.appendMessage(userMessage("Session B turn"));
    await invoke(
      harnessA.pi,
      "context_with_system",
      { type: "context_with_system", messages: [userMessage("Session B turn")] },
      harnessA.ctx
    );
    harnessB.manager.appendMessage(assistantMessage("final answer"));
    await invoke(harnessA.pi, "agent_settled", { type: "agent_settled" }, harnessA.ctx);

    await waitFor(() => loadLiveQueue(harnessB.sessionId).blocks.length === 1);
    await waitFor(() =>
      loadLiveQueue(harnessB.sessionId).blocks.every((block) => block.status === "complete")
    );
    // B published its own completion while A was still in flight; that
    // publication must not evict A's still-needed capture.
    expect(loadLiveQueue(harnessB.sessionId).blocks[0]?.status).toBe("complete");
    expect(runtime.frozenCaptures.has(blockA)).toBe(true);

    releaseA?.();
    await waitFor(() =>
      loadLiveQueue(harnessA.sessionId).blocks.every((block) => block.status === "complete")
    );
  });
});

describe("redo blocked before its attempt starts", () => {
  it("retries the redo once the blocker clears instead of stranding the intent", async () => {
    let requested = 0;
    const harness = makeHarness({
      stream: {
        streamSimple: () => ({
          result: async () => {
            requested += 1;
            return requested % 2 === 1
              ? assistant([upsertCall(`c${requested}`, `Fact ${requested}`)], "toolUse")
              : assistant([finalizeCall(`f${requested}`)], "toolUse");
          },
        }),
      },
    });
    const config = harness.config;
    registerLiveExtraction({
      pi: harness.pi,
      config,
      client: fakeClient(),
      isReady: () => true,
    });
    await settleRun(harness, "First turn");
    await waitFor(() => loadLiveQueue(harness.sessionId).blocks[0]?.status === "complete");
    const blockId = loadLiveQueue(harness.sessionId).blocks[0]?.block_id as string;
    expect(readLiveSnapshot(harness.sessionId)?.memories.map((m) => m.what)).toEqual(["Fact 1"]);

    // Disabling extraction blocks the redo before its attempt opens.
    config.enabled = false;
    await createLiveExtractRedoSubcommand().handler("", harness.ctx);
    await waitFor(() => harness.notify.mock.calls.length > 0);
    await waitFor(() => loadLiveQueue(harness.sessionId).blocks[0]?.status !== "running");
    let block = loadLiveQueue(harness.sessionId).blocks[0];
    // The pre-attempt blocker leaves the block committed but schedulable: its
    // redo intent is never stranded on a `complete` block.
    expect(block?.status).toBe("reserved");
    expect(block?.redo_pending).toBe("redo");
    expect(block?.committed).toBeDefined();
    expect(readLiveSnapshot(harness.sessionId)?.memories.map((m) => m.what)).toEqual(["Fact 1"]);

    // Once the blocker clears, a retry actually runs the reroll and commits it.
    config.enabled = true;
    await createLiveExtractRetrySubcommand().handler("", harness.ctx);
    await waitFor(() => loadLiveQueue(harness.sessionId).blocks[0]?.status === "complete");
    block = loadLiveQueue(harness.sessionId).blocks[0];
    expect(block?.block_id).toBe(blockId);
    expect(block?.redo_pending).toBeUndefined();
    // The reroll replaced the block (one block, one extracted range) instead of
    // appending a second block.
    expect(loadLiveQueue(harness.sessionId).blocks).toHaveLength(1);
    expect(readLiveStateFile(harness.sessionId).extracted_ranges).toHaveLength(1);
    expect(readLiveStateFile(harness.sessionId).extracted_ranges[0]?.block_id).toBe(blockId);
    getActiveLiveRuntime()?.dispose();
  });
});

describe("redo default target", () => {
  it("re-drives the run that just failed instead of the newest successful block", async () => {
    let requested = 0;
    let failNext = false;
    const harness = makeHarness({
      stream: {
        streamSimple: () => ({
          result: async () => {
            if (failNext) throw new Error("provider exploded");
            requested += 1;
            return requested % 2 === 1
              ? assistant([upsertCall(`c${requested}`, `Fact ${requested}`)], "toolUse")
              : assistant([finalizeCall(`f${requested}`)], "toolUse");
          },
        }),
      },
    });
    registerLiveExtraction({
      pi: harness.pi,
      config: harness.config,
      client: fakeClient(),
      isReady: () => true,
    });

    await settleRun(harness, "First turn");
    await waitFor(() => loadLiveQueue(harness.sessionId).blocks[0]?.status === "complete");
    await settleRun(harness, "Second turn");
    await waitFor(() => loadLiveQueue(harness.sessionId).blocks[1]?.status === "complete");

    // A bare redo takes the newest committed block (#2), and its reroll fails.
    failNext = true;
    await createLiveExtractRedoSubcommand().handler("", harness.ctx);
    await waitFor(() => loadLiveQueue(harness.sessionId).blocks[1]?.status === "failed");
    expect(loadLiveQueue(harness.sessionId).blocks[1]?.redo_pending).toBe("redo");

    // The next bare redo re-drives #2 — the run that just failed — not #1.
    failNext = false;
    const confirm = (
      harness.ctx.ui as unknown as {
        confirm: { mock: { calls: unknown[][] }; mockClear(): void };
      }
    ).confirm;
    confirm.mockClear();
    await createLiveExtractRedoSubcommand().handler("", harness.ctx);
    await waitFor(() => confirm.mock.calls.length > 0);
    expect(String(confirm.mock.calls[0]?.[0])).toContain("Reroll block #2");
    getActiveLiveRuntime()?.dispose();
  });
});

describe("disk-only display recovery", () => {
  it("shows the committed body after a failed redo when only the disk copy exists", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let requested = 0;
    let failNext = false;
    const harness = makeHarness({
      stream: {
        streamSimple: () => ({
          result: async () => {
            if (failNext) throw new Error("provider exploded");
            if (requested === 0) await gate;
            requested += 1;
            return requested % 2 === 1
              ? assistant([upsertCall(`c${requested}`, `Committed fact ${requested}`)], "toolUse")
              : assistant([finalizeCall(`f${requested}`)], "toolUse");
          },
        }),
      },
    });
    // A second session is foreground when A's extraction completes, so the
    // completion is persisted only to local disk (no native append) while the
    // reserved anchor remains native.
    const other = makeHarness();
    registerLiveExtraction({
      pi: harness.pi,
      config: harness.config,
      client: fakeClient(),
      isReady: () => true,
    });
    await settleRun(harness, "Committed turn");
    await waitFor(() => loadLiveQueue(harness.sessionId).blocks[0]?.status === "running");
    const captured = harness.pi as ExtensionAPI & CapturedExtension;
    const anchorData = captured.appendedEntries.find(
      (entry) => entry.customType === LIVE_EXTRACTION_ENTRY_TYPE
    )?.data as LiveDisplayRecord;

    const mutable = harness.ctx as unknown as Record<string, unknown>;
    const ownRegistry = mutable.modelRegistry;
    mutable.sessionManager = other.manager;
    mutable.modelRegistry = (other.ctx as unknown as { modelRegistry: unknown }).modelRegistry;
    release?.();
    await waitFor(() => loadLiveQueue(harness.sessionId).blocks[0]?.status === "complete");
    // No native entry carries the committed body: it exists only on disk.
    const nativeBodies = captured.appendedEntries
      .filter((entry) => entry.customType === LIVE_EXTRACTION_ENTRY_TYPE)
      .map((entry) => (entry.data as LiveDisplayRecord).memories)
      .filter((memories) => memories.length > 0);
    expect(nativeBodies).toEqual([]);
    const shown = loadLiveDisplayRecords(harness.sessionId)[0]?.memories ?? [];
    expect(shown).toHaveLength(1);
    expect(shown[0]).toContain("Committed fact 1");
    expect(shown[0]).toContain("context: conformance context");

    // The user returns to A and starts a redo, which fails.
    mutable.sessionManager = harness.manager;
    mutable.modelRegistry = ownRegistry;
    failNext = true;
    getActiveLiveRuntime()?.requestExtractOne(harness.sessionId, harness.ctx);
    await waitFor(() => loadLiveQueue(harness.sessionId).blocks[0]?.status === "failed");
    expect(loadLiveQueue(harness.sessionId).blocks[0]?.attempt).toBe(2);
    getActiveLiveRuntime()?.dispose();

    // Reload with no native committed entry: only the reserved anchor plus the
    // local disk records, exactly like opening the session in a new process.
    const dir = makeTempDir("live-disk-");
    const manager = SessionManager.create("/test/project", dir);
    const anchorId = manager.appendCustomEntry(LIVE_EXTRACTION_ENTRY_TYPE, anchorData);
    const reloadCtx = {
      sessionManager: manager,
      ui: { notify: mock(() => {}) },
    } as unknown as ExtensionContext;
    const pi = createMockPi();
    registerLiveExtractionRenderers(pi, {
      loadRecords: () => loadLiveDisplayRecords(harness.sessionId),
    });
    await invoke(pi, "session_start", { type: "session_start", reason: "resume" }, reloadCtx);
    const renderer = (
      pi as unknown as {
        entryRenderers: Map<string, (entry: unknown, options: unknown, theme: unknown) => unknown>;
      }
    ).entryRenderers.get(LIVE_EXTRACTION_ENTRY_TYPE);
    if (!renderer) throw new Error("expected the entry renderer");
    const component = renderer(
      manager.getEntry(anchorId),
      { expanded: false },
      {
        fg: (_color: string, value: string) => value,
        bg: (_color: string, value: string) => value,
        bold: (value: string) => value,
        italic: (value: string) => value,
      }
    ) as { render(width: number): readonly string[] } | undefined;
    const rendered = component?.render(80).join("\n") ?? "";
    expect(rendered).toContain("Committed fact 1");
    expect(rendered).toContain("provider exploded");
  });
});

describe("display recovery with native redo records", () => {
  it("keeps the committed body when the failed redo record is also in native history", async () => {
    // The same background-completion scenario, but the failed redo happens with
    // its session foreground, so a bodyless failed record also reaches native
    // history. A reload must still show the committed body.
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let requested = 0;
    let failNext = false;
    const harness = makeHarness({
      stream: {
        streamSimple: () => ({
          result: async () => {
            if (failNext) throw new Error("provider exploded");
            if (requested === 0) await gate;
            requested += 1;
            return requested % 2 === 1
              ? assistant([upsertCall(`c${requested}`, `Committed fact ${requested}`)], "toolUse")
              : assistant([finalizeCall(`f${requested}`)], "toolUse");
          },
        }),
      },
    });
    const other = makeHarness();
    registerLiveExtraction({
      pi: harness.pi,
      config: harness.config,
      client: fakeClient(),
      isReady: () => true,
    });
    await settleRun(harness, "Committed turn");
    await waitFor(() => loadLiveQueue(harness.sessionId).blocks[0]?.status === "running");
    const captured = harness.pi as ExtensionAPI & CapturedExtension;

    // The extraction completes while another session is foreground, so the
    // committed body is only on disk.
    const mutable = harness.ctx as unknown as Record<string, unknown>;
    const ownRegistry = mutable.modelRegistry;
    mutable.sessionManager = other.manager;
    mutable.modelRegistry = (other.ctx as unknown as { modelRegistry: unknown }).modelRegistry;
    release?.();
    await waitFor(() => loadLiveQueue(harness.sessionId).blocks[0]?.status === "complete");
    const shown = loadLiveDisplayRecords(harness.sessionId)[0]?.memories ?? [];
    expect(shown).toHaveLength(1);
    expect(shown[0]).toContain("Committed fact 1");
    expect(shown[0]).toContain("context: conformance context");

    // The redo runs with its own session foreground and fails, appending its
    // bodyless running/failed records to native history.
    mutable.sessionManager = harness.manager;
    mutable.modelRegistry = ownRegistry;
    failNext = true;
    getActiveLiveRuntime()?.requestExtractOne(harness.sessionId, harness.ctx);
    await waitFor(() => loadLiveQueue(harness.sessionId).blocks[0]?.status === "failed");
    getActiveLiveRuntime()?.dispose();
    const nativeRecords = captured.appendedEntries
      .filter((entry) => entry.customType === LIVE_EXTRACTION_ENTRY_TYPE)
      .map((entry) => entry.data as LiveDisplayRecord);
    // The failed reroll is the newest native record. It keeps the committed
    // body, so replaying native history cannot lose it and the saved copy can
    // never tie against an empty one.
    expect(nativeRecords.at(-1)?.status).toBe("failed");
    expect(nativeRecords.at(-1)?.attempt).toBe(2);
    expect(nativeRecords.at(-1)?.memories?.[0]).toContain("Committed fact 1");
    expect(nativeRecords.at(-1)?.memories?.[0]).toContain("context: conformance context");

    // A real reload replays every native record first, then hydrates the saved
    // copies, exactly as the renderer does.
    const dir = makeTempDir("live-native-");
    const manager = SessionManager.create("/test/project", dir);
    for (const record of nativeRecords) {
      manager.appendCustomEntry(LIVE_EXTRACTION_ENTRY_TYPE, record);
    }
    const anchorId = manager
      .getEntries()
      .find((entry) => entry.type === "custom" && entry.customType === LIVE_EXTRACTION_ENTRY_TYPE)
      ?.id as string;
    const reloadCtx = {
      sessionManager: manager,
      ui: { notify: mock(() => {}) },
    } as unknown as ExtensionContext;
    const pi = createMockPi();
    registerLiveExtractionRenderers(pi, {
      loadRecords: () => loadLiveDisplayRecords(harness.sessionId),
    });
    await invoke(pi, "session_start", { type: "session_start", reason: "resume" }, reloadCtx);
    const renderer = (
      pi as unknown as {
        entryRenderers: Map<string, (entry: unknown, options: unknown, theme: unknown) => unknown>;
      }
    ).entryRenderers.get(LIVE_EXTRACTION_ENTRY_TYPE);
    if (!renderer) throw new Error("expected the entry renderer");
    const component = renderer(
      manager.getEntry(anchorId),
      { expanded: false },
      {
        fg: (_color: string, value: string) => value,
        bg: (_color: string, value: string) => value,
        bold: (value: string) => value,
        italic: (value: string) => value,
      }
    ) as { render(width: number): readonly string[] } | undefined;
    const rendered = component?.render(80).join("\n") ?? "";
    expect(rendered).toContain("Committed fact 1");
    expect(rendered).toContain("provider exploded");
  });
});

describe("settled routing capture", () => {
  function extractionStream(): {
    streamSimple: () => { result: () => Promise<AssistantMessage> };
  } {
    let requested = 0;
    return {
      streamSimple: () => ({
        result: async () => {
          requested += 1;
          return requested === 1
            ? assistant([upsertCall("c1", `Fact ${requested}`)], "toolUse")
            : assistant([finalizeCall("f1")], "toolUse");
        },
      }),
    };
  }

  it("persists an observed routing value beside the block at settlement", async () => {
    const harness = makeHarness({ stream: extractionStream() });
    registerLiveExtraction({
      pi: harness.pi,
      config: harness.config,
      client: fakeClient(),
      isReady: () => true,
    });
    const route = "ROUTE-CONFORMANCE-4c9d";
    await settleRun(harness, "Turn with routing", route);
    await waitFor(() => queueBlock(harness.sessionId)?.status === "complete");

    const blockId = queueBlock(harness.sessionId)?.block_id as string;
    // The durable record holds exactly the replayable capture...
    expect(
      JSON.parse(readFileSync(getLiveRoutingRecordPath(harness.sessionId, blockId), "utf8"))
    ).toEqual({
      version: 1,
      conversation_id: route,
      source_session_id: harness.sessionId,
      model: { provider: "faux", id: "faux-model", api: "faux" },
    });
    expect(readLiveRoutingRecord(harness.sessionId, blockId).capture?.value).toBe(route);

    // ...this attempt replayed the RAM capture, and the cache debug says so.
    const run = readFileSync(getLiveAttemptReportPath(harness.sessionId, blockId, 1), "utf8");
    expect(run).toContain("routing_observed=yes");
    expect(run).toContain("routing=present(ram)");
    // Every capture-time gate is visible without exposing the value.
    expect(run).toContain(
      "headers_hook=yes · header_at_hook=yes · header_at_pairing=yes · " +
        "model_at_hook=yes · session_at_hook=yes · paired=yes · session_match=yes · " +
        "model_match=yes"
    );
    // The value never enters the session history.
    expect(JSON.stringify(harness.manager.getEntries())).not.toContain(route);
  });

  it("writes no routing record for a turn that never carried the header", async () => {
    const harness = makeHarness({ stream: extractionStream() });
    registerLiveExtraction({
      pi: harness.pi,
      config: harness.config,
      client: fakeClient(),
      isReady: () => true,
    });
    await settleRun(harness);
    await waitFor(() => queueBlock(harness.sessionId)?.status === "complete");

    const blockId = queueBlock(harness.sessionId)?.block_id as string;
    expect(readLiveRoutingRecord(harness.sessionId, blockId)).toEqual({});
    const run = readFileSync(getLiveAttemptReportPath(harness.sessionId, blockId, 1), "utf8");
    expect(run).toContain("routing_observed=no");
    expect(run).toContain("routing=absent");
    // The hook ran with a model and session, and saw no header to pair.
    expect(run).toContain(
      "headers_hook=yes · header_at_hook=no · header_at_pairing=no · " +
        "model_at_hook=yes · " +
        "session_at_hook=yes · paired=no · session_match=n/a · model_match=n/a"
    );
  });
});
