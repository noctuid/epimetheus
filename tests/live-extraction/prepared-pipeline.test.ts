/**
 * Real-pipeline integration for prepared-body replay.
 *
 * Drives the production `processLiveQueue`/`runBlock` path with a warm frozen
 * capture whose prepared prefix is attached, and a provider boundary that calls
 * the request's own trusted `onPayload`. The captured MAIN body stays the
 * immutable anchor and the SDK-serialized minimal tail is appended whole.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, AssistantMessage, Context, Model } from "@earendil-works/pi-ai";
import { streamSimple as openaiChatStreamSimple } from "@earendil-works/pi-ai/api/openai-completions";
import type { ExtensionContext, ModelRegistry } from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { HindsightClientWrapper } from "../../src/client";
import type { HindsightConfig } from "../../src/config";
import { parseSessionFile, type SessionEntry } from "../../src/document";
import { getSessionExtractionDir } from "../../src/extraction/store";
import { formatLocalIso } from "../../src/extraction-usage";
import type { LiveStreamOptions } from "../../src/live-extraction/backend";
import type { LiveFrozenCapture, LiveRoutingProbe } from "../../src/live-extraction/capture";
import {
  LIVE_EXTRACTION_METHOD,
  type LiveBlockDescriptor,
} from "../../src/live-extraction/descriptor";
import { buildSourceMapping, processLiveQueue } from "../../src/live-extraction/pipeline";
import type { LivePreparedPrefixSnapshot } from "../../src/live-extraction/prepared-capture";
import {
  readLivePreparedSnapshot,
  writeLivePreparedSnapshot,
} from "../../src/live-extraction/prepared-snapshots";
import {
  type CapturedRoutingHeader,
  getReplayRoutingHeaders,
} from "../../src/live-extraction/routing";
import {
  getLiveRoutingRecordPath,
  readLiveRoutingRecord,
  writeLiveRoutingRecord,
} from "../../src/live-extraction/routing-store";
import { type LiveSourceEntry, prepareLiveSourceChunk } from "../../src/live-extraction/source";
import {
  enqueueLiveBlock,
  getLiveAttemptReportPath,
  getLiveLogPath,
  getLiveMethodDir,
  getLiveUsagePath,
  loadLiveQueue,
  loadLiveUsageReport,
  readLiveDescriptor,
  readLiveSnapshot,
  verifyLiveBlockSource,
} from "../../src/live-extraction/store";
import type { LiveSourceChunk } from "../../src/live-extraction/types";
import { markStartupReady, resetRuntimeState } from "../../src/runtime-state";
import { createMockContext, setupTempAgentDir, testConfig } from "../fixtures";

setupTempAgentDir("live-prepared-pipeline");

beforeEach(() => {
  resetRuntimeState();
  markStartupReady();
});

afterEach(() => resetRuntimeState());

function model(overrides: Partial<Model<Api>> = {}): Model<Api> {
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
    ...overrides,
  };
}

function anchoredModel(overrides: Partial<Model<Api>> = {}): Model<Api> {
  return model({
    compat: {
      supportsMidConvoSystemMessages: true,
      supportsMidConvoToolAdditions: true,
    } as unknown as Model<Api>["compat"],
    ...overrides,
  });
}

/** Anchor-capable OpenAI-completions model for the real-SDK serializer tests. */
function anchoredOpenAIModel(): Model<Api> {
  return anchoredModel({
    api: "openai-completions",
    reasoning: true,
    compat: {
      supportsMidConvoSystemMessages: true,
      supportsMidConvoToolAdditions: true,
      supportsReasoningEffort: true,
      maxTokensField: "max_completion_tokens",
    } as unknown as Model<Api>["compat"],
  });
}

function assistant(
  content: AssistantMessage["content"],
  options: { stopReason?: AssistantMessage["stopReason"] } = {}
): AssistantMessage {
  return {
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
    stopReason: options.stopReason ?? "stop",
    timestamp: Date.now(),
  };
}

function finalizeResponse(): AssistantMessage {
  return assistant([{ type: "text", text: JSON.stringify({ ops: [{ op: "finalize" }] }) }]);
}

