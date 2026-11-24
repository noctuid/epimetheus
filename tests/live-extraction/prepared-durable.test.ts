/**
 * Durable prepared-body sidecar integration.
 *
 * Drives the real runtime handlers and the real `SessionManager`, with a fake
 * host seam that populates the prepared-capture broker exactly as a real main
 * request would. Asserts the sidecar is written before the block is published,
 * survives a replacement runtime, is owner-only, and never bypasses the source
 * guards.
 */

import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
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
import { LIVE_EXTRACTION_METHOD } from "../../src/live-extraction/descriptor";
import { assertLiveSourceReady } from "../../src/live-extraction/guards";
import {
  installLivePreparedCapture,
  setLivePreparedCaptureEnabled,
} from "../../src/live-extraction/prepared-capture";
import {
  livePreparedSnapshotPath,
  readLivePreparedSnapshot,
} from "../../src/live-extraction/prepared-snapshots";
import { getActiveLiveRuntime, registerLiveExtraction } from "../../src/live-extraction/runtime";
import {
  loadLiveQueue,
  readLiveDescriptor,
  resolveLiveExtractionId,
} from "../../src/live-extraction/store";
import { markStartupReady, resetRuntimeState } from "../../src/runtime-state";
import { type CapturedExtension, createMockPi, setupTempAgentDir, testConfig } from "../fixtures";

setupTempAgentDir("live-prepared-durable");

beforeEach(() => {
  resetRuntimeState();
  markStartupReady();
});

afterEach(() => resetRuntimeState());

/* ------------------------------------------------------------------ */
/* fake host seam                                                      */
/* ------------------------------------------------------------------ */

type FakeOnPayload = (payload: unknown, model: unknown) => unknown;
interface FakeStreamOptions {
  onPayload?: FakeOnPayload;
  sessionId?: string;
  [key: string]: unknown;
}
interface FakeStream {
  result: () => Promise<unknown>;
}
type FakeHandler = (
  model: unknown,
  context: unknown,
  options?: FakeStreamOptions
) => FakeStream | Promise<FakeStream>;
interface FakeAgent {
  streamFunction: FakeHandler;
}
class FakeSession {
  agent: FakeAgent;
  sessionManager: { getSessionId: () => string };
  constructor(agent: FakeAgent, sessionId: string) {
    this.agent = agent;
    this.sessionManager = { getSessionId: () => sessionId };
  }
  async bindExtensions(): Promise<void> {}
}

const INSTALL = installLivePreparedCapture(FakeSession);
const MODEL = { provider: "faux", id: "faux-model", api: "faux" };

function model(): Model<Api> {
  return {
    id: MODEL.id,
    name: "Faux Model",
    api: MODEL.api,
    provider: MODEL.provider,
    baseUrl: "http://localhost:0",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 4096,
  };
}

function assistantMessage(text: string, timestamp: number): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: MODEL.api,
    provider: MODEL.provider,
    model: MODEL.id,
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp,
  };
}

