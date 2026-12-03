/**
 * A session with saved live work but no recorded selection is a new session:
 * its first eligible extraction attempt enrolls the configured default, then
 * the live guard judges that recorded value. Explicit selections (valid or
 * malformed) are never overwritten.
 *
 * Real SessionManager / runtime handlers, with only the provider stream and the
 * bank-config boundary faked.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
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
import { getRecordedExtractionMethodResult } from "../../src/extraction/method";
import { acquireClaim, readActiveClaim, releaseClaim } from "../../src/extraction/store";
import { LIVE_EXTRACTION_METHOD } from "../../src/live-extraction/descriptor";
import { liveBlockIdFor } from "../../src/live-extraction/pipeline";
import { getActiveLiveRuntime, registerLiveExtraction } from "../../src/live-extraction/runtime";
import { prepareLiveSourceChunk } from "../../src/live-extraction/source";
import {
  enqueueLiveBlock,
  loadLiveQueue,
  markLiveBlockBlocked,
} from "../../src/live-extraction/store";
import { markStartupReady, resetRuntimeState } from "../../src/runtime-state";
import { type CapturedExtension, createMockPi, setupTempAgentDir, testConfig } from "../fixtures";

setupTempAgentDir("live-queue-enrollment");

beforeEach(() => {
  resetRuntimeState();
  markStartupReady();
});

afterEach(() => {
  getActiveLiveRuntime()?.dispose();
  resetRuntimeState();
});

const tempDirs = new Set<string>();

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  tempDirs.clear();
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
}

/**
 * A real session with prior turns and, optionally, an explicit selection.
 * `appendEntry` writes through the session manager so the guard, which re-reads
 * the source file, observes what enrollment appended.
 */
function makeHarness(
  options: { config?: Partial<HindsightConfig>; meta?: Record<string, unknown> } = {}
): Harness {
  const dir = mkdtempSync(join(tmpdir(), "live-queue-enrollment-"));
  tempDirs.add(dir);
  const manager = SessionManager.create("/test/project", dir);
  const sessionId = manager.getSessionId();
  if (options.meta) manager.appendCustomEntry("hindsight-meta", options.meta);
  manager.appendMessage(userMessage("previous question"));
  manager.appendMessage(assistantMessage("previous answer"));
  const sessionPath = manager.getSessionFile();
  if (!sessionPath) throw new Error("expected a persisted session file");
  const config = liveConfig(options.config);
  const ctx = {
    sessionManager: manager,
    model: model(),
    thinkingLevel: "off",
    modelRegistry: {
      find: () => model(),
      streamSimple: () => ({
        result: async () =>
          ({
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
            stopReason: "stop",
            timestamp: 0,
          }) satisfies AssistantMessage,
      }),
    },
    cwd: "/test/project",
    ui: { notify: mock((_message: string, _level?: string) => {}) },
  } as unknown as ExtensionContext;
  const pi = createMockPi();
  const record = pi.appendEntry as (customType: string, data?: unknown) => unknown;
  (pi as unknown as Record<string, unknown>).appendEntry = ((
    customType: string,
    data?: unknown
  ) => {
    manager.appendCustomEntry(customType, data);
    return record(customType, data);
  }) as ExtensionAPI["appendEntry"];
  return { sessionId, sessionPath, manager, ctx, pi, config };
}

/** Enqueue one real live block over the session's owned turns. */
function enqueueSavedWork(harness: Harness): void {
  const parsed = parseSessionFile(harness.sessionPath);
  const entryIds = parsed.entries
    .filter((entry) => entry.type === "message")
    .map((entry) => entry.id);
  const chunk = prepareLiveSourceChunk({
    entries: parsed.entries,
    entryIds,
    config: harness.config,
    boundaryId: entryIds.at(-1),
  });
  enqueueLiveBlock(harness.sessionId, {
    method: LIVE_EXTRACTION_METHOD,
    session_id: harness.sessionId,
    source_session_file: harness.sessionPath,
    block_id: liveBlockIdFor(harness.sessionId, entryIds.at(-1) as string),
    extraction_id: "2026-01-01T00-00-00.000Z-reused",
    start_entry_id: entryIds[0] as string,
    end_entry_id: entryIds.at(-1) as string,
    current_anchor_entry_id: entryIds.at(-1) as string,
    native_entry_ids: entryIds,
    cwd: parsed.header.cwd,
    bank_id: harness.config.bankId,
    source_chunk: chunk,
    request: { model: "faux-model", provider: "faux", api: "faux" },
    created_at: new Date().toISOString(),
  });
}

