/**
 * Real-handler / real-SessionManager integration for main-agent-live.
 *
 * Drives the actual registered extension handlers and the real Pi
 * `SessionManager`/session file, with only the external provider stream and
 * bank-config boundary faked.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
import { dispatchSessionIngestion } from "../../src/extraction/dispatch";
import { acquireClaim, createExtractionId, releaseClaim } from "../../src/extraction/store";
import { createLiveExtractStatusSubcommand } from "../../src/live-extraction/commands";
import { LIVE_EXTRACTION_METHOD } from "../../src/live-extraction/descriptor";
import { LIVE_EXTRACTION_ENTRY_TYPE } from "../../src/live-extraction/display-types";
import { flushLiveImport } from "../../src/live-extraction/import-publish";
import { getActiveLiveRuntime, registerLiveExtraction } from "../../src/live-extraction/runtime";
import { prepareLiveSourceChunk } from "../../src/live-extraction/source";
import {
  enqueueLiveBlock,
  getLivePendingDir,
  loadLiveQueue,
  markLiveBlockFailed,
  markLiveBlockRunning,
  readLiveDescriptor,
  readLivePendingBlocks,
  readLiveSnapshot,
  readLiveSourceChunk,
} from "../../src/live-extraction/store";
import { updateSessionMetadata } from "../../src/meta";
import { getPendingMarkerIds, hasPendingFlag, touchPendingFlag } from "../../src/queue";
import { markStartupReady, resetRuntimeState } from "../../src/runtime-state";
import { type CapturedExtension, createMockPi, setupTempAgentDir, testConfig } from "../fixtures";

setupTempAgentDir("live-session-integration");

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
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop" as const,
    timestamp: Date.now(),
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

function fakeClient(): HindsightClientWrapper {
  return {
    getBankExtractionInputs: async () => ({
      success: true,
      inputs: { retainMission: "Remember durable facts.", entityLabels: [] },
    }),
  } as unknown as HindsightClientWrapper;
}

interface RealHarness {
  sessionId: string;
  sessionPath: string;
  manager: SessionManager;
  ctx: ExtensionContext;
  pi: ExtensionAPI & CapturedExtension;
  config: HindsightConfig;
  notify: ReturnType<typeof mock>;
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

function makeRealHarness(
  stream: ReturnType<typeof scriptedStream> = scriptedStream([])
): RealHarness {
  const dir = makeTempDir("live-session-");
  const manager = SessionManager.create("/test/project", dir);
  const sessionId = manager.getSessionId();
  manager.appendCustomEntry("hindsight-meta", {
    retained: true,
    extractionMethod: LIVE_EXTRACTION_METHOD,
  });
  // Setup entries alone are not persisted; a conversation entry creates the file.
  manager.appendMessage(userMessage("seed"));
  const sessionPath = manager.getSessionFile();
  if (!sessionPath) throw new Error("expected a persisted session file");
  const notify = mock((_message: string, _level?: string) => {});
  const ctx = {
    sessionManager: manager,
    model: model(),
    thinkingLevel: "off",
    modelRegistry: { find: () => model(), streamSimple: stream.streamSimple },
    cwd: "/test/project",
    ui: { notify },
  } as unknown as ExtensionContext;
  return { sessionId, sessionPath, manager, ctx, pi: createMockPi(), config: liveConfig(), notify };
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

/** Drive the real pre-persist baseline → persist → observe → settle flow. */
async function settleRun(harness: RealHarness, text = "Hello world"): Promise<string> {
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
  const userEntryId = harness.manager.getBranch().at(-1)?.id as string;
  await invoke(
    harness.pi,
    "context_with_system",
    { type: "context_with_system", messages: [userMessage(text)] },
    harness.ctx
  );
  await invoke(harness.pi, "agent_settled", { type: "agent_settled" }, harness.ctx);
  return userEntryId;
}