function userMessage(text: string) {
  return { role: "user" as const, content: [{ type: "text" as const, text }], timestamp: 1 };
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
  manager: SessionManager;
  ctx: ExtensionContext;
  pi: ExtensionAPI & CapturedExtension;
  config: HindsightConfig;
  owner: string;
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

function makeHarness(): Harness {
  const dir = makeTempDir("live-durable-");
  const manager = SessionManager.create("/test/project", dir);
  const sessionId = manager.getSessionId();
  manager.appendCustomEntry("hindsight-meta", {
    retained: true,
    extractionMethod: LIVE_EXTRACTION_METHOD,
  });
  manager.appendMessage(userMessage("seed"));
  const sessionPath = manager.getSessionFile();
  if (!sessionPath) throw new Error("expected a persisted session file");
  const ctx = {
    sessionManager: manager,
    model: model(),
    thinkingLevel: "off",
    modelRegistry: { find: () => model() },
    cwd: "/test/project",
    ui: { notify: () => {} },
  } as unknown as ExtensionContext;
  return {
    sessionId,
    sessionPath,
    manager,
    ctx,
    pi: createMockPi(),
    config: { ...testConfig, defaultExtractionMethod: "main-agent-live" },
    owner: sessionId,
  };
}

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

/** Bind a fake host owner and capture one main request's prepared body. */
async function captureMainBody(
  harness: Harness,
  finalAssistant: AssistantMessage,
  payload: Record<string, unknown>
): Promise<void> {
  const agent: FakeAgent = {
    streamFunction: (_model, _context, options) => {
      const result = options?.onPayload?.(payload, MODEL);
      return {
        result: async () => {
          await result;
          return finalAssistant;
        },
      };
    },
  };
  await new FakeSession(agent, harness.owner).bindExtensions();
  await invoke(
    harness.pi,
    "before_agent_start",
    {
      type: "before_agent_start",
      prompt: "hello",
      systemPrompt: "system",
      systemPromptOptions: { hiddenTools: [] },
    },
    harness.ctx
  );
  const stream = await agent.streamFunction(
    MODEL,
    { messages: [] },
    {
      sessionId: harness.sessionId,
      onPayload: (body) => body,
    }
  );
  await stream.result();
}

function registered(harness: Harness, isReady = false): void {
  registerLiveExtraction({
    pi: harness.pi,
    config: harness.config,
    client: fakeClient(),
    isReady: () => isReady,
  });
}

async function settle(harness: Harness): Promise<void> {
  await invoke(harness.pi, "agent_settled", { type: "agent_settled" }, harness.ctx);
}

function cleanup(harness: Harness): void {
  getActiveLiveRuntime()?.dispose();
  setLivePreparedCaptureEnabled(harness.owner, false);
}

describe("durable prepared-body sidecar", () => {
  test("writes the exact body before publishing the block and flags the descriptor", async () => {
    expect(INSTALL.installed).toBe(true);
    const harness = makeHarness();
    registered(harness);
    try {
      const finalAssistant = assistantMessage("final answer", 42);
      const body = { messages: [{ role: "user", content: "hello" }], marker: "FINAL" };
      await captureMainBody(harness, finalAssistant, body);
      harness.manager.appendMessage(finalAssistant);
      await settle(harness);

      const queue = loadLiveQueue(harness.sessionId);
      expect(queue.blocks).toHaveLength(1);
      const blockId = queue.blocks[0]?.block_id as string;
      const descriptor = readLiveDescriptor(harness.sessionId, blockId);
      expect(descriptor.prepared_snapshot).toBe(true);
      expect(descriptor.source_session_file).toBe(harness.sessionPath);

      const extractionId = resolveLiveExtractionId(harness.sessionId) as string;
      const path = livePreparedSnapshotPath(harness.sessionId, extractionId, blockId);
      expect(existsSync(path)).toBe(true);
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(statSync(join(path, "..")).mode & 0o777).toBe(0o700);
      expect(readFileSync(path, "utf8")).not.toContain("authorization");
      expect(readFileSync(path, "utf8")).not.toContain("X-NW-Conversation-ID");

      const read = readLivePreparedSnapshot(descriptor);
      expect(read.snapshot?.payload).toEqual(body);
      expect(read.snapshot?.scope?.nativeEntryIds).toEqual(descriptor.native_entry_ids);
    } finally {
      cleanup(harness);
    }
  });

  test("drops a stale capture whose final assistant is not the settled run's last assistant", async () => {
    const harness = makeHarness();
    registered(harness);
    try {
      const stale = assistantMessage("earlier tool round", 10);
      await captureMainBody(harness, stale, { messages: [{ role: "user", content: "hello" }] });
      // A newer assistant is the run's real last assistant.
      harness.manager.appendMessage(assistantMessage("the actual answer", 11));
      await settle(harness);

      const queue = loadLiveQueue(harness.sessionId);
      expect(queue.blocks).toHaveLength(1);
      const descriptor = readLiveDescriptor(harness.sessionId, queue.blocks[0]?.block_id as string);
      expect(descriptor.prepared_snapshot).toBeUndefined();
      const extractionId = resolveLiveExtractionId(harness.sessionId) as string;
      expect(
        existsSync(livePreparedSnapshotPath(harness.sessionId, extractionId, descriptor.block_id))
      ).toBe(false);
    } finally {
      cleanup(harness);
    }
  });

  test("the persisted body survives a replacement runtime and stays readable", async () => {
    const harness = makeHarness();
    registered(harness);
    const finalAssistant = assistantMessage("final answer", 7);
    const body = { input: [{ role: "user", content: "hello" }] };
    await captureMainBody(harness, finalAssistant, body);
    harness.manager.appendMessage(finalAssistant);
    await settle(harness);
    const queue = loadLiveQueue(harness.sessionId);
    const descriptor = readLiveDescriptor(harness.sessionId, queue.blocks[0]?.block_id as string);

    // Simulate a reload: a fresh runtime/broker must not change the on-disk body.
    cleanup(harness);
    registered(harness);
    try {
      expect(readLivePreparedSnapshot(descriptor).snapshot?.payload).toEqual(body);
    } finally {
      cleanup(harness);
    }
  });

  test("a missing source session still fails closed even with a persisted sidecar", async () => {
    const harness = makeHarness();
    registered(harness);
    try {
      const finalAssistant = assistantMessage("final answer", 9);
      await captureMainBody(harness, finalAssistant, { messages: [] });
      harness.manager.appendMessage(finalAssistant);
      await settle(harness);
      const queue = loadLiveQueue(harness.sessionId);
      const descriptor = readLiveDescriptor(harness.sessionId, queue.blocks[0]?.block_id as string);
      expect(readLivePreparedSnapshot(descriptor).snapshot).toBeDefined();

      rmSync(harness.sessionPath, { force: true });
      expect(() =>
        assertLiveSourceReady({
          sessionPath: harness.sessionPath,
          sessionId: harness.sessionId,
          frozenBankId: harness.config.bankId,
          config: harness.config,
        })
      ).toThrow("Cannot read saved live source");
    } finally {
      cleanup(harness);
    }
  });
});