function recordedMethod(harness: Harness) {
  return getRecordedExtractionMethodResult(parseSessionFile(harness.sessionPath).entries);
}

/** Reproduce the saved state left by a method-changed block before enrollment. */
function blockSavedWorkAsMethodChanged(harness: Harness): string {
  const blockId = loadLiveQueue(harness.sessionId).blocks[0]?.block_id;
  if (!blockId) throw new Error("expected a queued block");
  markLiveBlockBlocked(
    harness.sessionId,
    blockId,
    "The source session no longer selects main-agent-live"
  );
  return blockId;
}

function metaEntryCount(harness: Harness): number {
  return parseSessionFile(harness.sessionPath).entries.filter(
    (entry) => entry.type === "custom" && entry.customType === "hindsight-meta"
  ).length;
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timed out waiting for runtime work");
}

/**
 * Fail the next enrollment write once, the way an EACCES on the session file
 * would. Later writes pass through to the real `appendEntry`.
 */
function failNextMetaAppend(harness: Harness): { failed: () => boolean } {
  const original = harness.pi.appendEntry.bind(harness.pi);
  let failed = false;
  harness.pi.appendEntry = ((customType: string, data?: unknown) => {
    if (customType === "hindsight-meta" && !failed) {
      failed = true;
      throw new Error("EACCES: metadata write denied");
    }
    return original(customType, data);
  }) as ExtensionAPI["appendEntry"];
  return { failed: () => failed };
}

/** Rejections escaping the runtime surface on a later turn of the event loop. */
async function collectUnhandledRejections(run: () => Promise<void>): Promise<unknown[]> {
  const rejections: unknown[] = [];
  const listener = (reason: unknown) => rejections.push(reason);
  process.on("unhandledRejection", listener);
  try {
    await run();
    await new Promise((resolve) => setTimeout(resolve, 50));
  } finally {
    process.off("unhandledRejection", listener);
  }
  return rejections;
}

async function waitForTerminalBlock(harness: Harness): Promise<void> {
  await waitFor(() =>
    loadLiveQueue(harness.sessionId).blocks.every(
      (block) =>
        block.status === "complete" || block.status === "failed" || block.status === "blocked"
    )
  );
  // The claim is released in the pass's finally block, after the queue settled.
  await waitFor(() => readActiveClaim(harness.sessionId) === null);
}

/** Let a pass that stops at a pause or empty-queue gate finish and release. */
async function settlePass(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 50));
}

function start(harness: Harness) {
  return registerLiveExtraction({
    pi: harness.pi,
    config: harness.config,
    client: fakeClient(),
    isReady: () => true,
  });
}

