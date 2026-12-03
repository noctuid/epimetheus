/**
 * Runtime handler and status-command integration tests.
 *
 * Real registered handlers are invoked through the captured ExtensionAPI, the
 * real durable store and source preparation run, and only the provider/network
 * boundary is faked.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { HindsightClientWrapper } from "../../src/client";
import type { HindsightConfig } from "../../src/config";
import { parseSessionFile, type SessionEntry } from "../../src/document";
import { createLiveExtractStatusSubcommand } from "../../src/live-extraction/commands";
import {
  LIVE_EXTRACTION_METHOD,
  type LiveBlockDescriptor,
} from "../../src/live-extraction/descriptor";
import {
  loadLiveDisplayRecords,
  writeLiveDisplayRecord,
} from "../../src/live-extraction/display-store";
import { LIVE_EXTRACTION_ENTRY_TYPE } from "../../src/live-extraction/display-types";
import { getActiveLiveRuntime, registerLiveExtraction } from "../../src/live-extraction/runtime";
import { prepareLiveSourceChunk } from "../../src/live-extraction/source";
import { enqueueLiveBlock, loadLiveQueue } from "../../src/live-extraction/store";
import { markStartupReady, resetRuntimeState } from "../../src/runtime-state";
import {
  createMockContext,
  createMockPi,
  setupTempAgentDir,
  testConfig,
  writeSessionFile,
} from "../fixtures";

setupTempAgentDir("live-integration");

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

function fakeClient(): HindsightClientWrapper {
  return {
    getBankExtractionInputs: async () => ({
      success: false,
      error: "test bank inputs disabled",
    }),
  } as unknown as HindsightClientWrapper;
}

interface SessionFixture {
  sessionId: string;
  sessionPath: string;
  entries: SessionEntry[];
  ctx: ExtensionContext;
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

function makeSession(
  options: { messages?: Array<{ role: string; content: unknown }>; method?: string } = {}
): SessionFixture {
  sequence += 1;
  const sessionId = `live-integration-${sequence}`;
  const dir = makeTempDir("live-integration-session-");
  const sessionPath = writeSessionFile(dir, sessionId, {
    messages: options.messages ?? [{ role: "user", content: "Hello world" }],
  });
  if (options.method) {
    appendFileSync(
      sessionPath,
      `${JSON.stringify({
        type: "custom",
        id: `${sessionId}-method`,
        parentId: null,
        timestamp: new Date().toISOString(),
        customType: "hindsight-meta",
        data: { extractionMethod: options.method },
      })}\n`
    );
  }
  const parsed = parseSessionFile(sessionPath);
  const ctx = createMockContext({ _sessionId: sessionId });
  const manager = ctx.sessionManager as unknown as Record<string, unknown>;
  manager.getSessionFile = () => sessionPath;
  manager.getEntries = () => parsed.entries;
  manager.getBranch = () => parsed.entries;
  (ctx as unknown as Record<string, unknown>).model = model();
  (ctx as unknown as Record<string, unknown>).thinkingLevel = "off";
  return { sessionId, sessionPath, entries: parsed.entries, ctx };
}

function invoke(pi: ExtensionAPI, event: string, payload: unknown, ctx: ExtensionContext): unknown {
  const handler = (
    pi as unknown as { handlers: Map<string, (...args: unknown[]) => unknown> }
  ).handlers.get(event);
  if (!handler) throw new Error(`no handler for ${event}`);
  return handler(payload, ctx);
}

describe("fresh-session enrollment", () => {
  it("enrolls a genuinely fresh session when the default selects live", async () => {
    const fixture = makeSession({ messages: [] });
    const pi = createMockPi();
    registerLiveExtraction({ pi, config: liveConfig(), client: fakeClient(), isReady: () => true });

    invoke(pi, "session_start", { type: "session_start", reason: "new" }, fixture.ctx);

    const enrollment = pi.appendedEntries.find(
      (entry) =>
        entry.customType === "hindsight-meta" &&
        (entry.data as { extractionMethod?: string })?.extractionMethod === LIVE_EXTRACTION_METHOD
    );
    expect(enrollment).toBeDefined();
    getActiveLiveRuntime()?.dispose();
  });

  it("never enrolls a historical session from its tail", async () => {
    const fixture = makeSession({ messages: [{ role: "user", content: "old turn" }] });
    const pi = createMockPi();
    registerLiveExtraction({ pi, config: liveConfig(), client: fakeClient(), isReady: () => true });

    invoke(pi, "session_start", { type: "session_start", reason: "resume" }, fixture.ctx);

    expect(
      pi.appendedEntries.some(
        (entry) =>
          entry.customType === "hindsight-meta" &&
          (entry.data as { extractionMethod?: string })?.extractionMethod === LIVE_EXTRACTION_METHOD
      )
    ).toBe(false);
    getActiveLiveRuntime()?.dispose();
  });
});

describe("settled-run anchor and enqueue", () => {
  it("ignores a duplicate settlement for the same range", () => {
    const fixture = makeSession({ method: LIVE_EXTRACTION_METHOD });
    const pi = createMockPi();
    registerLiveExtraction({ pi, config: liveConfig(), client: fakeClient(), isReady: () => true });
    const settle = () => {
      invoke(
        pi,
        "before_agent_start",
        {
          type: "before_agent_start",
          prompt: "Hello world",
          systemPrompt: "system",
          systemPromptOptions: { hiddenTools: [], forceSystemPrompt: undefined },
        },
        fixture.ctx
      );
      invoke(
        pi,
        "context_with_system",
        {
          type: "context_with_system",
          messages: [
            { role: "user", content: [{ type: "text", text: "Hello world" }], timestamp: 0 },
          ],
        },
        fixture.ctx
      );
      invoke(pi, "agent_settled", { type: "agent_settled" }, fixture.ctx);
    };
    settle();
    settle();
    expect(loadLiveQueue(fixture.sessionId).blocks).toHaveLength(1);
    getActiveLiveRuntime()?.dispose();
  });

  it("does not enqueue when the source session is not retained", () => {
    sequence += 1;
    const sessionId = `live-integration-${sequence}`;
    const dir = makeTempDir("live-integration-session-");
    const sessionPath = writeSessionFile(dir, sessionId, {
      messages: [{ role: "user", content: "Hello world" }],
      retained: false,
    });
    appendFileSync(
      sessionPath,
      `${JSON.stringify({
        type: "custom",
        id: `${sessionId}-method`,
        parentId: null,
        timestamp: new Date().toISOString(),
        customType: "hindsight-meta",
        data: { retained: false, extractionMethod: LIVE_EXTRACTION_METHOD },
      })}\n`
    );
    const parsed = parseSessionFile(sessionPath);
    const ctx = createMockContext({ _sessionId: sessionId });
    const manager = ctx.sessionManager as unknown as Record<string, unknown>;
    manager.getSessionFile = () => sessionPath;
    manager.getEntries = () => parsed.entries;
    manager.getBranch = () => parsed.entries;
    (ctx as unknown as Record<string, unknown>).model = model();
    (ctx as unknown as Record<string, unknown>).thinkingLevel = "off";

    const pi = createMockPi();
    registerLiveExtraction({ pi, config: liveConfig(), client: fakeClient(), isReady: () => true });
    invoke(
      pi,
      "before_agent_start",
      {
        type: "before_agent_start",
        prompt: "Hello world",
        systemPrompt: "system",
        systemPromptOptions: { hiddenTools: [], forceSystemPrompt: undefined },
      },
      ctx
    );
    invoke(
      pi,
      "context_with_system",
      {
        type: "context_with_system",
        messages: [
          { role: "user", content: [{ type: "text", text: "Hello world" }], timestamp: 0 },
        ],
      },
      ctx
    );
    invoke(pi, "agent_settled", { type: "agent_settled" }, ctx);
    expect(loadLiveQueue(sessionId).blocks).toHaveLength(0);
    getActiveLiveRuntime()?.dispose();
  });

  it("reserves one invisible anchor synchronously and enqueues the exact range", () => {
    const fixture = makeSession({ method: LIVE_EXTRACTION_METHOD });
    const pi = createMockPi();
    registerLiveExtraction({ pi, config: liveConfig(), client: fakeClient(), isReady: () => true });

    // The capture's before_agent_start snapshots the prepared loadout.
    invoke(
      pi,
      "before_agent_start",
      {
        type: "before_agent_start",
        prompt: "Hello world",
        systemPrompt: "system",
        systemPromptOptions: { hiddenTools: [], forceSystemPrompt: undefined },
      },
      fixture.ctx
    );
    invoke(
      pi,
      "context_with_system",
      {
        type: "context_with_system",
        messages: [
          { role: "user", content: [{ type: "text", text: "Hello world" }], timestamp: 0 },
        ],
      },
      fixture.ctx
    );
    invoke(pi, "agent_settled", { type: "agent_settled" }, fixture.ctx);

    const anchors = pi.appendedEntries.filter(
      (entry) => entry.customType === LIVE_EXTRACTION_ENTRY_TYPE
    );
    expect(anchors.length).toBeGreaterThanOrEqual(1);
    const blockIds = new Set(anchors.map((entry) => (entry.data as { block_id: string }).block_id));
    // Every update shares one block identity; later updates stay hidden.
    expect(blockIds.size).toBe(1);
    const first = anchors[0]?.data as { block_id: string; status: string };
    expect(first.status).toBe("queued");

    const queue = loadLiveQueue(fixture.sessionId);
    expect(queue.blocks).toHaveLength(1);
    expect(queue.blocks[0]?.block_id).toBe(first.block_id);
    getActiveLiveRuntime()?.dispose();
  });
});

describe("display record hydration", () => {
  it("round-trips local display records for a late completion", () => {
    const fixture = makeSession({ method: LIVE_EXTRACTION_METHOD });
    writeLiveDisplayRecord(fixture.sessionId, {
      version: 1,
      session_id: fixture.sessionId,
      block_id: "late-block",
      source_anchor_entry_id: "anchor",
      attempt: 1,
      status: "complete",
      memories: ["late memory"],
      updated: [],
      removed: [],
    });
    const records = loadLiveDisplayRecords(fixture.sessionId);
    expect(records).toHaveLength(1);
    expect(records[0]?.memories).toEqual(["late memory"]);
  });
});

describe("extract-status command", () => {
  it("reports queue state and the lazy publishing barrier without network", async () => {
    const fixture = makeSession({ method: LIVE_EXTRACTION_METHOD });
    const parsed = parseSessionFile(fixture.sessionPath);
    const messageIds = parsed.entries
      .filter((entry) => entry.type === "message" && entry.message)
      .map((entry) => entry.id);
    const chunk = prepareLiveSourceChunk({
      entries: parsed.entries,
      entryIds: messageIds,
      config: liveConfig(),
    });
    const descriptor: LiveBlockDescriptor = {
      method: LIVE_EXTRACTION_METHOD,
      session_id: fixture.sessionId,
      source_session_file: fixture.sessionPath,
      block_id: "status-block",
      extraction_id: "2026-01-01T00-00-00.000Z-deadbeef",
      start_entry_id: messageIds[0] as string,
      end_entry_id: messageIds.at(-1) as string,
      current_anchor_entry_id: messageIds.at(-1) as string,
      native_entry_ids: messageIds,
      cwd: parsed.header.cwd,
      bank_id: liveConfig().bankId,
      source_chunk: chunk,
      request: { model: "faux-model", provider: "faux" },
      created_at: new Date().toISOString(),
    };
    enqueueLiveBlock(fixture.sessionId, descriptor);

    const notify = mock((_message: string, _level?: string) => {});
    const ctx = {
      ...(fixture.ctx as unknown as Record<string, unknown>),
      ui: { ...(fixture.ctx.ui as unknown as Record<string, unknown>), notify },
    } as unknown as ExtensionContext;

    await createLiveExtractStatusSubcommand(liveConfig()).handler("", ctx);

    expect(notify).toHaveBeenCalledTimes(1);
    const report = String(notify.mock.calls[0]?.[0]);
    expect(report).toContain("Publishing: not submitted yet (nothing has been sent to Hindsight)");
    expect(report).toContain("1 pending");
  });
});