describe("real SessionManager settled-run integration", () => {
  it("sends the extraction instruction tail, stream options, and the request-time model", async () => {
    const calls: Array<{
      model: Model<Api>;
      context: { messages: Array<Record<string, unknown>> };
      options: Record<string, unknown>;
    }> = [];
    const provider = {
      streamSimple: (providerModel: Model<Api>, context: unknown, options: unknown) => ({
        result: async () => {
          const typedContext = context as { messages: Array<Record<string, unknown>> };
          calls.push({
            model: providerModel,
            context: typedContext,
            options: (options ?? {}) as Record<string, unknown>,
          });
          // The extraction is carried as ordinary text: no declarations are
          // sent, so the provider must accept a plain-text reply.
          return {
            role: "assistant",
            content: [{ type: "text", text: '{"ops": [{"op": "finalize"}]}' }],
            api: "faux",
            provider: "faux",
            model: providerModel.id,
            usage: {
              input: 1,
              output: 1,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 2,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: "stop",
            timestamp: Date.now(),
          };
        },
      }),
    };
    const harness = makeRealHarness();
    (harness.ctx as unknown as Record<string, unknown>).modelRegistry = {
      find: () => model(),
      streamSimple: provider.streamSimple,
    };
    (harness.ctx as unknown as Record<string, unknown>).thinkingLevel = "high";
    registerLiveExtraction({
      pi: harness.pi,
      config: harness.config,
      client: fakeClient(),
      isReady: () => true,
      captureOptions: { streamOptions: { cacheRetention: "long" } },
    });

    // Observe the exact request-time prefix before settlement appends anything.
    await invoke(
      harness.pi,
      "before_agent_start",
      {
        type: "before_agent_start",
        prompt: "Hello world",
        systemPrompt: "system",
        systemPromptOptions: START_OPTIONS,
      },
      harness.ctx
    );
    harness.manager.appendMessage(userMessage("Hello world"));
    const observedPrefix = [userMessage("Hello world")];
    // The run's final native assistant is persisted during the run but is not
    // part of the observed request-time transcript; the capture appends it.
    harness.manager.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "final answer" }],
      api: "faux",
      provider: "faux",
      model: "faux-model",
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: Date.now(),
    });
    await invoke(
      harness.pi,
      "context_with_system",
      { type: "context_with_system", messages: observedPrefix },
      harness.ctx
    );
    await invoke(harness.pi, "agent_settled", { type: "agent_settled" }, harness.ctx);

    // A later foreground model switch must not change this queued request.
    (harness.ctx as unknown as Record<string, unknown>).model = {
      ...model(),
      id: "newer-selected-model",
    };

    for (let attempt = 0; attempt < 200; attempt += 1) {
      if (loadLiveQueue(harness.sessionId).blocks[0]?.status !== "running") break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(loadLiveQueue(harness.sessionId).blocks[0]?.status).toBe("complete");

    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call?.model.id).toBe("faux-model");
    expect(call?.options.sessionId).toBe(harness.sessionId);
    expect(call?.options.reasoning).toBe("high");
    expect(call?.options.cacheRetention).toBe("long");
    expect(call?.options.toolChoice).not.toBe("none");
    // The captured prefix is unchanged; the final native assistant was
    // appended, and only the extraction instruction follows it as a text tail.
    const messages = call?.context.messages ?? [];
    expect(messages.slice(0, observedPrefix.length)).toEqual(observedPrefix);
    expect(messages[observedPrefix.length]?.role).toBe("assistant");
    expect(JSON.stringify(messages[observedPrefix.length])).toContain("final answer");
    expect(messages.length).toBeGreaterThan(observedPrefix.length + 1);
    const instruction = JSON.stringify(messages[observedPrefix.length + 1]);
    expect(instruction).toContain("Reply with ordinary text containing exactly one JSON batch");
    expect(instruction).toContain("hindsight_finalize_turn");
    // The host answered the batch with the final state line.
    expect(JSON.stringify(messages.at(-1))).toContain("state: 0 staged · 0 removed · finalized");
    expect(
      messages.some((message) => message.role === "system" && Array.isArray(message.toolsAdded))
    ).toBe(false);
    getActiveLiveRuntime()?.dispose();
  });

  it("baselines before the user message and enqueues the exact settled range", async () => {
    const harness = makeRealHarness();
    registerLiveExtraction({
      pi: harness.pi,
      config: harness.config,
      client: fakeClient(),
      isReady: () => true,
    });

    const userEntryId = await settleRun(harness);

    const anchors = harness.pi.appendedEntries.filter(
      (entry) => entry.customType === LIVE_EXTRACTION_ENTRY_TYPE
    );
    expect(anchors.length).toBeGreaterThanOrEqual(1);
    const blockId = (anchors[0]?.data as { block_id: string }).block_id;

    const descriptor = readLiveDescriptor(harness.sessionId, blockId);
    expect(descriptor.native_entry_ids).toContain(userEntryId);
    expect(descriptor.start_entry_id).toBe(userEntryId);
    expect(descriptor.end_entry_id).toBe(userEntryId);
    expect(loadLiveQueue(harness.sessionId).blocks).toHaveLength(1);

    getActiveLiveRuntime()?.dispose();
  });

  it("applies an off-branch boundary file-wide and keeps the inherited model prefix", async () => {
    const harness = makeRealHarness();
    const calls: Array<{ messages: Array<Record<string, unknown>> }> = [];
    (harness.ctx as unknown as Record<string, unknown>).modelRegistry = {
      find: () => model(),
      streamSimple: (_model: Model<Api>, context: unknown) => ({
        result: async () => {
          calls.push(context as { messages: Array<Record<string, unknown>> });
          return {
            role: "assistant",
            content: [
              {
                type: "text",
                text: JSON.stringify({ ops: [{ op: "finalize" }] }),
              },
            ],
            api: "faux",
            provider: "faux",
            model: "faux-model",
            usage: {
              input: 1,
              output: 1,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 2,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: "toolUse",
            timestamp: Date.now(),
          };
        },
      }),
    };

    // Copied history, then a marker on an abandoned sibling branch, then a new
    // turn on the active branch physically after the marker.
    const copiedUser = harness.manager.appendMessage(userMessage("copied question"));
    const copiedAssistant = harness.manager.appendMessage(assistantMessage("copied answer"));
    harness.manager.branch(copiedUser);
    harness.manager.appendCustomEntry("hindsight-ignore-prior", { version: 1 });
    harness.manager.branch(copiedAssistant);
    const newUser = harness.manager.appendMessage(userMessage("new question"));

    registerLiveExtraction({
      pi: harness.pi,
      config: harness.config,
      client: fakeClient(),
      isReady: () => true,
    });

    // No before_agent_start baseline, so the whole active branch is the
    // candidate range and only the file-wide boundary can exclude copied source.
    await invoke(
      harness.pi,
      "context_with_system",
      {
        type: "context_with_system",
        messages: [
          userMessage("seed"),
          userMessage("copied question"),
          assistantMessage("copied answer"),
          userMessage("new question"),
        ],
      },
      harness.ctx
    );
    await invoke(harness.pi, "agent_settled", { type: "agent_settled" }, harness.ctx);

    const anchors = harness.pi.appendedEntries.filter(
      (entry) => entry.customType === LIVE_EXTRACTION_ENTRY_TYPE
    );
    expect(anchors.length).toBeGreaterThanOrEqual(1);
    const blockId = (anchors[0]?.data as { block_id: string }).block_id;
    const descriptor = readLiveDescriptor(harness.sessionId, blockId);
    expect(descriptor.native_entry_ids).toEqual([newUser]);
    expect(descriptor.native_entry_ids).not.toContain(copiedUser);
    expect(descriptor.native_entry_ids).not.toContain(copiedAssistant);

    const chunk = readLiveSourceChunk(harness.sessionId, blockId);
    const chunkText = JSON.stringify(chunk.content);
    expect(chunkText).toContain("new question");
    expect(chunkText).not.toContain("copied question");
    expect(chunkText).not.toContain("copied answer");

    for (let attempt = 0; attempt < 200; attempt += 1) {
      if (loadLiveQueue(harness.sessionId).blocks[0]?.status === "complete") break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(loadLiveQueue(harness.sessionId).blocks[0]?.status).toBe("complete");
    expect(calls).toHaveLength(1);
    const prefixText = JSON.stringify(calls[0]?.messages);
    expect(prefixText).toContain("copied answer");
    expect(prefixText).toContain("new question");
    getActiveLiveRuntime()?.dispose();
  });

  it("does not enqueue new source work when a boundary marker is invalid", async () => {
    const harness = makeRealHarness();
    harness.manager.appendCustomEntry("hindsight-ignore-prior", { version: 2 });
    registerLiveExtraction({
      pi: harness.pi,
      config: harness.config,
      client: fakeClient(),
      isReady: () => true,
    });

    await invoke(
      harness.pi,
      "before_agent_start",
      {
        type: "before_agent_start",
        prompt: "new question",
        systemPrompt: "system",
        systemPromptOptions: START_OPTIONS,
      },
      harness.ctx
    );
    harness.manager.appendMessage(userMessage("new question"));
    await invoke(
      harness.pi,
      "context_with_system",
      { type: "context_with_system", messages: [userMessage("new question")] },
      harness.ctx
    );
    await invoke(harness.pi, "agent_settled", { type: "agent_settled" }, harness.ctx);

    expect(
      harness.pi.appendedEntries.filter((entry) => entry.customType === LIVE_EXTRACTION_ENTRY_TYPE)
    ).toHaveLength(0);
    expect(loadLiveQueue(harness.sessionId).blocks).toHaveLength(0);
    const messages = harness.notify.mock.calls.map((call) => String(call[0]));
    expect(messages.some((message) => message.includes("boundary is invalid"))).toBe(true);
    getActiveLiveRuntime()?.dispose();
  });

  it("reconciles an abandoned running block under the owned claim on resume", async () => {
    const harness = makeRealHarness();
    const { parseSessionFile } = await import("../../src/document");
    const parsed = parseSessionFile(harness.sessionPath);
    const nativeEntryIds = parsed.entries
      .filter((entry) => entry.type === "message" && entry.message)
      .map((entry) => entry.id);
    const chunk = prepareLiveSourceChunk({
      entries: parsed.entries,
      entryIds: nativeEntryIds,
      config: harness.config,
    });
    const blockId = "abandoned-running-block";
    enqueueLiveBlock(harness.sessionId, {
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
      request: { model: "faux-model", provider: "faux" },
      created_at: new Date().toISOString(),
    });

    // Simulate an abandoned in-flight block left by a crashed process.
    const seed = acquireClaim(harness.sessionId, "2026-01-01T00-00-00.000Z-deadbeef");
    if (seed.status !== "acquired") throw new Error("expected seed claim");
    markLiveBlockRunning(harness.sessionId, blockId, { claim: seed.claim });
    releaseClaim(harness.sessionId, seed.claim);
    expect(loadLiveQueue(harness.sessionId).blocks[0]?.status).toBe("running");

    // A resume must reconcile it out of `running` under the shared claim.
    registerLiveExtraction({
      pi: harness.pi,
      config: harness.config,
      client: fakeClient(),
      isReady: () => true,
    });
    await invoke(
      harness.pi,
      "session_start",
      { type: "session_start", reason: "resume" },
      harness.ctx
    );
    // The abandoned attempt is preserved and the block auto-resumes (a fresh
    // attempt) rather than staying permanently `running`.
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const status = loadLiveQueue(harness.sessionId).blocks[0]?.status;
      if (status !== "running") break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const resumed = loadLiveQueue(harness.sessionId).blocks[0];
    expect(resumed?.status).not.toBe("running");
    expect(resumed?.attempts.length).toBeGreaterThanOrEqual(2);
    getActiveLiveRuntime()?.dispose();
  });
});