describe("a session with saved live work and no recorded selection", () => {
  it("enrolls the configured default at the first extraction attempt", async () => {
    const harness = makeHarness();
    enqueueSavedWork(harness);
    const runtime = start(harness);

    expect(recordedMethod(harness)).toEqual({ status: "unset" });
    // Saved work is a new session's work: processing enrolls, then completes.
    runtime.requestProcessing(harness.sessionId, harness.ctx);
    await waitForTerminalBlock(harness);

    expect(loadLiveQueue(harness.sessionId).blocks[0]?.status).toBe("complete");
    expect(recordedMethod(harness)).toEqual({ status: "valid", method: LIVE_EXTRACTION_METHOD });
    expect(metaEntryCount(harness)).toBe(1);
  });

  it("enrolls a non-live default and then blocks saved live work as method-changed", async () => {
    const harness = makeHarness({ config: { defaultExtractionMethod: "retain" } });
    enqueueSavedWork(harness);
    const runtime = start(harness);

    runtime.requestProcessing(harness.sessionId, harness.ctx);
    await waitForTerminalBlock(harness);

    expect(recordedMethod(harness)).toEqual({ status: "valid", method: "retain" });
    expect(metaEntryCount(harness)).toBe(1);
    const block = loadLiveQueue(harness.sessionId).blocks[0];
    expect(block?.status).toBe("blocked");
    expect(block?.error).toContain("no longer selects main-agent-live");
  });
});

describe("an explicitly selected session", () => {
  it("keeps a live selection without re-enrolling", async () => {
    const harness = makeHarness({ meta: { extractionMethod: LIVE_EXTRACTION_METHOD } });
    enqueueSavedWork(harness);
    const runtime = start(harness);

    runtime.requestProcessing(harness.sessionId, harness.ctx);
    await waitForTerminalBlock(harness);

    expect(loadLiveQueue(harness.sessionId).blocks[0]?.status).toBe("complete");
    expect(recordedMethod(harness)).toEqual({ status: "valid", method: LIVE_EXTRACTION_METHOD });
    expect(metaEntryCount(harness)).toBe(1);
  });

  it("keeps a retain selection and blocks saved live work", async () => {
    const harness = makeHarness({ meta: { extractionMethod: "retain" } });
    enqueueSavedWork(harness);
    const runtime = start(harness);

    runtime.requestProcessing(harness.sessionId, harness.ctx);
    await waitForTerminalBlock(harness);

    expect(recordedMethod(harness)).toEqual({ status: "valid", method: "retain" });
    expect(metaEntryCount(harness)).toBe(1);
    const block = loadLiveQueue(harness.sessionId).blocks[0];
    expect(block?.status).toBe("blocked");
    expect(block?.error).toContain("no longer selects main-agent-live");
  });

  it("keeps a malformed selection and blocks saved live work", async () => {
    const harness = makeHarness({ meta: { extractionMethod: "not-a-method" } });
    enqueueSavedWork(harness);
    const runtime = start(harness);

    runtime.requestProcessing(harness.sessionId, harness.ctx);
    await waitForTerminalBlock(harness);

    expect(recordedMethod(harness)).toEqual({ status: "invalid", value: "not-a-method" });
    expect(metaEntryCount(harness)).toBe(1);
    expect(loadLiveQueue(harness.sessionId).blocks[0]?.status).toBe("blocked");
  });
});

describe("enrollment at the first attempt", () => {
  it("happens once and is not repeated by a later attempt", async () => {
    const harness = makeHarness();
    enqueueSavedWork(harness);
    const runtime = start(harness);

    runtime.requestProcessing(harness.sessionId, harness.ctx);
    await waitForTerminalBlock(harness);
    expect(metaEntryCount(harness)).toBe(1);

    // The next pass reads the recorded value and appends nothing.
    runtime.requestProcessing(harness.sessionId, harness.ctx);
    expect(metaEntryCount(harness)).toBe(1);
    await waitForTerminalBlock(harness);
    expect(metaEntryCount(harness)).toBe(1);
  });
});

