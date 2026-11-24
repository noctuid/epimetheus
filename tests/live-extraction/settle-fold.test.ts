/**
 * Settled-run sealing behavior: provider-error folding, the missing-baseline
 * range fallback, and lifecycle events that must not abort in-flight work.
 *
 * These drive the real registered runtime handlers through the captured
 * ExtensionAPI; only the provider/bank boundary is absent (no pass is started).
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, type mock } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { HindsightClientWrapper } from "../../src/client";
import type { HindsightConfig } from "../../src/config";
import { parseSessionFile } from "../../src/document";
import { acquireClaim, createExtractionId, releaseClaim } from "../../src/extraction/store";
import { LIVE_EXTRACTION_METHOD } from "../../src/live-extraction/descriptor";
import { getActiveLiveRuntime, registerLiveExtraction } from "../../src/live-extraction/runtime";
import { prepareLiveSourceChunk } from "../../src/live-extraction/source";
import {
  commitLiveBlock,
  enqueueLiveBlock,
  ensureLiveRun,
  getLiveLogPath,
  getLivePendingBlockPath,
  loadLiveQueue,
  markLiveBlockRunning,
  readLiveDescriptor,
  readLivePendingBlocks,
  readLiveSourceChunk,
  readLiveStateFile,
} from "../../src/live-extraction/store";
import { markStartupReady, resetRuntimeState } from "../../src/runtime-state";
import { createMockContext, createMockPi, setupTempAgentDir, testConfig } from "../fixtures";

setupTempAgentDir("live-settle-fold");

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
    getBankExtractionInputs: async () => ({ success: false, error: "test bank inputs disabled" }),
  } as unknown as HindsightClientWrapper;
}

type RawEntry = Record<string, unknown>;

interface Harness {
  sessionId: string;
  sessionPath: string;
  ctx: ExtensionContext;
  append(entry: RawEntry): void;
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
  metaData: Record<string, unknown> = {
    retained: true,
    extractionMethod: LIVE_EXTRACTION_METHOD,
  }
): Harness {
  sequence += 1;
  const sessionId = `live-fold-${sequence}`;
  const dir = makeTempDir("live-fold-");
  const sessionPath = join(dir, `${sessionId}.jsonl`);
  const header = {
    type: "session",
    id: sessionId,
    timestamp: new Date().toISOString(),
    cwd: "/test",
  };
  const entries: RawEntry[] = [
    {
      type: "custom",
      id: `${sessionId}-meta`,
      parentId: null,
      timestamp: new Date().toISOString(),
      customType: "hindsight-meta",
      data: metaData,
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
  manager.getSessionFile = () => sessionPath;
  manager.getEntries = () => entries;
  manager.getBranch = () => entries;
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
  };
}

function userEntry(id: string, text: string): RawEntry {
  return {
    type: "message",
    id,
    parentId: null,
    timestamp: new Date().toISOString(),
    message: { role: "user", content: [{ type: "text", text }], timestamp: 0 },
  };
}

function assistantEntry(id: string, text: string): RawEntry {
  return {
    type: "message",
    id,
    parentId: null,
    timestamp: new Date().toISOString(),
    message: {
      role: "assistant",
      content: [{ type: "text", text }],
      stopReason: "stop",
      timestamp: 0,
    },
  };
}

function errorEntry(id: string, error: string): RawEntry {
  return {
    type: "message",
    id,
    parentId: null,
    timestamp: new Date().toISOString(),
    message: { role: "assistant", content: [], stopReason: "error", errorMessage: error },
  };
}

function abortedEntry(id: string): RawEntry {
  return {
    type: "message",
    id,
    parentId: null,
    timestamp: new Date().toISOString(),
    message: { role: "assistant", content: [], stopReason: "aborted" },
  };
}

const BEFORE_AGENT_START = {
  type: "before_agent_start",
  prompt: "x",
  systemPrompt: "system",
  systemPromptOptions: { hiddenTools: [], forceSystemPrompt: undefined },
};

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

async function observe(pi: ExtensionAPI, ctx: ExtensionContext, text: string): Promise<void> {
  await invoke(
    pi,
    "context_with_system",
    {
      type: "context_with_system",
      messages: [{ role: "user", content: [{ type: "text", text }], timestamp: 0 }],
    },
    ctx
  );
}

describe("provider-error settle folding", () => {
  it("folds an error turn into the next settle and never stores the error", async () => {
    const harness = makeHarness();
    const pi = createMockPi();
    registerLiveExtraction({
      pi,
      config: liveConfig(),
      client: fakeClient(),
      // No pass runs; the settle handler still seals and enqueues.
      isReady: () => false,
    });

    await invoke(pi, "before_agent_start", BEFORE_AGENT_START, harness.ctx);
    await observe(pi, harness.ctx, "First question");
    harness.append(userEntry("u1", "First question"));
    harness.append(errorEntry("err1", "provider exploded"));

    // A provider error keeps the run open: no block, no attempt.
    await invoke(pi, "agent_settled", { type: "agent_settled" }, harness.ctx);
    expect(loadLiveQueue(harness.sessionId).blocks).toHaveLength(0);

    // The next content folds into the same run without requiring a new turn.
    harness.append(userEntry("u2", "Second question"));
    await invoke(pi, "before_agent_start", BEFORE_AGENT_START, harness.ctx);
    await observe(pi, harness.ctx, "Second question");
    harness.append(assistantEntry("a2", "Here is the answer"));
    await invoke(pi, "agent_settled", { type: "agent_settled" }, harness.ctx);

    const queue = loadLiveQueue(harness.sessionId);
    expect(queue.blocks).toHaveLength(1);
    const block = queue.blocks[0];
    expect(block?.status).toBe("reserved");
    expect(block?.attempt).toBe(0);

    const chunk = readLiveSourceChunk(harness.sessionId, block?.block_id as string);
    const sourceText = chunk.content
      .map((entry) => (entry as { text?: string }).text ?? "")
      .join("\n");
    expect(sourceText).toContain("First question");
    expect(sourceText).toContain("Second question");
    expect(sourceText).toContain("Here is the answer");
    expect(sourceText).not.toContain("provider exploded");
    expect(chunk.entry_ids).not.toContain("err1");
    expect(chunk.entry_ids).toEqual(["u1", "u2", "a2"]);
    getActiveLiveRuntime()?.dispose();
  });

  it("never triggers extraction on a user abort and folds it into the next settle", async () => {
    const harness = makeHarness();
    const pi = createMockPi();
    registerLiveExtraction({
      pi,
      config: liveConfig(),
      client: fakeClient(),
      isReady: () => false,
    });

    await invoke(pi, "before_agent_start", BEFORE_AGENT_START, harness.ctx);
    await observe(pi, harness.ctx, "First question");
    harness.append(userEntry("u1", "First question"));
    harness.append(abortedEntry("abort1"));
    await invoke(pi, "agent_settled", { type: "agent_settled" }, harness.ctx);

    // An abort never triggers extraction on its own: no block, no attempt.
    expect(loadLiveQueue(harness.sessionId).blocks).toHaveLength(0);

    // The next content folds into the same run without requiring a new turn.
    harness.append(userEntry("u2", "Second question"));
    await invoke(pi, "before_agent_start", BEFORE_AGENT_START, harness.ctx);
    await observe(pi, harness.ctx, "Second question");
    harness.append(assistantEntry("a2", "Here is the answer"));
    await invoke(pi, "agent_settled", { type: "agent_settled" }, harness.ctx);

    const queue = loadLiveQueue(harness.sessionId);
    expect(queue.blocks).toHaveLength(1);
    expect(queue.blocks[0]?.status).toBe("reserved");
    getActiveLiveRuntime()?.dispose();
  });
});

describe("missing-baseline range fallback", () => {
  it("starts after the last covered boundary instead of the whole branch", async () => {
    const harness = makeHarness();
    const pi = createMockPi();
    registerLiveExtraction({
      pi,
      config: liveConfig(),
      client: fakeClient(),
      isReady: () => false,
    });

    // First run settles normally and covers u1/a1.
    await invoke(pi, "before_agent_start", BEFORE_AGENT_START, harness.ctx);
    await observe(pi, harness.ctx, "First question");
    harness.append(userEntry("u1", "First question"));
    harness.append(assistantEntry("a1", "First answer"));
    await invoke(pi, "agent_settled", { type: "agent_settled" }, harness.ctx);
    expect(loadLiveQueue(harness.sessionId).blocks).toHaveLength(1);

    // A later settle with no before_agent_start baseline must not re-cover u1/a1.
    harness.append(assistantEntry("a2", "Second answer"));
    await invoke(pi, "agent_settled", { type: "agent_settled" }, harness.ctx);

    const queue = loadLiveQueue(harness.sessionId);
    expect(queue.blocks).toHaveLength(2);
    const newest = queue.blocks[1];
    const chunk = readLiveSourceChunk(harness.sessionId, newest?.block_id as string);
    expect(chunk.entry_ids).toEqual(["a2"]);
    expect(chunk.entry_ids).not.toContain("u1");
    expect(chunk.entry_ids).not.toContain("a1");
    getActiveLiveRuntime()?.dispose();
  });
});

describe("lifecycle events do not abort extraction", () => {
  it("does not hook tree/switch/fork to cancel in-flight work", () => {
    const pi = createMockPi();
    registerLiveExtraction({ pi, config: liveConfig(), client: fakeClient(), isReady: () => true });
    const handlers = (pi as unknown as { handlers: Map<string, unknown> }).handlers;
    expect(handlers.has("session_before_tree")).toBe(false);
    expect(handlers.has("session_before_switch")).toBe(false);
    expect(handlers.has("session_before_fork")).toBe(false);
    getActiveLiveRuntime()?.dispose();
  });
});

describe("extraction status bar", () => {
  it("never writes extraction state to the status bar", async () => {
    const harness = makeHarness();
    const pi = createMockPi();
    registerLiveExtraction({
      pi,
      config: liveConfig(),
      client: fakeClient(),
      isReady: () => false,
    });

    await invoke(pi, "before_agent_start", BEFORE_AGENT_START, harness.ctx);
    await observe(pi, harness.ctx, "First question");
    harness.append(userEntry("u1", "First question"));
    harness.append(assistantEntry("a1", "First answer"));
    await invoke(pi, "agent_settled", { type: "agent_settled" }, harness.ctx);

    const setStatus = harness.ctx.ui.setStatus as unknown as ReturnType<typeof mock>;
    expect(setStatus.mock.calls).toHaveLength(0);
    getActiveLiveRuntime()?.dispose();
  });
});

describe("settled-run preservation under ownership contention", () => {
  it("preserves a settled run while the claim is held elsewhere and enqueues it in order", async () => {
    const harness = makeHarness();
    const pi = createMockPi();
    registerLiveExtraction({
      pi,
      config: liveConfig(),
      client: fakeClient(),
      isReady: () => true,
    });
    try {
      await invoke(pi, "before_agent_start", BEFORE_AGENT_START, harness.ctx);
      await observe(pi, harness.ctx, "hello");
      harness.append(userEntry("u1", "hello"));
      harness.append(assistantEntry("a1", "world"));

      // The import/flush lane owns the claim while this run settles.
      const acquired = acquireClaim(harness.sessionId, createExtractionId(new Date()));
      if (acquired.status !== "acquired") throw new Error("expected claim");
      try {
        await invoke(pi, "agent_settled", { type: "agent_settled" }, harness.ctx);
        // The settled range is preserved durably, never discarded.
        expect(
          readLivePendingBlocks(harness.sessionId).blocks.map(
            (block) => block.descriptor.native_entry_ids
          )
        ).toEqual([["u1", "a1"]]);
      } finally {
        releaseClaim(harness.sessionId, acquired.claim);
      }

      // The next settle drains the preserved run first, then queues its own.
      await invoke(pi, "before_agent_start", BEFORE_AGENT_START, harness.ctx);
      await observe(pi, harness.ctx, "more");
      harness.append(userEntry("u2", "more"));
      harness.append(assistantEntry("a2", "done"));
      await invoke(pi, "agent_settled", { type: "agent_settled" }, harness.ctx);
      expect(readLivePendingBlocks(harness.sessionId).blocks).toEqual([]);
      const ranges = loadLiveQueue(harness.sessionId).blocks.map(
        (block) => readLiveDescriptor(harness.sessionId, block.block_id).native_entry_ids
      );
      expect(ranges).toEqual([
        ["u1", "a1"],
        ["u2", "a2"],
      ]);
    } finally {
      getActiveLiveRuntime()?.dispose();
    }
  });

  it("drains preserved runs during session recovery instead of stranding them", async () => {
    const harness = makeHarness();
    const pi = createMockPi();
    registerLiveExtraction({ pi, config: liveConfig(), client: fakeClient(), isReady: () => true });
    try {
      await invoke(pi, "before_agent_start", BEFORE_AGENT_START, harness.ctx);
      await observe(pi, harness.ctx, "hello");
      harness.append(userEntry("u1", "hello"));
      harness.append(assistantEntry("a1", "world"));
      const acquired = acquireClaim(harness.sessionId, createExtractionId(new Date()));
      if (acquired.status !== "acquired") throw new Error("expected claim");
      try {
        await invoke(pi, "agent_settled", { type: "agent_settled" }, harness.ctx);
        expect(readLivePendingBlocks(harness.sessionId).blocks).toHaveLength(1);
      } finally {
        releaseClaim(harness.sessionId, acquired.claim);
      }

      // A reload/recovery enqueues the preserved run instead of stranding it.
      getActiveLiveRuntime()?.dispose();
      const pi2 = createMockPi();
      registerLiveExtraction({
        pi: pi2,
        config: liveConfig(),
        client: fakeClient(),
        isReady: () => true,
      });
      await invoke(pi2, "session_start", { type: "session_start" }, harness.ctx);
      expect(readLivePendingBlocks(harness.sessionId).blocks).toEqual([]);
      const blocks = loadLiveQueue(harness.sessionId).blocks;
      expect(blocks).toHaveLength(1);
      expect(
        readLiveDescriptor(harness.sessionId, blocks[0]?.block_id as string).native_entry_ids
      ).toEqual(["u1", "a1"]);
    } finally {
      getActiveLiveRuntime()?.dispose();
    }
  });

  it("stops at a stuck preserved run instead of letting later work jump it", async () => {
    const harness = makeHarness();
    const pi = createMockPi();
    registerLiveExtraction({ pi, config: liveConfig(), client: fakeClient(), isReady: () => true });
    try {
      const settleTurn = async (user: string, reply: string): Promise<void> => {
        await invoke(pi, "before_agent_start", BEFORE_AGENT_START, harness.ctx);
        await observe(pi, harness.ctx, user);
        harness.append(userEntry(user, user));
        harness.append(assistantEntry(reply, "done"));
        await invoke(pi, "agent_settled", { type: "agent_settled" }, harness.ctx);
      };
      const acquired = acquireClaim(harness.sessionId, createExtractionId(new Date()));
      if (acquired.status !== "acquired") throw new Error("expected claim");
      try {
        await settleTurn("u1", "a1");
        await settleTurn("u2", "a2");
      } finally {
        releaseClaim(harness.sessionId, acquired.claim);
      }
      const preserved = readLivePendingBlocks(harness.sessionId).blocks;
      expect(preserved).toHaveLength(2);
      const stuckId = preserved[0]?.descriptor.block_id as string;
      const laterId = preserved[1]?.descriptor.block_id as string;

      // The oldest preserved run's id is queued with a DIFFERENT source, so
      // its enqueue can never succeed — and nothing may jump it.
      const claim2 = acquireClaim(harness.sessionId, createExtractionId(new Date()));
      if (claim2.status !== "acquired") throw new Error("expected claim");
      try {
        enqueueLiveBlock(
          harness.sessionId,
          { ...preserved[1]!.descriptor, block_id: stuckId },
          { claim: claim2.claim }
        );
      } finally {
        releaseClaim(harness.sessionId, claim2.claim);
      }

      await settleTurn("u3", "a3");
      expect(loadLiveQueue(harness.sessionId).blocks.map((block) => block.block_id)).toEqual([
        stuckId,
      ]);
      const stillStashed = readLivePendingBlocks(harness.sessionId).blocks.map(
        (block) => block.descriptor.block_id
      );
      // The stuck run stays preserved, and the newest run waits behind it.
      expect(stillStashed).toHaveLength(3);
      expect(stillStashed[0]).toBe(stuckId);
      expect(stillStashed[1]).toBe(laterId);
    } finally {
      getActiveLiveRuntime()?.dispose();
    }
  });

  it("a crash duplicate (queued and stashed) drains instead of wedging", async () => {
    const harness = makeHarness();
    const pi = createMockPi();
    registerLiveExtraction({ pi, config: liveConfig(), client: fakeClient(), isReady: () => true });
    try {
      const settleTurn = async (user: string, reply: string): Promise<void> => {
        await invoke(pi, "before_agent_start", BEFORE_AGENT_START, harness.ctx);
        await observe(pi, harness.ctx, user);
        harness.append(userEntry(user, user));
        harness.append(assistantEntry(reply, "done"));
        await invoke(pi, "agent_settled", { type: "agent_settled" }, harness.ctx);
      };
      const acquired = acquireClaim(harness.sessionId, createExtractionId(new Date()));
      if (acquired.status !== "acquired") throw new Error("expected claim");
      try {
        await settleTurn("u1", "a1");
        await settleTurn("u2", "a2");
      } finally {
        releaseClaim(harness.sessionId, acquired.claim);
      }
      const preserved = readLivePendingBlocks(harness.sessionId).blocks;
      expect(preserved).toHaveLength(2);
      const crashId = preserved[0]?.descriptor.block_id as string;
      const laterId = preserved[1]?.descriptor.block_id as string;

      // Simulate the crash window between enqueue and stash removal.
      const claim2 = acquireClaim(harness.sessionId, createExtractionId(new Date()));
      if (claim2.status !== "acquired") throw new Error("expected claim");
      try {
        enqueueLiveBlock(harness.sessionId, preserved[0]!.descriptor, { claim: claim2.claim });
      } finally {
        releaseClaim(harness.sessionId, claim2.claim);
      }

      await settleTurn("u3", "a3");
      expect(readLivePendingBlocks(harness.sessionId).blocks).toEqual([]);
      const ids = loadLiveQueue(harness.sessionId).blocks.map((block) => block.block_id);
      expect(ids).toHaveLength(3);
      expect(ids.slice(0, 2)).toEqual([crashId, laterId]);
    } finally {
      getActiveLiveRuntime()?.dispose();
    }
  });

  it("an unreadable preserved run stops the drain where it stands", async () => {
    const harness = makeHarness();
    const pi = createMockPi();
    const runtime = registerLiveExtraction({
      pi,
      config: liveConfig({ extractionPause: true }),
      client: fakeClient(),
      isReady: () => true,
    });
    try {
      const settleTurn = async (user: string, reply: string): Promise<void> => {
        await invoke(pi, "before_agent_start", BEFORE_AGENT_START, harness.ctx);
        await observe(pi, harness.ctx, user);
        harness.append(userEntry(user, user));
        harness.append(assistantEntry(reply, "done"));
        await invoke(pi, "agent_settled", { type: "agent_settled" }, harness.ctx);
      };
      const acquired = acquireClaim(harness.sessionId, createExtractionId(new Date()));
      if (acquired.status !== "acquired") throw new Error("expected claim");
      try {
        await settleTurn("u1", "a1");
        await settleTurn("u2", "a2");
        await settleTurn("u3", "a3");
      } finally {
        releaseClaim(harness.sessionId, acquired.claim);
      }
      const preserved = readLivePendingBlocks(harness.sessionId).blocks;
      expect(preserved).toHaveLength(3);
      const [olderId, corruptId, laterId] = preserved.map((block) => block.descriptor.block_id) as [
        string,
        string,
        string,
      ];
      const olderPath = getLivePendingBlockPath(harness.sessionId, olderId);
      const corruptPath = getLivePendingBlockPath(harness.sessionId, corruptId);
      const laterPath = getLivePendingBlockPath(harness.sessionId, laterId);
      writeFileSync(corruptPath, "{not json");
      // The stash order is the drain order, so the corrupt file keeps the older
      // position it was stashed in instead of becoming newest by being rewritten.
      const stamp = (offsetMs: number): Date => new Date(Date.now() - offsetMs);
      utimesSync(olderPath, stamp(3000), stamp(3000));
      utimesSync(corruptPath, stamp(2000), stamp(2000));
      utimesSync(laterPath, stamp(1000), stamp(1000));

      // The readable run in front of it drains; the corrupt one halts the drain,
      // and the run stashed after it waits instead of jumping it.
      runtime.requestProcessing(harness.sessionId, harness.ctx);
      expect(loadLiveQueue(harness.sessionId).blocks.map((block) => block.block_id)).toEqual([
        olderId,
      ]);
      const remaining = readLivePendingBlocks(harness.sessionId);
      expect(remaining.blocks.map((block) => block.descriptor.block_id)).toEqual([laterId]);
      expect(remaining.failures.map((failure) => failure.path)).toEqual([corruptPath]);
      // The unreadable block is never silently discarded.
      expect(readFileSync(corruptPath, "utf8")).toBe("{not json");
      expect(readFileSync(getLiveLogPath(harness.sessionId), "utf8")).toContain(
        "Preserved block is unreadable"
      );
    } finally {
      getActiveLiveRuntime()?.dispose();
    }
  });

  it("an unreadable older preserved run drains in front of later work once repaired", async () => {
    const harness = makeHarness();
    const pi = createMockPi();
    const runtime = registerLiveExtraction({
      pi,
      config: liveConfig({ extractionPause: true }),
      client: fakeClient(),
      isReady: () => true,
    });
    try {
      const settleTurn = async (user: string, reply: string): Promise<void> => {
        await invoke(pi, "before_agent_start", BEFORE_AGENT_START, harness.ctx);
        await observe(pi, harness.ctx, user);
        harness.append(userEntry(user, user));
        harness.append(assistantEntry(reply, "done"));
        await invoke(pi, "agent_settled", { type: "agent_settled" }, harness.ctx);
      };
      const acquired = acquireClaim(harness.sessionId, createExtractionId(new Date()));
      if (acquired.status !== "acquired") throw new Error("expected claim");
      try {
        await settleTurn("u1", "a1");
        await settleTurn("u2", "a2");
      } finally {
        releaseClaim(harness.sessionId, acquired.claim);
      }
      const preserved = readLivePendingBlocks(harness.sessionId).blocks;
      expect(preserved).toHaveLength(2);
      const [olderId, laterId] = preserved.map((block) => block.descriptor.block_id) as [
        string,
        string,
      ];
      const olderPath = getLivePendingBlockPath(harness.sessionId, olderId);
      const laterPath = getLivePendingBlockPath(harness.sessionId, laterId);
      const olderBytes = readFileSync(olderPath, "utf8");
      const stamp = (offsetMs: number): Date => new Date(Date.now() - offsetMs);
      writeFileSync(olderPath, "{not json");
      utimesSync(olderPath, stamp(2000), stamp(2000));
      utimesSync(laterPath, stamp(1000), stamp(1000));

      // Unknown work in front of it means the later run does not drain either.
      runtime.requestProcessing(harness.sessionId, harness.ctx);
      expect(loadLiveQueue(harness.sessionId).blocks).toEqual([]);
      expect(readLivePendingBlocks(harness.sessionId).failures.map((f) => f.path)).toEqual([
        olderPath,
      ]);
      expect(readFileSync(olderPath, "utf8")).toBe("{not json");

      // Once repaired, the queue order is the stash order: the older run first.
      writeFileSync(olderPath, olderBytes);
      utimesSync(olderPath, stamp(2000), stamp(2000));
      runtime.requestProcessing(harness.sessionId, harness.ctx);
      expect(
        loadLiveQueue(harness.sessionId)
          .blocks.map((block) => block.block_id)
          .slice(0, 2)
      ).toEqual([olderId, laterId]);
      expect(readLivePendingBlocks(harness.sessionId).items).toEqual([]);
    } finally {
      getActiveLiveRuntime()?.dispose();
    }
  });
});

describe("effective method selection", () => {
  it("a session live by config default extracts new turns", async () => {
    // Unselected session (no recorded method) — the config default governs.
    const harness = makeHarness({ retained: true });
    const pi = createMockPi();
    registerLiveExtraction({ pi, config: liveConfig(), client: fakeClient(), isReady: () => true });
    try {
      await invoke(pi, "before_agent_start", BEFORE_AGENT_START, harness.ctx);
      await observe(pi, harness.ctx, "new turn");
      harness.append(userEntry("u1", "new turn"));
      harness.append(assistantEntry("a1", "new reply"));
      await invoke(pi, "agent_settled", { type: "agent_settled" }, harness.ctx);

      const blocks = loadLiveQueue(harness.sessionId).blocks;
      expect(blocks).toHaveLength(1);
      expect(readLiveDescriptor(harness.sessionId, blocks[0]!.block_id).native_entry_ids).toEqual([
        "u1",
        "a1",
      ]);
    } finally {
      getActiveLiveRuntime()?.dispose();
    }
  });

  it("waits for backfill instead of starting mid-session", async () => {
    const harness = makeHarness({ retained: true });
    const pi = createMockPi();
    registerLiveExtraction({ pi, config: liveConfig(), client: fakeClient(), isReady: () => true });
    try {
      // History predates activation: nothing may extract until backfill.
      harness.append(userEntry("u0", "old one"));
      harness.append(assistantEntry("a0", "old reply"));
      await invoke(pi, "before_agent_start", BEFORE_AGENT_START, harness.ctx);
      await observe(pi, harness.ctx, "new turn");
      harness.append(userEntry("u1", "new turn"));
      harness.append(assistantEntry("a1", "new reply"));
      await invoke(pi, "agent_settled", { type: "agent_settled" }, harness.ctx);
      expect(loadLiveQueue(harness.sessionId).blocks).toEqual([]);

      // Once backfill is requested, the next run covers everything.
      getActiveLiveRuntime()?.requestBackfill(harness.sessionId, harness.ctx);
      await invoke(pi, "before_agent_start", BEFORE_AGENT_START, harness.ctx);
      await observe(pi, harness.ctx, "another turn");
      harness.append(userEntry("u2", "another turn"));
      harness.append(assistantEntry("a2", "another reply"));
      await invoke(pi, "agent_settled", { type: "agent_settled" }, harness.ctx);
      const blocks = loadLiveQueue(harness.sessionId).blocks;
      expect(blocks).toHaveLength(1);
      expect(readLiveDescriptor(harness.sessionId, blocks[0]!.block_id).native_entry_ids).toEqual([
        "u0",
        "a0",
        "u1",
        "a1",
        "u2",
        "a2",
      ]);
    } finally {
      getActiveLiveRuntime()?.dispose();
    }
  });

  it("merges pre-activation history into the next run when nothing is covered", async () => {
    const harness = makeHarness({ retained: true });
    const pi = createMockPi();
    registerLiveExtraction({ pi, config: liveConfig(), client: fakeClient(), isReady: () => true });
    try {
      // Pre-activation history: normal runs would never cover these turns.
      harness.append(userEntry("u0", "old one"));
      harness.append(assistantEntry("a0", "old reply"));
      harness.append(userEntry("u1", "old two"));
      harness.append(assistantEntry("a1", "old reply two"));

      getActiveLiveRuntime()?.requestBackfill(harness.sessionId, harness.ctx);
      // Nothing covered yet: the backfill waits for the next run so it can ride
      // that run's captured prefix.
      expect(loadLiveQueue(harness.sessionId).blocks).toEqual([]);
      expect(readLiveStateFile(harness.sessionId).backfill_pending).toBe(true);

      await invoke(pi, "before_agent_start", BEFORE_AGENT_START, harness.ctx);
      await observe(pi, harness.ctx, "new turn");
      harness.append(userEntry("u2", "new turn"));
      harness.append(assistantEntry("a2", "new reply"));
      await invoke(pi, "agent_settled", { type: "agent_settled" }, harness.ctx);

      const blocks = loadLiveQueue(harness.sessionId).blocks;
      expect(blocks).toHaveLength(1);
      expect(readLiveDescriptor(harness.sessionId, blocks[0]!.block_id).native_entry_ids).toEqual([
        "u0",
        "a0",
        "u1",
        "a1",
        "u2",
        "a2",
      ]);
      expect(readLiveStateFile(harness.sessionId).backfill_pending).toBeUndefined();
    } finally {
      getActiveLiveRuntime()?.dispose();
    }
  });

  it("queues history as its own block when it cannot merge", async () => {
    const harness = makeHarness({ retained: true });
    const pi = createMockPi();
    registerLiveExtraction({ pi, config: liveConfig(), client: fakeClient(), isReady: () => true });
    try {
      // Grandfathered shape: a session that extracted a later block first (as
      // before the begin-only policy), leaving earlier history uncovered.
      harness.append(userEntry("u0", "old one"));
      harness.append(assistantEntry("a0", "old reply"));
      harness.append(userEntry("u1", "first turn"));
      harness.append(assistantEntry("a1", "first reply"));
      const parsed = parseSessionFile(harness.sessionPath);
      const entryIds = parsed.entries.map((entry) => entry.id);
      const chunk = prepareLiveSourceChunk({
        entries: parsed.entries,
        entryIds: entryIds.slice(-2),
        config: liveConfig(),
      });
      const acquired = acquireClaim(harness.sessionId, createExtractionId(new Date()));
      if (acquired.status !== "acquired") throw new Error("expected claim");
      try {
        const { extractionId } = ensureLiveRun(harness.sessionId, { claim: acquired.claim });
        enqueueLiveBlock(
          harness.sessionId,
          {
            method: LIVE_EXTRACTION_METHOD,
            session_id: harness.sessionId,
            source_session_file: harness.sessionPath,
            block_id: "block-seeded",
            extraction_id: extractionId,
            start_entry_id: entryIds.at(-2) as string,
            end_entry_id: entryIds.at(-1) as string,
            current_anchor_entry_id: entryIds.at(-1) as string,
            native_entry_ids: entryIds.slice(-2),
            cwd: "/test",
            bank_id: liveConfig().bankId,
            source_chunk: chunk,
            request: { model: model().id, provider: model().provider, api: model().api },
            created_at: new Date().toISOString(),
          },
          { claim: acquired.claim, extractionId }
        );
        markLiveBlockRunning(harness.sessionId, "block-seeded", { claim: acquired.claim });
        commitLiveBlock(harness.sessionId, "block-seeded", {
          mode: "extract",
          claim: acquired.claim,
          result: { memories: [], changes: { created: [], updated: [], removed: [] } },
        });
      } finally {
        releaseClaim(harness.sessionId, acquired.claim);
      }

      getActiveLiveRuntime()?.requestBackfill(harness.sessionId, harness.ctx);
      const blocks = loadLiveQueue(harness.sessionId).blocks;
      expect(blocks).toHaveLength(2);
      expect(readLiveDescriptor(harness.sessionId, blocks[1]!.block_id).native_entry_ids).toEqual([
        "u0",
        "a0",
      ]);

      // The queued history counts as covered: the next settled run extracts
      // its own turn without waiting.
      await invoke(pi, "before_agent_start", BEFORE_AGENT_START, harness.ctx);
      await observe(pi, harness.ctx, "new turn");
      harness.append(userEntry("u2", "new turn"));
      harness.append(assistantEntry("a2", "new reply"));
      await invoke(pi, "agent_settled", { type: "agent_settled" }, harness.ctx);
      const after = loadLiveQueue(harness.sessionId).blocks;
      expect(after).toHaveLength(3);
      expect(readLiveDescriptor(harness.sessionId, after[2]!.block_id).native_entry_ids).toEqual([
        "u2",
        "a2",
      ]);
    } finally {
      getActiveLiveRuntime()?.dispose();
    }
  });

  it("a fork extracts its own turns without backfilling copied history", async () => {
    const harness = makeHarness();
    const pi = createMockPi();
    registerLiveExtraction({ pi, config: liveConfig(), client: fakeClient(), isReady: () => true });
    try {
      // Copied pre-fork history belongs to the parent session's extraction.
      harness.append(userEntry("u0", "copied"));
      harness.append(assistantEntry("a0", "copied reply"));
      await invoke(pi, "session_start", { type: "session_start", reason: "fork" }, harness.ctx);
      await invoke(pi, "before_agent_start", BEFORE_AGENT_START, harness.ctx);
      await observe(pi, harness.ctx, "new turn");
      harness.append(userEntry("u1", "new turn"));
      harness.append(assistantEntry("a1", "new reply"));
      await invoke(pi, "agent_settled", { type: "agent_settled" }, harness.ctx);
      const blocks = loadLiveQueue(harness.sessionId).blocks;
      expect(blocks).toHaveLength(1);
      expect(readLiveDescriptor(harness.sessionId, blocks[0]!.block_id).native_entry_ids).toEqual([
        "u1",
        "a1",
      ]);
    } finally {
      getActiveLiveRuntime()?.dispose();
    }
  });

  it("an unselected session follows a retain default with no run", async () => {
    const harness = makeHarness({ retained: true });
    const pi = createMockPi();
    registerLiveExtraction({
      pi,
      config: liveConfig({ defaultExtractionMethod: "retain" }),
      client: fakeClient(),
      isReady: () => true,
    });
    try {
      await invoke(pi, "before_agent_start", BEFORE_AGENT_START, harness.ctx);
      await observe(pi, harness.ctx, "a turn");
      harness.append(userEntry("u1", "a turn"));
      harness.append(assistantEntry("a1", "a reply"));
      await invoke(pi, "agent_settled", { type: "agent_settled" }, harness.ctx);
      expect(loadLiveQueue(harness.sessionId).blocks).toEqual([]);
    } finally {
      getActiveLiveRuntime()?.dispose();
    }
  });
});