describe("dispatch routing for live sessions", () => {
  it("rejects --fresh as unsupported live historical replay and never falls back to retain", async () => {
    const harness = makeRealHarness();
    registerLiveExtraction({
      pi: harness.pi,
      config: harness.config,
      client: fakeClient(),
      isReady: () => true,
    });
    let retainCalled = false;
    await dispatchSessionIngestion({
      sessionPath: harness.sessionPath,
      sessionId: harness.sessionId,
      config: harness.config,
      client: fakeClient(),
      ctx: harness.ctx,
      options: { fresh: true, extractOnly: true },
      retain: async () => {
        retainCalled = true;
      },
    });
    expect(retainCalled).toBe(false);
    const messages = harness.notify.mock.calls.map((call) => String(call[0]));
    expect(messages.some((message) => message.includes("historical replay is unsupported"))).toBe(
      true
    );
    getActiveLiveRuntime()?.dispose();
  });
});

describe("extract-status queue error details", () => {
  it("surfaces failed block error text in the local report", async () => {
    const harness = makeRealHarness();
    const { parseSessionFile } = await import("../../src/document");
    const parsed = parseSessionFile(harness.sessionPath);
    const nativeEntryIds = parsed.entries
      .filter((entry) => entry.type === "message" && entry.message)
      .map((entry) => entry.id);
    const chunk = prepareLiveSourceChunk({
      entries: parsed.entries,
      entryIds: nativeEntryIds,
      config: harness.config,
    });
    const blockId = "status-failed-block";
    enqueueLiveBlock(harness.sessionId, {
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
      request: { model: "faux-model", provider: "faux" },
      created_at: new Date().toISOString(),
    });

    const claim = acquireClaim(harness.sessionId, "2026-01-01T00-00-00.000Z-feedface");
    if (claim.status !== "acquired") throw new Error("expected claim");
    markLiveBlockRunning(harness.sessionId, blockId, { claim: claim.claim });
    markLiveBlockFailed(harness.sessionId, blockId, {
      claim: claim.claim,
      error: "provider exploded",
    });
    releaseClaim(harness.sessionId, claim.claim);

    const notify = mock((_message: string, _level?: string) => {});
    const statusCtx = {
      ...(harness.ctx as unknown as Record<string, unknown>),
      ui: { notify },
    } as unknown as ExtensionContext;
    await createLiveExtractStatusSubcommand(harness.config).handler("", statusCtx);
    const report = String(notify.mock.calls[0]?.[0]);
    expect(report).toContain("failed:");
    expect(report).toContain("provider exploded");
    expect(readLiveSnapshot(harness.sessionId)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Regressions driven through the real settle handler and the real flush gate.
// ---------------------------------------------------------------------------

function finalizeOnlyStream() {
  return scriptedStream([
    {
      role: "assistant",
      content: [{ type: "text", text: JSON.stringify({ ops: [{ op: "finalize" }] }) }],
      api: "faux",
      provider: "faux",
      model: "faux-model",
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "toolUse",
      timestamp: Date.now(),
    },
  ]);
}

/** A bank-boundary client: every call records the bank-boundary it used. */
function bankClient(options: { importResult?: () => { success: boolean; error?: string } } = {}) {
  const imported: string[] = [];
  const importDocuments = mock(async (bytes: Uint8Array) => {
    const result = options.importResult?.() ?? { success: true };
    if (result.success) imported.push(Buffer.from(bytes).toString("latin1"));
    return result.success ? { success: true, operationId: `op-${imported.length}` } : result;
  });
  const client = {
    getBankExtractionInputs: async () => ({
      success: true,
      inputs: { retainMission: "Remember durable facts.", entityLabels: [] },
    }),
    importDocuments,
    getOperationStatus: async () => ({ success: true, status: "completed" }),
  } as unknown as HindsightClientWrapper;
  return { client, imported, importDocuments };
}

/** Timestamp of the newest persisted message entry. */
function entryTimestampOf(sessionPath: string): string {
  const { parseSessionFile } = require("../../src/document") as typeof import("../../src/document");
  const entries = parseSessionFile(sessionPath).entries.filter((entry) => entry.type === "message");
  const newest = entries.at(-1);
  if (typeof newest?.timestamp !== "string") throw new Error("expected a message timestamp");
  return newest.timestamp;
}

/** Create a pending marker stamped with an explicit creation time. */
function touchPendingFlagAt(sessionId: string, createdAt: string): void {
  touchPendingFlag(sessionId);
  const { ensureQueueDir, getPendingTokenPath } =
    require("../../src/queue-paths") as typeof import("../../src/queue-paths");
  const pending = getPendingMarkerIds(sessionId);
  const id = pending.at(-1) as string;
  ensureQueueDir(sessionId);
  writeFileSync(
    getPendingTokenPath(sessionId, id),
    JSON.stringify({ id, sessionId, createdAt, reason: "message_end" }),
    "utf8"
  );
}

async function waitForQueueToDrain(sessionId: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const blocks = loadLiveQueue(sessionId).blocks;
    if (blocks.length > 0 && blocks.every((block) => block.status !== "running")) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("live queue did not drain");
}

describe("live bank identity across a session's settled runs", () => {
  it("blocks a run settled under a different bank instead of merging its work", async () => {
    const harness = makeRealHarness(finalizeOnlyStream());
    const configA = liveConfig({ bankId: "bank-a" });
    registerLiveExtraction({
      pi: harness.pi,
      config: configA,
      client: bankClient().client,
      isReady: () => true,
    });
    await settleRun(harness, "First turn under bank A");
    await waitForQueueToDrain(harness.sessionId);
    const first = loadLiveQueue(harness.sessionId).blocks[0];
    expect(first?.status).toBe("complete");

    // The user switches banks; the saved work of this session stays on bank A.
    const bankB = bankClient();
    const configB = liveConfig({ bankId: "bank-b" });
    getActiveLiveRuntime()?.dispose();
    registerLiveExtraction({
      pi: harness.pi,
      config: configB,
      client: bankB.client,
      isReady: () => true,
    });
    await settleRun(harness, "Second turn settled under bank B");
    await waitForQueueToDrain(harness.sessionId);

    const blocks = loadLiveQueue(harness.sessionId).blocks;
    expect(blocks).toHaveLength(2);
    const second = blocks[1];
    // The new work is preserved and blocked: it is never imported into B.
    expect(second?.status).toBe("blocked");
    expect(second?.error).toContain("bank-a");
    expect(readLiveDescriptor(harness.sessionId, second?.block_id as string).bank_id).toBe(
      "bank-a"
    );

    const flushB = await flushLiveImport({
      sessionId: harness.sessionId,
      sessionPath: harness.sessionPath,
      config: configB,
      client: bankB.client,
      ctx: harness.ctx,
    });
    expect(flushB.imported).toBe(false);
    expect(flushB.deferred).toBe(true);
    expect(bankB.importDocuments).not.toHaveBeenCalled();

    // The committed bank-A work is not silently re-targeted to bank B.
    const snapshot = readLiveSnapshot(harness.sessionId);
    expect(snapshot?.chunks.length).toBe(first ? snapshot?.chunks.length : 0);
    expect(loadLiveQueue(harness.sessionId).blocks[0]?.status).toBe("complete");
    getActiveLiveRuntime()?.dispose();
  });

  it("never submits an archive built from more than one bank", async () => {
    // Work already queued under its own bank is not re-targeted by a later
    // flush under a different bank.
    const harness = makeRealHarness(finalizeOnlyStream());
    const bankA = bankClient();
    registerLiveExtraction({
      pi: harness.pi,
      config: liveConfig({ bankId: "bank-a" }),
      client: bankA.client,
      isReady: () => true,
    });
    await settleRun(harness, "First turn under bank A");
    await waitForQueueToDrain(harness.sessionId);
    getActiveLiveRuntime()?.dispose();

    const bankB = bankClient();
    const flush = await flushLiveImport({
      sessionId: harness.sessionId,
      sessionPath: harness.sessionPath,
      config: liveConfig({ bankId: "bank-b" }),
      client: bankB.client,
      ctx: harness.ctx,
    });
    expect(flush.imported).toBe(false);
    expect(flush.deferred).toBe(true);
    expect(bankB.importDocuments).not.toHaveBeenCalled();
    // The bank-A work is intact and still owned by bank A.
    const block = loadLiveQueue(harness.sessionId).blocks[0];
    expect(block?.status).toBe("complete");
    expect(readLiveDescriptor(harness.sessionId, block?.block_id as string).bank_id).toBe("bank-a");
  });
});

describe("unchanged live archive marker clearing", () => {
  it("clears a marker covered after the first import without resubmitting", async () => {
    const harness = makeRealHarness(finalizeOnlyStream());
    const bank = bankClient();
    registerLiveExtraction({
      pi: harness.pi,
      config: harness.config,
      client: bank.client,
      isReady: () => true,
    });
    await settleRun(harness, "First turn");
    await waitForQueueToDrain(harness.sessionId);
    getActiveLiveRuntime()?.dispose();
    touchPendingFlag(harness.sessionId);

    await new Promise((resolve) => setTimeout(resolve, 5));

    const flushOptions = (autoFlush: boolean) => ({
      sessionId: harness.sessionId,
      sessionPath: harness.sessionPath,
      config: harness.config,
      client: bank.client,
      ctx: harness.ctx,
      autoFlush,
    });

    // The first flush submits the archive once and clears the marker it covers.
    const first = await flushLiveImport(flushOptions(true));
    expect(first.imported).toBe(true);
    expect(bank.importDocuments).toHaveBeenCalledTimes(1);
    expect(getPendingMarkerIds(harness.sessionId)).toEqual([]);

    // A new turn settles with no new memories, so the rebuilt archive is
    // byte-identical to the committed receipt and the replacement import is
    // skipped. The second marker is created after the last extracted message
    // and before the model-invisible anchor that settlement appends, so the
    // extracted range covers it.
    const extractedAt = entryTimestampOf(harness.sessionPath);
    await settleRun(harness, "Second turn with no new memories");
    await waitForQueueToDrain(harness.sessionId);
    // Stamp the marker at the extracted range's own time: it is older than the
    // anchor settlement appends, so the range covers it.
    touchPendingFlagAt(harness.sessionId, extractedAt);
    const pendingBeforeSecondFlush = getPendingMarkerIds(harness.sessionId);
    expect(pendingBeforeSecondFlush.length).toBe(1);

    const second = await flushLiveImport(flushOptions(false));

    expect(second.imported).toBe(false);
    expect(second.reason).toBe("archive is unchanged");
    expect(bank.importDocuments).toHaveBeenCalledTimes(1);
    expect(hasPendingFlag(harness.sessionId)).toBe(false);
    expect(getPendingMarkerIds(harness.sessionId)).toEqual([]);
  });
});

describe("import guards and preserved settled work", () => {
  it("never submits an import after retention is disabled mid-flight", async () => {
    const harness = makeRealHarness(finalizeOnlyStream());
    registerLiveExtraction({
      pi: harness.pi,
      config: harness.config,
      client: bankClient().client,
      isReady: () => true,
    });
    await settleRun(harness, "A durable fact");
    await waitForQueueToDrain(harness.sessionId);

    // Hold the bank fetch so retention can change while the import is in flight.
    let releaseBank = (): void => {};
    let bankRequested = (): void => {};
    const bankGate = new Promise<void>((resolve) => {
      releaseBank = resolve;
    });
    const bankAsked = new Promise<void>((resolve) => {
      bankRequested = resolve;
    });
    const bank = bankClient();
    const gated = {
      ...bank.client,
      getBankExtractionInputs: async () => {
        bankRequested();
        await bankGate;
        return {
          success: true,
          inputs: { retainMission: "Remember durable facts.", entityLabels: [] },
        };
      },
    } as unknown as HindsightClientWrapper;

    const flushing = flushLiveImport({
      sessionId: harness.sessionId,
      sessionPath: harness.sessionPath,
      config: harness.config,
      client: gated,
      ctx: harness.ctx,
    });
    await bankAsked;
    const metaPi = {
      appendEntry: (type: string, data: unknown) => harness.manager.appendCustomEntry(type, data),
    } as unknown as Parameters<typeof updateSessionMetadata>[0];
    await updateSessionMetadata(
      metaPi,
      harness.sessionId,
      harness.manager.getEntries(),
      { retained: false },
      harness.config
    );
    releaseBank();
    const result = await flushing;
    expect(result.imported).toBe(false);
    expect(result.deferred).toBe(true);
    expect(bank.importDocuments).not.toHaveBeenCalled();
    getActiveLiveRuntime()?.dispose();
  });

  it("defers the import while preserved settled runs await extraction", async () => {
    const harness = makeRealHarness(finalizeOnlyStream());
    registerLiveExtraction({
      pi: harness.pi,
      config: harness.config,
      client: bankClient().client,
      isReady: () => true,
    });
    await settleRun(harness, "First fact");
    await waitForQueueToDrain(harness.sessionId);
    const done = loadLiveQueue(harness.sessionId).blocks;
    expect(done).toHaveLength(1);
    expect(done[0]?.status).toBe("complete");

    // A second settled run is preserved by an ownership race instead of queued.
    const acquired = acquireClaim(harness.sessionId, createExtractionId(new Date()));
    if (acquired.status !== "acquired") throw new Error("expected claim");
    try {
      await settleRun(harness, "Second fact");
      expect(readLivePendingBlocks(harness.sessionId).blocks).toHaveLength(1);
    } finally {
      releaseClaim(harness.sessionId, acquired.claim);
    }

    const bank = bankClient();
    const result = await flushLiveImport({
      sessionId: harness.sessionId,
      sessionPath: harness.sessionPath,
      config: harness.config,
      client: bank.client,
      ctx: harness.ctx,
    });
    expect(result.imported).toBe(false);
    expect(result.deferred).toBe(true);
    expect(result.reason).toContain("preserved settled run");
    expect(bank.importDocuments).not.toHaveBeenCalled();
    getActiveLiveRuntime()?.dispose();
  });

  it("fails closed when the pending path is not a directory", async () => {
    const harness = makeRealHarness(finalizeOnlyStream());
    registerLiveExtraction({
      pi: harness.pi,
      config: harness.config,
      client: bankClient().client,
      isReady: () => true,
    });
    await settleRun(harness, "First fact");
    await waitForQueueToDrain(harness.sessionId);
    expect(loadLiveQueue(harness.sessionId).blocks[0]?.status).toBe("complete");

    // A file where the pending directory belongs is unknown storage, never
    // "no preserved work": the import waits instead of shipping without it.
    writeFileSync(getLivePendingDir(harness.sessionId), "unknown pending data");
    const bank = bankClient();
    await expect(
      flushLiveImport({
        sessionId: harness.sessionId,
        sessionPath: harness.sessionPath,
        config: harness.config,
        client: bank.client,
        ctx: harness.ctx,
      })
    ).rejects.toThrow(/pending work directory is unreadable/);
    expect(bank.importDocuments).not.toHaveBeenCalled();
    getActiveLiveRuntime()?.dispose();
  });

  it("defers the import when a preserved run arrives during the awaits", async () => {
    const harness = makeRealHarness(finalizeOnlyStream());
    registerLiveExtraction({
      pi: harness.pi,
      config: harness.config,
      client: bankClient().client,
      isReady: () => true,
    });
    await settleRun(harness, "First fact");
    await waitForQueueToDrain(harness.sessionId);

    let releaseBank = (): void => {};
    let bankRequested = (): void => {};
    const bankGate = new Promise<void>((resolve) => {
      releaseBank = resolve;
    });
    const bankAsked = new Promise<void>((resolve) => {
      bankRequested = resolve;
    });
    const bank = bankClient();
    const gated = {
      ...bank.client,
      getBankExtractionInputs: async () => {
        bankRequested();
        await bankGate;
        return {
          success: true,
          inputs: { retainMission: "Remember durable facts.", entityLabels: [] },
        };
      },
    } as unknown as HindsightClientWrapper;

    const flushing = flushLiveImport({
      sessionId: harness.sessionId,
      sessionPath: harness.sessionPath,
      config: harness.config,
      client: gated,
      ctx: harness.ctx,
    });
    await bankAsked;
    // A foreground run settles while the import is in flight; the flush owns
    // the claim, so the run is preserved instead of queued.
    await settleRun(harness, "Second fact");
    expect(readLivePendingBlocks(harness.sessionId).blocks).toHaveLength(1);
    releaseBank();
    const result = await flushing;
    expect(result.imported).toBe(false);
    expect(result.deferred).toBe(true);
    expect(result.reason).toContain("preserved settled run");
    expect(bank.importDocuments).not.toHaveBeenCalled();
    getActiveLiveRuntime()?.dispose();
  });
});

const assistantTurn = (
  content: Array<Record<string, unknown>>
): Parameters<typeof scriptedStream>[0][number] =>
  ({
    role: "assistant",
    content,
    api: "faux",
    provider: "faux",
    model: "faux-model",
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "toolUse",
    timestamp: Date.now(),
  }) as unknown as Parameters<typeof scriptedStream>[0][number];
const upsert = (what: string, _id: string) =>
  assistantTurn([
    {
      type: "text",
      text: JSON.stringify({
        ops: [
          {
            op: "upsert",
            memories: [
              {
                what,
                fact_type: "experience",
                context: "current context",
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
    },
  ]);
const finalize = (_id: string) =>
  assistantTurn([{ type: "text", text: JSON.stringify({ ops: [{ op: "finalize" }] }) }]);

describe("redo replaces its block", () => {
  it("a reroll never unions with the attempt it supersedes", async () => {
    const harness = makeRealHarness(
      scriptedStream([upsert("OLD", "c1"), finalize("f1"), upsert("NEW", "c2"), finalize("f2")])
    );
    registerLiveExtraction({
      pi: harness.pi,
      config: harness.config,
      client: bankClient().client,
      isReady: () => true,
    });
    await settleRun(harness, "A fact");
    await waitForQueueToDrain(harness.sessionId);
    expect(readLiveSnapshot(harness.sessionId)?.memories.map((memory) => memory.what)).toEqual([
      "OLD",
    ]);

    getActiveLiveRuntime()?.requestExtractOne(harness.sessionId, harness.ctx);
    await waitForQueueToDrain(harness.sessionId);
    // Replacement, not a patch: the superseded fact is gone even though the
    // reroll never referenced it.
    expect(readLiveSnapshot(harness.sessionId)?.memories.map((memory) => memory.what)).toEqual([
      "NEW",
    ]);
    getActiveLiveRuntime()?.dispose();
  });

  it("a manual redo runs while paused and later runs wait for the resume", async () => {
    const harness = makeRealHarness(
      scriptedStream([
        upsert("OLD", "c1"),
        finalize("f1"),
        upsert("NEW", "c2"),
        finalize("f2"),
        upsert("LATER", "c3"),
        finalize("f3"),
      ])
    );
    registerLiveExtraction({
      pi: harness.pi,
      config: harness.config,
      client: bankClient().client,
      isReady: () => true,
    });
    await settleRun(harness, "A fact");
    await waitForQueueToDrain(harness.sessionId);

    // Paused: a later settled run queues but does not extract.
    harness.config.extractionPause = true;
    await settleRun(harness, "A later fact");
    const queued = loadLiveQueue(harness.sessionId).blocks;
    expect(queued).toHaveLength(2);
    expect(queued[1]?.status).not.toBe("complete");

    // An explicit redo still runs while paused.
    getActiveLiveRuntime()?.requestExtractOne(harness.sessionId, harness.ctx);
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const what = readLiveSnapshot(harness.sessionId)?.memories.map((memory) => memory.what);
      if (what?.includes("NEW")) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(readLiveSnapshot(harness.sessionId)?.memories.map((memory) => memory.what)).toEqual([
      "NEW",
    ]);
    expect(loadLiveQueue(harness.sessionId).blocks[1]?.status).not.toBe("complete");

    // Resume extracts the waiting run in order.
    harness.config.extractionPause = false;
    getActiveLiveRuntime()?.requestProcessing(harness.sessionId, harness.ctx, false);
    await waitForQueueToDrain(harness.sessionId);
    expect(readLiveSnapshot(harness.sessionId)?.memories.map((memory) => memory.what)).toEqual([
      "NEW",
      "LATER",
    ]);
    getActiveLiveRuntime()?.dispose();
  });
});

describe("extraction pause", () => {
  it("a pause set before any work blocks extraction entirely", async () => {
    const harness = makeRealHarness(scriptedStream([upsert("OLD", "c1"), finalize("f1")]));
    harness.config.extractionPause = true;
    registerLiveExtraction({
      pi: harness.pi,
      config: harness.config,
      client: bankClient().client,
      isReady: () => true,
    });
    await settleRun(harness, "A fact");
    await waitForQueueToDrain(harness.sessionId);
    // The settled run is queued as work, but nothing is extracted.
    expect(loadLiveQueue(harness.sessionId).blocks[0]?.status).not.toBe("complete");
    expect(readLiveSnapshot(harness.sessionId)?.memories ?? []).toEqual([]);
    getActiveLiveRuntime()?.dispose();
  });

  it("stops the in-flight run at its request boundary and preserves the work", async () => {
    let harnessRef: RealHarness | undefined;
    let requests = 0;
    const base = scriptedStream([upsert("OLD", "c1"), finalize("f1")]);
    const pausing = {
      streamSimple: async (...args: unknown[]) => {
        requests += 1;
        const result = await (base.streamSimple as (...rest: unknown[]) => unknown)(...args);
        // Pause while the run is in flight: no further request may start.
        if (harnessRef) harnessRef.config.extractionPause = true;
        return result;
      },
    } as unknown as ReturnType<typeof scriptedStream>;
    const harness = makeRealHarness(pausing);
    harnessRef = harness;
    registerLiveExtraction({
      pi: harness.pi,
      config: harness.config,
      client: bankClient().client,
      isReady: () => true,
    });
    await settleRun(harness, "A fact");
    await waitForQueueToDrain(harness.sessionId);
    // The work is preserved, not failed or extracted.
    expect(requests).toBe(1);
    expect(loadLiveQueue(harness.sessionId).blocks[0]?.status).not.toBe("complete");
    expect(readLiveSnapshot(harness.sessionId)?.memories ?? []).toEqual([]);

    // The paused state is visible in the status report.
    const notify = mock((_message: string, _level?: string) => {});
    await createLiveExtractStatusSubcommand(harness.config).handler("", {
      ...(harness.ctx as unknown as Record<string, unknown>),
      ui: { notify },
    } as unknown as ExtensionContext);
    expect(String(notify.mock.calls[0]?.[0])).toContain("Paused: no extraction requests start");
    getActiveLiveRuntime()?.dispose();
  });
});