describe("enrollment timing", () => {
  it("does not enroll during a paused pass, then uses the default at the first real attempt", async () => {
    const harness = makeHarness({ config: { extractionPause: true } });
    enqueueSavedWork(harness);
    const runtime = start(harness);

    runtime.requestProcessing(harness.sessionId, harness.ctx);
    await settlePass();

    expect(recordedMethod(harness)).toEqual({ status: "unset" });
    expect(metaEntryCount(harness)).toBe(0);
    expect(loadLiveQueue(harness.sessionId).blocks[0]?.status).toBe("reserved");
    expect(readActiveClaim(harness.sessionId)).toBeNull();

    // The default changed while paused: the first real attempt enrolls the
    // value configured then, not the one from the paused pass.
    harness.config.defaultExtractionMethod = "retain";
    harness.config.extractionPause = false;
    runtime.requestProcessing(harness.sessionId, harness.ctx);
    await waitForTerminalBlock(harness);

    expect(recordedMethod(harness)).toEqual({ status: "valid", method: "retain" });
    expect(metaEntryCount(harness)).toBe(1);
    const block = loadLiveQueue(harness.sessionId).blocks[0];
    expect(block?.status).toBe("blocked");
    expect(block?.error).toContain("no longer selects main-agent-live");
  });

  it("does not enroll on an empty queue", async () => {
    const harness = makeHarness();
    const runtime = start(harness);

    runtime.requestProcessing(harness.sessionId, harness.ctx);
    await settlePass();

    expect(recordedMethod(harness)).toEqual({ status: "unset" });
    expect(metaEntryCount(harness)).toBe(0);
    expect(readActiveClaim(harness.sessionId)).toBeNull();
  });

  it("does not enroll while another holder owns the claim", async () => {
    const harness = makeHarness();
    enqueueSavedWork(harness);
    const acquired = acquireClaim(harness.sessionId, "2026-01-01T00-00-00.000Z-other");
    if (acquired.status !== "acquired") {
      throw new Error(`expected to acquire the claim, got ${acquired.status}`);
    }
    const runtime = start(harness);

    try {
      runtime.requestProcessing(harness.sessionId, harness.ctx);
      await settlePass();

      expect(recordedMethod(harness)).toEqual({ status: "unset" });
      expect(metaEntryCount(harness)).toBe(0);
      expect(loadLiveQueue(harness.sessionId).blocks[0]?.status).toBe("reserved");
    } finally {
      releaseClaim(harness.sessionId, acquired.claim);
    }
  });

  it("enrolls and runs an explicit single block while paused", async () => {
    const harness = makeHarness({ config: { extractionPause: true } });
    enqueueSavedWork(harness);
    const blockId = loadLiveQueue(harness.sessionId).blocks[0]?.block_id;
    if (!blockId) throw new Error("expected a queued block");
    const runtime = start(harness);

    runtime.requestExtractOne(harness.sessionId, harness.ctx, blockId);
    await waitForTerminalBlock(harness);

    expect(loadLiveQueue(harness.sessionId).blocks[0]?.status).toBe("complete");
    expect(recordedMethod(harness)).toEqual({ status: "valid", method: LIVE_EXTRACTION_METHOD });
    expect(metaEntryCount(harness)).toBe(1);
  });
});

describe("authoritative current source metadata", () => {
  for (const selection of ["retain", "not-a-method"] as const) {
    it(`preserves a current source selection written by another manager: ${selection}`, async () => {
      const harness = makeHarness();
      enqueueSavedWork(harness);
      const other = SessionManager.open(harness.sessionPath);
      other.appendCustomEntry("hindsight-meta", { extractionMethod: selection });
      const before = recordedMethod(harness);
      const runtime = start(harness);

      runtime.requestProcessing(harness.sessionId, harness.ctx);
      await waitForTerminalBlock(harness);

      expect(recordedMethod(harness)).toEqual(before);
      expect(metaEntryCount(harness)).toBe(1);
      const block = loadLiveQueue(harness.sessionId).blocks[0];
      expect(block?.status).toBe("blocked");
      expect(block?.error).toContain("no longer selects main-agent-live");
    });
  }

  it("preserves a current source opt-out written by another manager", async () => {
    const harness = makeHarness();
    enqueueSavedWork(harness);
    const other = SessionManager.open(harness.sessionPath);
    other.appendCustomEntry("hindsight-meta", { retained: false });
    const runtime = start(harness);

    runtime.requestProcessing(harness.sessionId, harness.ctx);
    await waitForTerminalBlock(harness);

    const block = loadLiveQueue(harness.sessionId).blocks[0];
    expect(block?.status).toBe("blocked");
    expect(block?.error).toContain("does not allow retention");
    const metas = parseSessionFile(harness.sessionPath)
      .entries.filter((entry) => entry.type === "custom" && entry.customType === "hindsight-meta")
      .map((entry) => entry.data as Record<string, unknown>);
    expect(metas.at(-1)).toMatchObject({
      retained: false,
      extractionMethod: LIVE_EXTRACTION_METHOD,
    });
  });
});