function upsertResponse(): AssistantMessage {
  return assistant([
    {
      type: "text",
      text: JSON.stringify({
        ops: [
          {
            op: "upsert",
            memories: [
              {
                what: "new memory",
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
}

function errorResponse(): AssistantMessage {
  return assistant([{ type: "text", text: "" }], { stopReason: "error" });
}

function liveConfig(overrides: Partial<HindsightConfig> = {}): HindsightConfig {
  return { ...testConfig, defaultExtractionMethod: "main-agent-live", ...overrides };
}

function fakeClient(): HindsightClientWrapper {
  return {
    getBankExtractionInputs: async () => ({
      success: true,
      inputs: { retainMission: "Remember durable facts.", entityLabels: [] },
    }),
  } as unknown as HindsightClientWrapper;
}

interface ProviderCall {
  context: Context;
  options: Record<string, unknown>;
  merged?: Record<string, unknown>;
}

interface Harness {
  sessionId: string;
  sessionPath: string;
  descriptor: LiveBlockDescriptor;
  ctx: ExtensionContext;
  config: HindsightConfig;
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
  provider: { streamSimple: (...args: unknown[]) => unknown },
  options: { preparedSnapshot?: boolean; providerErrorOnly?: boolean } = {}
): Harness {
  const dir = makeTempDir("live-prepared-pipeline-");
  const manager = SessionManager.create("/test/project", dir);
  const sessionId = manager.getSessionId();
  manager.appendCustomEntry("hindsight-meta", {
    retained: true,
    extractionMethod: LIVE_EXTRACTION_METHOD,
  });
  manager.appendMessage(
    options.providerErrorOnly
      ? errorResponse()
      : {
          role: "user",
          content: [{ type: "text", text: "Hello world" }],
          timestamp: Date.now(),
        }
  );
  const sessionPath = manager.getSessionFile();
  if (!sessionPath) throw new Error("expected a persisted session file");
  const config = liveConfig();
  const parsed = parseSessionFile(sessionPath);
  const nativeEntryIds = parsed.entries
    .filter((entry) => entry.type === "message" && entry.message)
    .map((entry) => entry.id);
  const chunk = prepareLiveSourceChunk({
    entries: parsed.entries,
    entryIds: nativeEntryIds,
    config,
  });
  const descriptor: LiveBlockDescriptor = {
    method: LIVE_EXTRACTION_METHOD,
    session_id: sessionId,
    source_session_file: sessionPath,
    block_id: "prepared-block",
    extraction_id: "2026-01-01T00-00-00.000Z-deadbeef",
    start_entry_id: nativeEntryIds[0] as string,
    end_entry_id: nativeEntryIds.at(-1) as string,
    current_anchor_entry_id: nativeEntryIds.at(-1) as string,
    native_entry_ids: nativeEntryIds,
    cwd: parsed.header.cwd,
    bank_id: config.bankId,
    source_chunk: chunk,
    request: { model: "faux-model", provider: "faux" },
    created_at: new Date().toISOString(),
    ...(options.preparedSnapshot ? { prepared_snapshot: true } : {}),
  } as LiveBlockDescriptor;
  enqueueLiveBlock(sessionId, descriptor);

  const ctx = createMockContext({ _sessionId: sessionId });
  const ctxRecord = ctx as unknown as Record<string, unknown>;
  ctxRecord.model = model();
  ctxRecord.thinkingLevel = "off";
  ctxRecord.modelRegistry = {
    find: () => model(),
    streamSimple: provider.streamSimple,
  } as unknown as ModelRegistry;

  return { sessionId, sessionPath, descriptor, ctx, config };
}

function frozenCapture(
  harness: Harness,
  provider: { streamSimple: (...args: unknown[]) => unknown },
  prepared: LivePreparedPrefixSnapshot | undefined,
  options: {
    reconstructed?: boolean;
    routing?: CapturedRoutingHeader;
    streamOptions?: LiveStreamOptions;
    model?: Model<Api>;
    probe?: Partial<LiveRoutingProbe>;
  } = {}
): LiveFrozenCapture {
  const frozenModel = options.model ?? anchoredModel();
  const capture: LiveFrozenCapture = {
    context: {
      messages: [
        {
          role: "system",
          content: options.reconstructed ? "RECONSTRUCTED" : "CAPTURE-CONTEXT",
          timestamp: 0,
        },
        { role: "user", content: "CAPTURE-USER", timestamp: 1 },
      ],
    },
    model: frozenModel,
    streamOptions: { sessionId: harness.sessionId, ...(options.streamOptions ?? {}) },
    registry: {
      find: () => frozenModel,
      streamSimple: provider.streamSimple,
    } as unknown as ModelRegistry,
    metadata: { model: "faux-model", provider: "faux" },
    warnings: [],
    // Capture-time gates: the header hook ran, and only a run whose capture
    // succeeded ever saw the allowlisted header.
    routingProbe: {
      headersHook: true,
      headerAtHook: options.routing !== undefined,
      headerAtPairing: options.routing !== undefined,
      modelAtHook: true,
      sessionAtHook: true,
      paired: options.routing !== undefined,
      ...options.probe,
    },
  };
  if (prepared)
    (capture as { preparedPrefix?: LivePreparedPrefixSnapshot }).preparedPrefix = prepared;
  if (options.routing) capture.routingHeader = options.routing;
  return capture;
}

function preparedSnapshot(
  harness: Harness,
  overrides: Partial<LivePreparedPrefixSnapshot> = {}
): LivePreparedPrefixSnapshot {
  const descriptor = harness.descriptor;
  return {
    version: 1,
    model: { provider: "faux", id: "faux-model", api: "faux" },
    sourceSessionId: harness.sessionId,
    sessionId: "logical-cache",
    payload: {
      model: "faux-model",
      messages: [
        { role: "system", content: "PREPARED-SYSTEM" },
        { role: "user", content: "PREPARED-USER" },
      ],
      tool_choice: "none",
    },
    capturedAt: new Date().toISOString(),
    finalAssistant: assistant([{ type: "text", text: "FINAL-ASSISTANT" }]),
    scope: {
      sessionId: harness.sessionId,
      startEntryId: descriptor.start_entry_id,
      endEntryId: descriptor.end_entry_id,
      nativeEntryIds: [...descriptor.native_entry_ids],
    },
    ...overrides,
  };
}

/**
 * A request-boundary provider fixture: it takes the typed call options, passes
 * them through to `onPayload`, and returns a scripted reply. It deliberately
 * does not synthesize any provider serialization; the actual serializer proof
 * lives in the real-SDK test.
 */
function makeProvider(responses: AssistantMessage[]): {
  calls: ProviderCall[];
  provider: { streamSimple: (...args: unknown[]) => unknown };
} {
  const calls: ProviderCall[] = [];
  let index = 0;
  const provider = {
    streamSimple: (providerModel: unknown, context: unknown, options: unknown) => ({
      result: async () => {
        const typedContext = context as Context;
        const typedOptions = (options ?? {}) as Record<string, unknown> & {
          onPayload?: (payload: unknown, model: unknown) => unknown;
        };
        const merged = typedOptions.onPayload
          ? ((await typedOptions.onPayload(
              { messages: structuredClone(typedContext.messages) },
              providerModel
            )) as Record<string, unknown> | undefined)
          : undefined;
        calls.push({
          context: structuredClone(typedContext),
          options: typedOptions,
          ...(merged !== undefined ? { merged } : {}),
        });
        const message = responses[index];
        index += 1;
        if (!message) throw new Error("no more scripted responses");
        return message;
      },
    }),
  };
  return { calls, provider };
}

/**
 * A provider boundary that uses the installed SDK's openai-completions
 * serializer to build the real provider body, then runs the pipeline's own
 * `onPayload` and captures the merged result. The SDK's pre-transport throw only
 * prevents the network call; no serialization is reimplemented here.
 */
function makeSdkProvider(responses: AssistantMessage[]): {
  calls: ProviderCall[];
  provider: { streamSimple: (...args: unknown[]) => unknown };
} {
  const calls: ProviderCall[] = [];
  let index = 0;
  const provider = {
    streamSimple: (providerModel: unknown, context: unknown, options: unknown) => {
      const typedContext = context as Context;
      const typedOptions = (options ?? {}) as Record<string, unknown> & {
        onPayload?: (payload: unknown, model: unknown) => unknown;
      };
      const captured = new Promise<Record<string, unknown> | undefined>((resolve) => {
        try {
          openaiChatStreamSimple(
            providerModel as never,
            { messages: typedContext.messages } as never,
            {
              ...typedOptions,
              apiKey: "test",
              onPayload: async (params: unknown, model: unknown) => {
                const result = typedOptions.onPayload
                  ? await typedOptions.onPayload(params, model)
                  : params;
                resolve(result as Record<string, unknown>);
                throw new Error("captured before transport");
              },
            } as never
          );
        } catch {
          // A synchronous serializer error stops the request before transport.
          resolve(undefined);
        }
      });
      return {
        result: async () => {
          // Wait for the SDK serializer's `onPayload` before recording the body.
          const merged = await captured;
          calls.push({
            context: structuredClone(typedContext),
            options: typedOptions,
            ...(merged !== undefined ? { merged } : {}),
          });
          const message = responses[index];
          index += 1;
          if (!message) throw new Error("no more scripted responses");
          return message;
        },
      };
    },
  };
  return { calls, provider };
}

function messagesOf(merged: Record<string, unknown> | undefined): Array<Record<string, unknown>> {
  const messages = merged?.messages;
  if (!Array.isArray(messages)) throw new Error("expected a merged messages array");
  return messages as Array<Record<string, unknown>>;
}

describe("prepared-body pipeline replay", () => {
  it("replays the exact captured body with the final assistant and instruction tail", async () => {
    const { calls, provider } = makeProvider([finalizeResponse()]);
    const harness = makeHarness(provider);
    const frozen = frozenCapture(harness, provider, preparedSnapshot(harness));

    const result = await processLiveQueue({
      sessionId: harness.sessionId,
      sessionPath: harness.sessionPath,
      config: harness.config,
      client: fakeClient(),
      ctx: harness.ctx,
      getFrozenCapture: () => frozen,
      maxRequests: 1,
    });

    expect(result.processed).toBe(1);
    expect(calls).toHaveLength(1);
    const merged = messagesOf(calls[0]?.merged);
    expect(merged[0]).toEqual({ role: "system", content: "PREPARED-SYSTEM" });
    expect(merged[1]).toEqual({ role: "user", content: "PREPARED-USER" });
    expect(merged[2]?.role).toBe("assistant");
    expect(merged[2]?.content).toEqual([{ type: "text", text: "FINAL-ASSISTANT" }]);
    // The tail is the extraction instruction (policy, batch protocol, schemas).
    expect(merged[3]?.role).toBe("user");
    expect(merged[3]?.toolsAdded).toBeUndefined();
    // Captured generation control is dropped; the original logical cache id is
    // replayed instead of the current context id.
    expect(merged).toHaveLength(4);
    expect(calls[0]?.merged?.tool_choice).toBeUndefined();
    expect(calls[0]?.options.sessionId).toBe("logical-cache");
    // The SDK-serialized tail is minimal: the eligible evidence is present only
    // because the immutable prepared body supplies it.
    expect(calls[0]?.context.messages[0]?.role).toBe("assistant");
    expect(JSON.stringify(calls[0]?.context.messages)).not.toContain("PREPARED-USER");
    // The appended extraction suffix carries the source map; the immutable
    // prepared prefix above is untouched.
    const suffix = JSON.stringify(calls[0]?.context.messages.at(-1));
    expect(suffix).toContain("Source map for the current run:");
    expect(suffix).toContain("Hello world");
    // The policy and the exact schemas travel as text, not declarations.
    expect(suffix).toContain("Reply with ordinary text containing exactly one JSON batch");
    expect(suffix).toContain("hindsight_finalize_turn");
  });

  it("persists per-request usage with the physical model and embeds it in review.md", async () => {
    const { provider } = makeProvider([finalizeResponse()]);
    const harness = makeHarness(provider);
    const frozen = frozenCapture(harness, provider, undefined);

    const result = await processLiveQueue({
      sessionId: harness.sessionId,
      sessionPath: harness.sessionPath,
      config: harness.config,
      client: fakeClient(),
      ctx: harness.ctx,
      getFrozenCapture: () => frozen,
    });
    expect(result.processed).toBe(1);

    const extractionId = loadLiveQueue(harness.sessionId).extraction_id;
    const report = loadLiveUsageReport(harness.sessionId, extractionId);
    expect(report?.method).toBe("main-agent-live");
    expect(report?.actors).toHaveLength(1);
    expect(report?.actors[0]?.actorId).toBe(harness.descriptor.block_id);
    expect(report?.actors[0]?.requests[0]?.requestId).toBe("1/1");
    // The physical request model, not the response/current context model.
    expect(report?.actors[0]?.requests[0]?.model).toEqual({
      provider: "faux",
      id: "faux-model",
      api: "faux",
    });
    expect(report?.actors[0]?.requests[0]?.usage?.input).toBe(1);
    expect(report?.extractorsTotal.reported).toBe(1);

    const review = readFileSync(join(getLiveMethodDir(harness.sessionId), "review.md"), "utf8");
    expect(review).toContain("## Extraction usage");
    expect(review).toContain("faux/faux-model (faux)");
  });

  it("keeps failed-attempt SDK metrics in the durable report and review", async () => {
    const { provider } = makeProvider([upsertResponse(), errorResponse()]);
    const harness = makeHarness(provider);
    const frozen = frozenCapture(harness, provider, undefined);

    const result = await processLiveQueue({
      sessionId: harness.sessionId,
      sessionPath: harness.sessionPath,
      config: harness.config,
      client: fakeClient(),
      ctx: harness.ctx,
      getFrozenCapture: () => frozen,
      maxProviderRetries: 0,
    });
    expect(result.processed).toBe(0);
    expect(result.failed).toBe(1);
    expect(result.paused).toBe(true);

    const extractionId = loadLiveQueue(harness.sessionId).extraction_id;
    const report = loadLiveUsageReport(harness.sessionId, extractionId);
    // Both the tool round and the failed request are recorded before failure.
    expect(report?.actors[0]?.totals.requests).toBe(2);
    expect(report?.actors[0]?.totals.reported).toBe(2);
    // A failed block does not block the usage report from being reviewable.
    const review = readFileSync(join(getLiveMethodDir(harness.sessionId), "review.md"), "utf8");
    expect(review).toContain("## Extraction usage");
  });

  it("keeps every batch round ordered across multiple requests", async () => {
    const { calls, provider } = makeProvider([upsertResponse(), finalizeResponse()]);
    const harness = makeHarness(provider);
    const frozen = frozenCapture(harness, provider, preparedSnapshot(harness));

    const result = await processLiveQueue({
      sessionId: harness.sessionId,
      sessionPath: harness.sessionPath,
      config: harness.config,
      client: fakeClient(),
      ctx: harness.ctx,
      getFrozenCapture: () => frozen,
    });

    expect(result.processed).toBe(1);
    expect(calls).toHaveLength(2);
    const second = messagesOf(calls[1]?.merged);
    // prefix (2) + final assistant + instruction + round-1 assistant + its
    // batch feedback.
    expect(second).toHaveLength(6);
    expect(second[4]?.role).toBe("assistant");
    const assistantText = (second[4]?.content as Array<{ type: string; text?: string }>)[0];
    expect(assistantText?.type).toBe("text");
    expect(assistantText?.text).toContain('"op":"upsert"');
    expect(second[5]?.role).toBe("user");
    expect(JSON.stringify(second[5]?.content)).toContain("state: 1 staged");
  });

  it("falls back to reconstruction before any request when the scope does not match", async () => {
    const { calls, provider } = makeProvider([finalizeResponse()]);
    const harness = makeHarness(provider);
    const mismatched = preparedSnapshot(harness, {
      scope: {
        sessionId: harness.sessionId,
        startEntryId: "other-start",
        endEntryId: "other-end",
        nativeEntryIds: ["other-start", "other-end"],
      },
    });
    const frozen = frozenCapture(harness, provider, mismatched, { reconstructed: true });

    const result = await processLiveQueue({
      sessionId: harness.sessionId,
      sessionPath: harness.sessionPath,
      config: harness.config,
      client: fakeClient(),
      ctx: harness.ctx,
      getFrozenCapture: () => frozen,
      maxRequests: 1,
    });

    expect(result.processed).toBe(1);
    expect(calls).toHaveLength(1);
    // The payload hook only observes the body; the reconstructed context is sent
    // unchanged, so the captured prepared prefix was never replayed.
    const merged = messagesOf(calls[0]?.merged);
    expect(merged).toHaveLength(calls[0]?.context.messages.length ?? -1);
    expect(merged[0]).toMatchObject({ role: "system", content: "RECONSTRUCTED" });
    const messages = calls[0]?.context.messages ?? [];
    expect(messages[0]?.role).toBe("system");
    expect((messages[0] as { content?: string }).content).toBe("RECONSTRUCTED");
  });

  it("overlays actual SDK-serialized generation controls on the copied main body", async () => {
    const { calls, provider } = makeSdkProvider([finalizeResponse()]);
    const harness = makeHarness(provider);
    const prepared = preparedSnapshot(harness, {
      model: { provider: "faux", id: "faux-model", api: "openai-completions" },
      payload: {
        model: "faux-model",
        messages: [
          { role: "system", content: "PREPARED-SYSTEM" },
          { role: "user", content: "PREPARED-USER" },
        ],
        max_completion_tokens: 100,
        temperature: 0.9,
        reasoning_effort: "high",
        prompt_cache_key: "foreground-cache",
        tool_choice: "none",
        tools: [{ name: "codemode" }],
      },
    });
    const frozen = frozenCapture(harness, provider, prepared, {
      model: anchoredOpenAIModel(),
      streamOptions: {
        maxTokens: 4000,
        temperature: 0.2,
        reasoning: "low",
        samplingParams: { top_p: 0.5 },
      },
    });

    await processLiveQueue({
      sessionId: harness.sessionId,
      sessionPath: harness.sessionPath,
      config: harness.config,
      client: fakeClient(),
      ctx: harness.ctx,
      getFrozenCapture: () => frozen,
      maxRequests: 1,
    });

    const merged = calls[0]?.merged;
    // Values come from the installed SDK serializer, not a test-side mapping.
    expect(merged?.max_completion_tokens).toBe(4000);
    expect(merged?.temperature).toBe(0.2);
    expect(merged?.reasoning_effort).toBe("low");
    expect(merged?.top_p).toBe(0.5);
    // Protected fields and the tool schema stay provider-exact.
    expect(merged?.model).toBe("faux-model");
    expect(merged?.prompt_cache_key).toBe("foreground-cache");
    expect(merged?.tools).toEqual([{ name: "codemode" }]);
    expect("tool_choice" in (merged ?? {})).toBe(false);
    // The wrapper replacement is real: the captured prefix is present and only
    // the SDK-serialized tail is appended, so passing options cannot hide it.
    const messages = messagesOf(merged);
    expect(messages[0]).toEqual({ role: "system", content: "PREPARED-SYSTEM" });
    expect(messages[1]).toEqual({ role: "user", content: "PREPARED-USER" });
    expect(messages.length).toBeGreaterThan(2);
    expect(JSON.stringify(messages.slice(2))).toContain("FINAL-ASSISTANT");
  });

  it("reports generation-control differences once per attempt", async () => {
    const { provider } = makeSdkProvider([upsertResponse(), finalizeResponse()]);
    const harness = makeHarness(provider);
    const prepared = preparedSnapshot(harness, {
      model: { provider: "faux", id: "faux-model", api: "openai-completions" },
      payload: {
        model: "faux-model",
        messages: [{ role: "user", content: "PREPARED-USER" }],
        max_completion_tokens: 100,
      },
    });
    const frozen = frozenCapture(harness, provider, prepared, {
      model: anchoredOpenAIModel(),
      streamOptions: { maxTokens: 4000 },
    });

    await processLiveQueue({
      sessionId: harness.sessionId,
      sessionPath: harness.sessionPath,
      config: harness.config,
      client: fakeClient(),
      ctx: harness.ctx,
      getFrozenCapture: () => frozen,
    });

    const log = readFileSync(getLiveLogPath(harness.sessionId), "utf8");
    const reports = log.split("\n").filter((line) => line.includes("generation controls differ"));
    expect(reports).toHaveLength(1);
    // Content-free: the report names the overridden key, never its value.
    expect(reports[0]).toContain("max_completion_tokens");
    expect(reports[0]).not.toContain("4000");
  });

  it("uses the frozen context when no prepared prefix is attached", async () => {
    const { calls, provider } = makeProvider([finalizeResponse()]);
    const harness = makeHarness(provider);
    const frozen = frozenCapture(harness, provider, undefined);

    const result = await processLiveQueue({
      sessionId: harness.sessionId,
      sessionPath: harness.sessionPath,
      config: harness.config,
      client: fakeClient(),
      ctx: harness.ctx,
      getFrozenCapture: () => frozen,
      maxRequests: 1,
    });

    expect(result.processed).toBe(1);
    // Observed but unchanged: no prepared body was replayed over the context.
    expect(messagesOf(calls[0]?.merged)).toHaveLength(calls[0]?.context.messages.length ?? -1);
    expect(loadLiveQueue(harness.sessionId).blocks[0]?.status).toBe("complete");
    // The reconstruction path is measured too, and no routing header was sent.
    const run = readFileSync(
      getLiveAttemptReportPath(harness.sessionId, harness.descriptor.block_id, 1),
      "utf8"
    );
    expect(run).toMatch(
      /- #1 · (replayed-body|tail-delta) · routing_observed=no · routing=absent · headers_hook=yes · header_at_hook=no · header_at_pairing=no · model_at_hook=yes · session_at_hook=yes · paired=no · session_match=n\/a · model_match=n\/a · cache_key=no · session=yes · msgs_sha256=[0-9a-f]{64} · body=\d+B/
    );
  });

  it("fails closed without committing when the provider ignores the payload hook", async () => {
    // A provider that never calls `onPayload` would send the tail-only context
    // without the captured prefix; the block must fail rather than adopt output.
    const calls: Context[] = [];
    const silentProvider = {
      streamSimple: (_model: unknown, context: unknown) => ({
        result: async () => {
          calls.push(structuredClone(context as Context));
          return finalizeResponse();
        },
      }),
    };
    const harness = makeHarness(silentProvider);
    const frozen = frozenCapture(harness, silentProvider, preparedSnapshot(harness));

    const result = await processLiveQueue({
      sessionId: harness.sessionId,
      sessionPath: harness.sessionPath,
      config: harness.config,
      client: fakeClient(),
      ctx: harness.ctx,
      getFrozenCapture: () => frozen,
      maxRequests: 1,
    });

    expect(result.failed).toBe(1);
    expect(loadLiveQueue(harness.sessionId).blocks[0]?.status).toBe("failed");
  });

  it("preserves the captured NW routing header on the prepared request", async () => {
    const { calls, provider } = makeProvider([finalizeResponse()]);
    const harness = makeHarness(provider);
    const frozen = frozenCapture(harness, provider, preparedSnapshot(harness), {
      routing: {
        value: "ROUTE-PREPARED",
        sessionId: harness.sessionId,
        model: { provider: "faux", id: "faux-model", api: "faux" },
      },
    });

    await processLiveQueue({
      sessionId: harness.sessionId,
      sessionPath: harness.sessionPath,
      config: harness.config,
      client: fakeClient(),
      ctx: harness.ctx,
      getFrozenCapture: () => frozen,
      maxRequests: 1,
    });

    const headers = calls[0]?.options.headers as Record<string, string> | undefined;
    expect(headers?.["X-NW-Conversation-ID"]).toBe("ROUTE-PREPARED");
  });

  it("reports a late-injected header as hook=no and pairing=yes", async () => {
    const { provider } = makeProvider([finalizeResponse()]);
    const harness = makeHarness(provider);
    // The shape `createLiveCapture` freezes when a later `before_provider_headers`
    // handler injected the header after our own handler ran: the capture paired
    // from the final assembly, even though our hook never saw it.
    const frozen = frozenCapture(harness, provider, preparedSnapshot(harness), {
      routing: {
        value: "ROUTE-INJECTED-LATE",
        sessionId: harness.sessionId,
        model: { provider: "faux", id: "faux-model", api: "faux" },
      },
      probe: { headerAtHook: false, headerAtPairing: true, paired: true },
    });

    await processLiveQueue({
      sessionId: harness.sessionId,
      sessionPath: harness.sessionPath,
      config: harness.config,
      client: fakeClient(),
      ctx: harness.ctx,
      getFrozenCapture: () => frozen,
      maxRequests: 1,
    });

    const run = readFileSync(
      getLiveAttemptReportPath(harness.sessionId, harness.descriptor.block_id, 1),
      "utf8"
    );
    // The two probes stay distinct in the rendering: our handler did not see the
    // header, but the payload stage did and it captured it.
    expect(run).toContain(
      "headers_hook=yes · header_at_hook=no · header_at_pairing=yes · " +
        "model_at_hook=yes · session_at_hook=yes · paired=yes · " +
        "session_match=yes · model_match=yes"
    );
    const extractionId = loadLiveQueue(harness.sessionId).extraction_id;
    const cacheDebug = loadLiveUsageReport(harness.sessionId, extractionId)?.actors[0]?.requests[0]
      ?.cacheDebug;
    expect(cacheDebug).toMatchObject({
      routingHeaderAtHook: false,
      routingHeaderAtPairing: true,
      routingPaired: true,
    });
  });

  it("prefers the RAM capture over the durable record", async () => {
    const { calls, provider } = makeProvider([finalizeResponse()]);
    const harness = makeHarness(provider);
    // A stale record from an earlier settlement must never override the capture
    // this process froze for the block.
    writeLiveRoutingRecord(harness.sessionId, harness.descriptor.block_id, {
      value: "ROUTE-FROM-DISK",
      sessionId: harness.sessionId,
      model: { provider: "faux", id: "faux-model", api: "faux" },
    });
    const frozen = frozenCapture(harness, provider, preparedSnapshot(harness), {
      routing: {
        value: "ROUTE-FROM-RAM",
        sessionId: harness.sessionId,
        model: { provider: "faux", id: "faux-model", api: "faux" },
      },
    });

    await processLiveQueue({
      sessionId: harness.sessionId,
      sessionPath: harness.sessionPath,
      config: harness.config,
      client: fakeClient(),
      ctx: harness.ctx,
      getFrozenCapture: () => frozen,
      maxRequests: 1,
    });

    const headers = calls[0]?.options.headers as Record<string, string> | undefined;
    expect(headers?.["X-NW-Conversation-ID"]).toBe("ROUTE-FROM-RAM");
    const run = readFileSync(
      getLiveAttemptReportPath(harness.sessionId, harness.descriptor.block_id, 1),
      "utf8"
    );
    expect(run).toContain("routing=present(ram)");
    // The warm capture refreshed the durable record, so a later redo or cold
    // start replays the same value.
    expect(
      readLiveRoutingRecord(harness.sessionId, harness.descriptor.block_id).capture?.value
    ).toBe("ROUTE-FROM-RAM");
  });

  it("records content-free cache diagnostics in attempt.md and usage.json", async () => {
    const { calls, provider } = makeProvider([finalizeResponse()]);
    const harness = makeHarness(provider);
    const prepared = preparedSnapshot(harness, {
      payload: {
        model: "faux-model",
        messages: [
          { role: "system", content: "PREPARED-SYSTEM" },
          { role: "user", content: "PREPARED-USER" },
        ],
        prompt_cache_key: "foreground-cache",
      },
    });
    const frozen = frozenCapture(harness, provider, prepared, {
      routing: {
        value: "ROUTE-DEBUG",
        sessionId: harness.sessionId,
        model: { provider: "faux", id: "faux-model", api: "faux" },
      },
    });

    const result = await processLiveQueue({
      sessionId: harness.sessionId,
      sessionPath: harness.sessionPath,
      config: harness.config,
      client: fakeClient(),
      ctx: harness.ctx,
      getFrozenCapture: () => frozen,
      maxRequests: 1,
    });
    expect(result.processed).toBe(1);

    // The digest covers only the outgoing item array; the size is the whole body.
    const merged = calls[0]?.merged;
    const expectedSha = createHash("sha256")
      .update(JSON.stringify(messagesOf(merged)))
      .digest("hex");
    const expectedBytes = Buffer.byteLength(JSON.stringify(merged), "utf8");

    const run = readFileSync(
      getLiveAttemptReportPath(harness.sessionId, harness.descriptor.block_id, 1),
      "utf8"
    );
    // The frozen task is shown before the model's output.
    expect(run.indexOf("## Extraction task")).toBeGreaterThan(-1);
    expect(run.indexOf("## Extraction task")).toBeLessThan(run.indexOf("## Request"));
    expect(run).toContain("## Cache debug");
    expect(run).toContain(
      `- #1 · replayed-body · routing_observed=yes · routing=present(ram) · ` +
        "headers_hook=yes · header_at_hook=yes · header_at_pairing=yes · " +
        "model_at_hook=yes · " +
        "session_at_hook=yes · paired=yes · session_match=yes · model_match=yes · " +
        `cache_key=yes · session=yes · msgs_sha256=${expectedSha} · body=${expectedBytes}B · ` +
        "usage=input=1 cacheRead=0 cacheWrite=0 output=1 reported"
    );

    const extractionId = loadLiveQueue(harness.sessionId).extraction_id;
    const request = loadLiveUsageReport(harness.sessionId, extractionId)?.actors[0]?.requests[0];
    expect(request?.usageReported).toBe(true);
    expect(request?.cacheDebug).toEqual({
      prefixReuse: "replayed-body",
      messagesSha256: expectedSha,
      bodyBytes: expectedBytes,
      routingHeader: true,
      routingHeaderSource: "ram",
      routingHeaderObserved: true,
      routingHeadersHook: true,
      routingHeaderAtHook: true,
      routingHeaderAtPairing: true,
      routingModelAtHook: true,
      routingSessionAtHook: true,
      routingPaired: true,
      routingSessionMatch: true,
      routingModelMatch: true,
      promptCacheKey: true,
      sessionId: true,
    });
  });

  it("never persists the routing header value in the cache diagnostics", async () => {
    const sentinel = "conv-SENTINEL-4f2a9c0d7e";
    const { calls, provider } = makeProvider([finalizeResponse()]);
    const harness = makeHarness(provider);
    const frozen = frozenCapture(harness, provider, preparedSnapshot(harness), {
      routing: {
        value: sentinel,
        sessionId: harness.sessionId,
        model: { provider: "faux", id: "faux-model", api: "faux" },
      },
    });

    const result = await processLiveQueue({
      sessionId: harness.sessionId,
      sessionPath: harness.sessionPath,
      config: harness.config,
      client: fakeClient(),
      ctx: harness.ctx,
      getFrozenCapture: () => frozen,
      maxRequests: 1,
    });
    expect(result.processed).toBe(1);

    // The header really rode the outgoing request...
    const headers = calls[0]?.options.headers as Record<string, string> | undefined;
    expect(headers?.["X-NW-Conversation-ID"]).toBe(sentinel);

    // ...but only its presence, source, and observation are reported, never its
    // value: no report, usage record, descriptor, or source chunk holds it.
    const run = readFileSync(
      getLiveAttemptReportPath(harness.sessionId, harness.descriptor.block_id, 1),
      "utf8"
    );
    const usageJson = readFileSync(
      getLiveUsagePath(harness.sessionId, loadLiveQueue(harness.sessionId).extraction_id),
      "utf8"
    );
    const descriptorJson = JSON.stringify(
      readLiveDescriptor(harness.sessionId, harness.descriptor.block_id)
    );
    for (const output of [run, usageJson, descriptorJson]) {
      expect(output).not.toContain(sentinel);
      expect(output).not.toContain("X-NW-Conversation-ID");
    }
    expect(run).toContain("routing_observed=yes");
    expect(run).toContain("routing=present(ram)");

    // The new content-free gates are reported, never the value behind them.
    expect(run).toContain(
      "headers_hook=yes · header_at_hook=yes · header_at_pairing=yes · " +
        "model_at_hook=yes · session_at_hook=yes · paired=yes"
    );
    const extractionId = loadLiveQueue(harness.sessionId).extraction_id;
    const cacheDebug = loadLiveUsageReport(harness.sessionId, extractionId)?.actors[0]?.requests[0]
      ?.cacheDebug;
    expect(cacheDebug).toMatchObject({
      routingHeadersHook: true,
      routingHeaderAtHook: true,
      routingHeaderAtPairing: true,
      routingModelAtHook: true,
      routingSessionAtHook: true,
      routingPaired: true,
      routingSessionMatch: true,
      routingModelMatch: true,
    });
    expect(JSON.stringify(cacheDebug)).not.toContain(sentinel);

    // The durable routing record is the only artifact allowed to hold the
    // value: it is what a reload or a new process replays from.
    expect(
      readFileSync(getLiveRoutingRecordPath(harness.sessionId, harness.descriptor.block_id), "utf8")
    ).toContain(sentinel);
    expect(
      readLiveRoutingRecord(harness.sessionId, harness.descriptor.block_id).capture?.value
    ).toBe(sentinel);
    // Every other persisted file in the session's extraction tree is clean.
    const extractionDir = getSessionExtractionDir(harness.sessionId);
    for (const relative of readdirSync(extractionDir, { recursive: true })) {
      const path = join(extractionDir, String(relative));
      if (path === getLiveRoutingRecordPath(harness.sessionId, harness.descriptor.block_id))
        continue;
      if (!statSync(path).isFile()) continue;
      expect(readFileSync(path, "utf8")).not.toContain(sentinel);
    }
  });

  it("replays the durable routing record after a cold start", async () => {
    const { calls, provider } = makeProvider([finalizeResponse()]);
    const harness = makeHarness(provider);
    const route = "ROUTE-DURABLE-7c1e";
    // Settled in an earlier process: only the on-disk record survives, and the
    // prepared sidecar was never written (or already expired).
    writeLiveRoutingRecord(harness.sessionId, harness.descriptor.block_id, {
      value: route,
      sessionId: harness.sessionId,
      model: { provider: "faux", id: "faux-model", api: "faux" },
    });

    const result = await processLiveQueue({
      sessionId: harness.sessionId,
      sessionPath: harness.sessionPath,
      config: harness.config,
      client: fakeClient(),
      ctx: harness.ctx,
      getFrozenCapture: () => undefined,
      maxRequests: 1,
    });
    expect(result.processed).toBe(1);

    // The replay presents the exact captured value at the same scope.
    const headers = calls[0]?.options.headers as Record<string, string> | undefined;
    expect(headers?.["X-NW-Conversation-ID"]).toBe(route);
    const record = readLiveRoutingRecord(harness.sessionId, harness.descriptor.block_id);
    expect(getReplayRoutingHeaders(record.capture, model(), harness.sessionId)).toEqual({
      "X-NW-Conversation-ID": route,
    });

    const run = readFileSync(
      getLiveAttemptReportPath(harness.sessionId, harness.descriptor.block_id, 1),
      "utf8"
    );
    expect(run).toContain("routing_observed=yes");
    expect(run).toContain("routing=present(disk)");
    const extractionId = loadLiveQueue(harness.sessionId).extraction_id;
    const request = loadLiveUsageReport(harness.sessionId, extractionId)?.actors[0]?.requests[0];
    expect(request?.cacheDebug?.routingHeader).toBe(true);
    expect(request?.cacheDebug?.routingHeaderSource).toBe("disk");
    expect(request?.cacheDebug?.routingHeaderObserved).toBe(true);
    // A cold process has no capture-time gates to report...
    expect(request?.cacheDebug?.routingHeadersHook).toBeUndefined();
    expect(run).toContain(
      "headers_hook=n/a · header_at_hook=n/a · header_at_pairing=n/a · " +
        "model_at_hook=n/a · session_at_hook=n/a · " +
        "paired=n/a · session_match=yes · model_match=yes"
    );
  });

  it("reports observed-but-refused routing captures with their failing gate", async () => {
    const { calls, provider } = makeProvider([finalizeResponse(), finalizeResponse()]);
    const harness = makeHarness(provider);
    // A capture scoped to another source session is observed but never sent.
    writeLiveRoutingRecord(harness.sessionId, harness.descriptor.block_id, {
      value: "ROUTE-OTHER-SESSION",
      sessionId: "another-session",
      model: { provider: "faux", id: "faux-model", api: "faux" },
    });

    const result = await processLiveQueue({
      sessionId: harness.sessionId,
      sessionPath: harness.sessionPath,
      config: harness.config,
      client: fakeClient(),
      ctx: harness.ctx,
      getFrozenCapture: () => undefined,
      maxRequests: 1,
    });
    expect(result.processed).toBe(1);
    expect(calls[0]?.options.headers).toBeUndefined();

    const run = readFileSync(
      getLiveAttemptReportPath(harness.sessionId, harness.descriptor.block_id, 1),
      "utf8"
    );
    expect(run).toContain("routing_observed=yes");
    expect(run).toContain("routing=absent");
    expect(run).toContain("session_match=no");
    expect(run).toContain("model_match=yes");
  });

  it("recovers a committed sidecar cold and keeps it after durable commit", async () => {
    const { calls, provider } = makeProvider([finalizeResponse()]);
    const harness = makeHarness(provider, { preparedSnapshot: true });
    // A cold process resolves the saved physical model; make it anchor-capable.
    (harness.ctx as unknown as Record<string, unknown>).modelRegistry = {
      find: () => anchoredModel(),
      streamSimple: provider.streamSimple,
    } as unknown as ModelRegistry;
    // The store assigns the extraction id on enqueue, so the sidecar must be written
    // and read with the persisted descriptor.
    const disk = readLiveDescriptor(harness.sessionId, harness.descriptor.block_id);
    writeLivePreparedSnapshot(disk, preparedSnapshot(harness));
    expect(readLivePreparedSnapshot(disk)).toBeDefined();

    const result = await processLiveQueue({
      sessionId: harness.sessionId,
      sessionPath: harness.sessionPath,
      config: harness.config,
      client: fakeClient(),
      ctx: harness.ctx,
      getFrozenCapture: () => undefined,
      maxRequests: 1,
    });

    expect(result.processed).toBe(1);
    const merged = messagesOf(calls[0]?.merged);
    expect(merged[0]).toEqual({ role: "system", content: "PREPARED-SYSTEM" });
    expect(merged[1]).toEqual({ role: "user", content: "PREPARED-USER" });
    expect(calls[0]?.options.sessionId).toBe("logical-cache");
    // Saved requests/responses are never deleted automatically.
    expect(readLivePreparedSnapshot(disk)).toBeDefined();
  });

  it("reconstructs from source when a sidecar is expected but unavailable", async () => {
    const { calls, provider } = makeProvider([finalizeResponse()]);
    const harness = makeHarness(provider, { preparedSnapshot: true });

    const result = await processLiveQueue({
      sessionId: harness.sessionId,
      sessionPath: harness.sessionPath,
      config: harness.config,
      client: fakeClient(),
      ctx: harness.ctx,
      // No in-RAM capture: the pipeline must try the disk sidecar and then fall
      // back to source reconstruction without sending a prepared body.
      getFrozenCapture: () => undefined,
      maxRequests: 1,
    });

    expect(result.processed).toBe(1);
    expect(calls).toHaveLength(1);
    // Observed but unchanged: no captured body was replayed over the SDK body.
    expect(messagesOf(calls[0]?.merged)).toHaveLength(calls[0]?.context.messages.length ?? -1);
    expect(loadLiveQueue(harness.sessionId).blocks[0]?.status).toBe("complete");
  });
});

function chunkOf(entries: Array<Partial<LiveSourceEntry>>): LiveSourceChunk {
  return {
    chunk_id: "sha256:mapping",
    content: entries as LiveSourceChunk["content"],
    source_units: entries.map((_, index) => ({ message_index: index })),
    entry_ids: entries.map((_, index) => `e${index}`),
    timestamps: entries.map((entry) => entry.timestamp ?? null),
  };
}

function entry(
  kind: LiveSourceEntry["kind"],
  text: string,
  timestamp: string | null = "2026-01-01T00:00:00.000Z"
): Partial<LiveSourceEntry> {
  return { kind, text, timestamp };
}

describe("buildSourceMapping", () => {
  // Timestamps render as local ISO 8601 with the UTC offset (25 chars, the
  // same shape temporal bounds are submitted in) in the map's fixed column.
  const stamp = (value: string): string => formatLocalIso(value).padEnd(25);

  it("renders the design's fixed source-map columns exactly", () => {
    const mapping = buildSourceMapping(
      chunkOf([
        entry("user", "My dentist appointment is tomorrow.", "2026-06-01T23:58:00-04:00"),
        entry("thinking", "The user wants the appointment checked.", "2026-06-01T23:58:04-04:00"),
        entry("assistant", "I'll check the appointment details.", "2026-06-01T23:58:05-04:00"),
        entry(
          "tool-call",
          'check_calendar({"date": "2026-06-02", ...})',
          "2026-06-01T23:58:06-04:00"
        ),
        entry("tool-result", "Appointment: June 3, 10:...", "2026-06-01T23:58:07-04:00"),
        entry("user", "Correction: tomorrow, not today.", "2026-06-02T00:01:00-04:00"),
        entry(
          "assistant",
          "Understood, the corrected date is June 3.",
          "2026-06-02T00:01:05-04:00"
        ),
      ])
    );
    expect(mapping).toBe(
      [
        "Source map for the current run:",
        `[0]  user        ${stamp("2026-06-01T23:58:00-04:00")}  "My dentist appointment is tomorrow."`,
        `[1]  thinking    ${stamp("2026-06-01T23:58:04-04:00")}  "The user wants the appointment checked."`,
        `[2]  assistant   ${stamp("2026-06-01T23:58:05-04:00")}  "I'll check the appointment details."`,
        `[3]  tool-call   ${stamp("2026-06-01T23:58:06-04:00")}  "check_calendar({\\"date\\": \\"2026-06-02\\", ...})"`,
        `[4]  tool-result ${stamp("2026-06-01T23:58:07-04:00")}  "Appointment: June 3, 10:..."`,
        `[5]  user        ${stamp("2026-06-02T00:01:00-04:00")}  "Correction: tomorrow, not today."`,
        `[6]  assistant   ${stamp("2026-06-02T00:01:05-04:00")}  "Understood, the corrected date is June 3."`,
      ].join("\n")
    );
  });

  it("reports a missing timestamp as unknown, never the extraction clock", () => {
    const mapping = buildSourceMapping(chunkOf([entry("user", "hello", null)]));
    expect(mapping).toMatch(/\[0\] {2}user {8}unknown\s+"hello"/);
    expect(mapping).not.toContain("2026-01-01T00:00:00.000Z");
  });

  it("truncates a long tool call to its name plus a bounded argument summary", () => {
    const args = JSON.stringify({ path: "/secret", body: "x".repeat(500) });
    const mapping = buildSourceMapping(chunkOf([entry("tool-call", `read(${args})`)]));
    expect(mapping).toContain("read({");
    expect(mapping).toContain("...)");
    expect(mapping).not.toContain("x".repeat(200));
  });

  it("truncates a long message excerpt before JSON-quoting it", () => {
    const mapping = buildSourceMapping(chunkOf([entry("user", "U".repeat(2000))]));
    expect(mapping).toContain(`"${"U".repeat(240)}..."`);
    expect(mapping).not.toContain("U".repeat(241));
  });

  it("JSON-quotes excerpts so quotes and newlines stay literal", () => {
    const mapping = buildSourceMapping(chunkOf([entry("user", 'say "hi"\nnow')]));
    expect(mapping).toContain('"say \\"hi\\"\\nnow"');
  });

  it("renders every kind as its own line", () => {
    const mapping = buildSourceMapping(
      chunkOf([
        entry("user", "u"),
        entry("thinking", "t"),
        entry("assistant", "a"),
        entry("tool-call", "c"),
        entry("tool-result", "r"),
      ])
    );
    const kinds = mapping
      .split("\n")
      .slice(1)
      .map((line) => line.split(/\s+/)[1]);
    expect(kinds).toEqual(["user", "thinking", "assistant", "tool-call", "tool-result"]);
  });

  it("returns a placeholder for an empty chunk", () => {
    expect(buildSourceMapping(chunkOf([]))).toBe("(no eligible source content)");
  });

  it("renders a map end to end from a real prepared chunk", () => {
    const entries = [
      {
        type: "message",
        id: "u1",
        parentId: null,
        timestamp: "2026-06-01T23:58:00-04:00",
        message: {
          role: "user",
          content: [{ type: "text", text: "My dentist appointment is tomorrow." }],
        },
      },
      {
        type: "message",
        id: "a1",
        parentId: null,
        timestamp: "2026-06-01T23:58:05-04:00",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "Check the calendar." },
            {
              type: "toolCall",
              id: "c1",
              name: "check_calendar",
              arguments: { date: "2026-06-02" },
            },
          ],
        },
      },
    ] as unknown as SessionEntry[];
    const chunk = prepareLiveSourceChunk({ entries, entryIds: ["u1", "a1"], config: testConfig });
    const mapping = buildSourceMapping(chunk);
    expect(mapping).toBe(
      [
        "Source map for the current run:",
        `[0]  user        ${stamp("2026-06-01T23:58:00-04:00")}  "My dentist appointment is tomorrow."`,
        `[1]  thinking    ${stamp("2026-06-01T23:58:05-04:00")}  "Check the calendar."`,
        `[2]  tool-call   ${stamp("2026-06-01T23:58:05-04:00")}  "check_calendar({\\"date\\":\\"2026-06-02\\"})"`,
      ].join("\n")
    );
  });
});

/* ------------------------------------------------------------------ */
/* saved work is bound to the bank it was queued for                   */
/* ------------------------------------------------------------------ */

describe("frozen run identity", () => {
  it("blocks queued work instead of extracting it into a different bank", async () => {
    const { calls, provider } = makeProvider([finalizeResponse()]);
    const harness = makeHarness(provider);
    const frozen = frozenCapture(harness, provider, undefined);

    // The operator switches the target bank after the block was queued under the
    // original one; the block's descriptor still records the original bank.
    const switched: HindsightConfig = { ...harness.config, bankId: "another-bank" };
    const result = await processLiveQueue({
      sessionId: harness.sessionId,
      sessionPath: harness.sessionPath,
      config: switched,
      client: fakeClient(),
      ctx: harness.ctx,
      getFrozenCapture: () => frozen,
      maxRequests: 1,
    });

    expect(result.processed).toBe(0);
    expect(result.failed).toBe(1);
    expect(result.lastError).toContain("target bank changed");
    expect(calls).toHaveLength(0);
    // Work is preserved, not discarded.
    const block = loadLiveQueue(harness.sessionId).blocks[0];
    expect(block?.status).toBe("blocked");
    expect(block?.error).toContain("test-bank");
  });
});

/* ------------------------------------------------------------------ */
/* source eligibility is rechecked after every await                   */
/* ------------------------------------------------------------------ */

describe("frozen source eligibility", () => {
  function appendBoundaryMarker(harness: Harness): void {
    appendFileSync(
      harness.sessionPath,
      `${JSON.stringify({
        type: "custom",
        id: "late-hindsight-ignore-prior",
        customType: "hindsight-ignore-prior",
        timestamp: new Date().toISOString(),
        data: { version: 1 },
      })}\n`
    );
    expect(verifyLiveBlockSource(harness.sessionId, harness.descriptor.block_id).ok).toBe(false);
  }

  it("sends no request when the boundary excludes the block during the bank await", async () => {
    const { calls, provider } = makeProvider([finalizeResponse()]);
    const harness = makeHarness(provider);
    const frozen = frozenCapture(harness, provider, undefined);
    const client = {
      getBankExtractionInputs: async () => {
        appendBoundaryMarker(harness);
        return {
          success: true,
          inputs: { retainMission: "Remember durable facts.", entityLabels: [] },
        };
      },
    } as unknown as HindsightClientWrapper;

    const result = await processLiveQueue({
      sessionId: harness.sessionId,
      sessionPath: harness.sessionPath,
      config: harness.config,
      client,
      ctx: harness.ctx,
      getFrozenCapture: () => frozen,
      maxRequests: 1,
    });

    expect(calls).toHaveLength(0);
    expect(result.processed).toBe(0);
    expect(result.failed).toBe(1);
    expect(result.paused).toBe(true);
    // The block is preserved as blocked, never committed or reduced to a tail.
    const block = loadLiveQueue(harness.sessionId).blocks[0];
    expect(block?.status).toBe("blocked");
    expect(block?.committed).toBeUndefined();
  });

  it("refuses adoption when the boundary excludes the block while the provider is in flight", async () => {
    let providerCalls = 0;
    let harness: Harness;
    const provider = {
      streamSimple: () => ({
        result: async () => {
          providerCalls += 1;
          appendBoundaryMarker(harness);
          return finalizeResponse();
        },
      }),
    };
    harness = makeHarness(provider);
    const frozen = frozenCapture(harness, provider, undefined);

    const result = await processLiveQueue({
      sessionId: harness.sessionId,
      sessionPath: harness.sessionPath,
      config: harness.config,
      client: fakeClient(),
      ctx: harness.ctx,
      getFrozenCapture: () => frozen,
      maxRequests: 1,
    });

    expect(providerCalls).toBe(1);
    expect(result.processed).toBe(0);
    expect(result.failed).toBe(1);
    expect(result.paused).toBe(true);
    const block = loadLiveQueue(harness.sessionId).blocks[0];
    expect(block?.status).toBe("blocked");
    expect(block?.committed).toBeUndefined();
  });

  it("processes the block normally when no boundary appears", async () => {
    const { calls, provider } = makeProvider([finalizeResponse()]);
    const harness = makeHarness(provider);
    const frozen = frozenCapture(harness, provider, undefined);

    const result = await processLiveQueue({
      sessionId: harness.sessionId,
      sessionPath: harness.sessionPath,
      config: harness.config,
      client: fakeClient(),
      ctx: harness.ctx,
      getFrozenCapture: () => frozen,
      maxRequests: 1,
    });

    expect(calls).toHaveLength(1);
    expect(result.processed).toBe(1);
    expect(result.failed).toBe(0);
    const block = loadLiveQueue(harness.sessionId).blocks[0];
    expect(block?.status).toBe("complete");
    expect(block?.committed).toBeDefined();
  });
});

describe("display publication is best-effort", () => {
  const denied = (message: string): Error => Object.assign(new Error(message), { code: "EACCES" });

  it("keeps a committed block complete when the completion observer throws", async () => {
    const { provider } = makeProvider([upsertResponse(), finalizeResponse()]);
    const harness = makeHarness(provider);
    const frozen = frozenCapture(harness, provider, undefined);

    const result = await processLiveQueue({
      sessionId: harness.sessionId,
      sessionPath: harness.sessionPath,
      config: harness.config,
      client: fakeClient(),
      ctx: harness.ctx,
      getFrozenCapture: () => frozen,
      maxRequests: 2,
      onUpdate: (record) => {
        if (record.status === "complete") throw denied("completion display write denied");
      },
    });

    expect(result.processed).toBe(1);
    expect(result.failed).toBe(0);
    expect(result.paused).toBe(false);
    const block = loadLiveQueue(harness.sessionId).blocks[0]!;
    expect(block.status).toBe("complete");
    // The accepted attempt keeps its complete transcript instead of a failure.
    const report = readFileSync(
      getLiveAttemptReportPath(harness.sessionId, harness.descriptor.block_id, block.attempt),
      "utf8"
    );
    expect(report).toContain("· complete");
    expect(block.committed).toBeDefined();
    expect(readLiveSnapshot(harness.sessionId)).not.toBeNull();
    expect(readFileSync(getLiveLogPath(harness.sessionId), "utf8")).toContain(
      "Failed to publish live display update"
    );
  });

  it("publishes the running update best-effort", async () => {
    const { provider } = makeProvider([finalizeResponse()]);
    const harness = makeHarness(provider);
    const frozen = frozenCapture(harness, provider, undefined);

    const result = await processLiveQueue({
      sessionId: harness.sessionId,
      sessionPath: harness.sessionPath,
      config: harness.config,
      client: fakeClient(),
      ctx: harness.ctx,
      getFrozenCapture: () => frozen,
      maxRequests: 1,
      // The opening update is the one without request metrics; the in-loop
      // metric updates are already best-effort.
      onUpdate: (record) => {
        if (record.status === "running" && record.metrics === undefined) {
          throw denied("running display write denied");
        }
      },
    });

    expect(result.processed).toBe(1);
    expect(result.failed).toBe(0);
    expect(result.paused).toBe(false);
    const block = loadLiveQueue(harness.sessionId).blocks[0]!;
    expect(block.status).toBe("complete");
    expect(readLiveSnapshot(harness.sessionId)).not.toBeNull();
    expect(readFileSync(getLiveLogPath(harness.sessionId), "utf8")).toContain(
      "Failed to publish live display update"
    );
  });

  it("completes a provider-error-only block when its completion observer throws", async () => {
    const provider = {
      streamSimple: () => ({
        result: async () => {
          throw new Error("no provider call expected");
        },
      }),
    };
    const harness = makeHarness(provider, { providerErrorOnly: true });
    const frozen = frozenCapture(harness, provider, undefined);

    const result = await processLiveQueue({
      sessionId: harness.sessionId,
      sessionPath: harness.sessionPath,
      config: harness.config,
      client: fakeClient(),
      ctx: harness.ctx,
      getFrozenCapture: () => frozen,
      onUpdate: (record) => {
        if (record.status === "complete") throw denied("completion display write denied");
      },
    });

    expect(result.processed).toBe(1);
    expect(result.failed).toBe(0);
    expect(result.paused).toBe(false);
    const block = loadLiveQueue(harness.sessionId).blocks[0]!;
    expect(block.status).toBe("complete");
    const report = readFileSync(
      getLiveAttemptReportPath(harness.sessionId, harness.descriptor.block_id, block.attempt),
      "utf8"
    );
    expect(report).toContain("· complete");
    // An error-only turn still completes with zero memories.
    expect(readLiveSnapshot(harness.sessionId)?.memories).toHaveLength(0);
  });
});