describe("enrollment heals a blocked method-changed block", () => {
  it("recovers a queue head already blocked because the selection was unset", async () => {
    const harness = makeHarness();
    enqueueSavedWork(harness);
    const blockId = blockSavedWorkAsMethodChanged(harness);
    expect(recordedMethod(harness)).toEqual({ status: "unset" });
    const runtime = start(harness);

    runtime.requestProcessing(harness.sessionId, harness.ctx);
    await waitFor(
      () =>
        loadLiveQueue(harness.sessionId).blocks.find((block) => block.block_id === blockId)
          ?.status === "complete"
    );
    await waitFor(() => readActiveClaim(harness.sessionId) === null);

    expect(recordedMethod(harness)).toEqual({ status: "valid", method: LIVE_EXTRACTION_METHOD });
    expect(metaEntryCount(harness)).toBe(1);
  });

  it("recovers an explicitly targeted blocked block the same way", async () => {
    const harness = makeHarness();
    enqueueSavedWork(harness);
    const blockId = blockSavedWorkAsMethodChanged(harness);
    expect(recordedMethod(harness)).toEqual({ status: "unset" });
    const runtime = start(harness);

    runtime.requestExtractOne(harness.sessionId, harness.ctx, blockId);
    await waitFor(
      () =>
        loadLiveQueue(harness.sessionId).blocks.find((block) => block.block_id === blockId)
          ?.status === "complete"
    );
    await waitFor(() => readActiveClaim(harness.sessionId) === null);

    expect(recordedMethod(harness)).toEqual({ status: "valid", method: LIVE_EXTRACTION_METHOD });
    expect(metaEntryCount(harness)).toBe(1);
  });
});

describe("an enrollment write failure", () => {
  it("preserves the saved work and releases the session for a later pass", async () => {
    const harness = makeHarness();
    enqueueSavedWork(harness);
    const runtime = start(harness);
    const append = failNextMetaAppend(harness);

    const rejections = await collectUnhandledRejections(async () => {
      runtime.requestProcessing(harness.sessionId, harness.ctx);
      await waitFor(() => append.failed());
      // The pass released the claim and the running slot despite the failure.
      await waitFor(() => readActiveClaim(harness.sessionId) === null);
    });

    expect(rejections).toEqual([]);
    expect(recordedMethod(harness)).toEqual({ status: "unset" });
    expect(metaEntryCount(harness)).toBe(0);
    const blocks = loadLiveQueue(harness.sessionId).blocks;
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.status).toBe("reserved");
  });

  it("completes the saved work once the session accepts writes again", async () => {
    const harness = makeHarness();
    enqueueSavedWork(harness);
    const runtime = start(harness);
    const append = failNextMetaAppend(harness);

    runtime.requestProcessing(harness.sessionId, harness.ctx);
    await waitFor(() => append.failed());
    await waitFor(() => readActiveClaim(harness.sessionId) === null);
    expect(loadLiveQueue(harness.sessionId).blocks[0]?.status).toBe("reserved");

    // The next pass retries enrollment and then runs the preserved work.
    runtime.requestProcessing(harness.sessionId, harness.ctx);
    await waitForTerminalBlock(harness);

    expect(loadLiveQueue(harness.sessionId).blocks[0]?.status).toBe("complete");
    expect(recordedMethod(harness)).toEqual({ status: "valid", method: LIVE_EXTRACTION_METHOD });
    expect(metaEntryCount(harness)).toBe(1);
  });
});
