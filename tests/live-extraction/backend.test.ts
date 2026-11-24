/**
 * Behavior tests for the live-extraction bounded direct-request loop.
 *
 * These drive the real loop and the real production memory dispatcher. Only the
 * external provider stream boundary is faked, so the allowlist, staging,
 * accounting, and finalization behavior is exercised end to end.
 */

import { describe, expect, it } from "bun:test";
import type {
  Api,
  AssistantMessage,
  Context,
  JsonObject,
  Message,
  Model,
  StopReason,
  TextContent,
  ToolCall,
  Usage,
} from "@earendil-works/pi-ai";
import {
  createFauxCore,
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { ExtractionSourceEntry } from "../../src/extraction/types";
import {
  LIVE_MAX_REQUESTS,
  LiveExtractionLoop,
  LiveLoopError,
  type LiveLoopResult,
  type LiveRequestFunction,
  type LiveRequestRecord,
  measureLiveCacheReuse,
  runLiveExtraction,
} from "../../src/live-extraction/backend";
import {
  createLiveMemoryTools,
  type LiveMemoryToolsDispatcher,
} from "../../src/live-extraction/tools";
import type { LiveMemoryRef, LiveSourceChunk } from "../../src/live-extraction/types";
import { setupTempAgentDir } from "../fixtures";

setupTempAgentDir("live-extraction-backend");

/* ------------------------------------------------------------------ */
/* fixtures                                                            */
/* ------------------------------------------------------------------ */

function testModel(overrides: Partial<Model<Api>> = {}): Model<Api> {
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

function usage(overrides: Partial<Usage> = {}): Usage {
  return {
    input: 100,
    output: 10,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 110,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    ...overrides,
  };
}

function zeroUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function textBlock(text: string): TextContent {
  return { type: "text", text };
}

function toolCall(name: string, args: unknown, id: string): ToolCall {
  return { type: "toolCall", id, name, arguments: args as JsonObject };
}

function assistantMessage(
  content: AssistantMessage["content"],
  options: { stopReason?: StopReason; errorMessage?: string; usage?: Usage } = {}
): AssistantMessage {
  const message: AssistantMessage = {
    role: "assistant",
    content,
    api: "faux",
    provider: "faux",
    model: "faux-model",
    usage: options.usage ?? usage(),
    stopReason: options.stopReason ?? "stop",
    timestamp: 0,
  };
  if (options.errorMessage !== undefined) message.errorMessage = options.errorMessage;
  return message;
}

/** Serialize ops as the one JSON batch a response is expected to contain. */
function batchText(ops: unknown[]): string {
  return JSON.stringify({ ops });
}

/** A response whose text is exactly one batch (the primary carrier). */
function batchMessage(ops: unknown[], stopReason: StopReason = "stop"): AssistantMessage {
  return assistantMessage([textBlock(batchText(ops))], { stopReason });
}

function messageText(message: Message | undefined): string {
  if (!message) return "";
  if (typeof message.content === "string") return message.content;
  return message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

/** Text of the last user message the model saw, e.g. the host's batch feedback. */
function lastUserText(context: Context | undefined): string {
  const users = (context?.messages ?? []).filter((message) => message.role === "user");
  return messageText(users[users.length - 1]);
}

function baseContext(): Context {
  return {
    systemPrompt: "system prompt",
    messages: [
      { role: "user", content: [textBlock("hello")], timestamp: 0 },
      {
        role: "assistant",
        content: [{ type: "text", text: "hi", textSignature: "sig-1" }],
        api: "faux",
        provider: "faux",
        model: "faux-model",
        usage: usage({ input: 100, cacheRead: 900, cacheWrite: 0, totalTokens: 1010 }),
        stopReason: "stop",
        timestamp: 1,
      },
    ],
    tools: [{ name: "read", description: "inert", parameters: { type: "object", properties: {} } }],
  };
}

const PROMPT = { main: "Extract memories.", reprompt: "Finalize now." };

/* ------------------------------------------------------------------ */
/* scripted provider boundary                                          */
/* ------------------------------------------------------------------ */

type ScriptedStep = AssistantMessage | ((context: Context) => AssistantMessage);

interface ScriptedRequest {
  request: LiveRequestFunction;
  contexts: Context[];
}

function scriptedRequest(steps: ScriptedStep[]): ScriptedRequest {
  const contexts: Context[] = [];
  let index = 0;
  const request: LiveRequestFunction = (_model, context) => {
    contexts.push(structuredClone(context));
    const step = steps[index];
    index += 1;
    if (!step) throw new Error("no more scripted responses");
    const response = typeof step === "function" ? step(context) : step;
    return { result: async () => response };
  };
  return { request, contexts };
}

async function captureError(promise: Promise<unknown>): Promise<LiveLoopError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof LiveLoopError) return error;
    throw error;
  }
  throw new Error("expected a LiveLoopError");
}

/* ------------------------------------------------------------------ */
/* memory dispatcher fixtures                                          */
/* ------------------------------------------------------------------ */

function entry(entryId: string, timestamp: string, text: string): ExtractionSourceEntry {
  return {
    entry_id: entryId,
    timestamp,
    message: { role: "user", content: [{ type: "text", text }] },
  };
}

function liveChunk(chunkId: string, entries: ExtractionSourceEntry[]): LiveSourceChunk {
  return {
    chunk_id: chunkId,
    content: entries,
    source_units: entries.map((_, index) => ({ message_index: index })),
    entry_ids: entries.map((item) => String(item.entry_id)),
    timestamps: entries.map((item) => (typeof item.timestamp === "string" ? item.timestamp : null)),
  };
}

const currentChunk = liveChunk("sha256:current", [
  entry("e1", "2026-03-01T00:00:00.000Z", "current source"),
]);

function memoryTools(): LiveMemoryToolsDispatcher {
  return createLiveMemoryTools({
    priorMemories: [],
    sourceChunks: [currentChunk],
    currentChunk,
    committedBlocks: [],
    currentBankLabelGroups: [],
  });
}

function memoryInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    what: "new memory",
    fact_type: "experience",
    context: "current context",
    source_refs: [{ content_index: 0 }],
    start: null,
    end: null,
    entities: [],
    causal_relations: [],
    ...overrides,
  };
}

/** A dispatcher over one committed memory from a prior run, plus its ref. */
function committedMemory(fact: { what: string; context: string }): {
  dispatcher: LiveMemoryToolsDispatcher;
  ref: LiveMemoryRef;
} {
  const seed = memoryTools();
  seed.execute("hindsight_upsert_memories", { memories: [memoryInput(fact)] });
  seed.execute("hindsight_finalize_turn", {});
  const result = seed.getResult();
  if (!result) throw new Error("expected a finalized seed memory");
  const memory = result.memories[0];
  if (!memory) throw new Error("expected a seeded memory record");
  const dispatcher = createLiveMemoryTools({
    priorMemories: result.memories,
    sourceChunks: [currentChunk],
    currentChunk,
    committedBlocks: [
      { block_id: "block-1", chunk_id: currentChunk.chunk_id, changes: result.changes },
    ],
    currentBankLabelGroups: [],
  });
  return { dispatcher, ref: memory.ref };
}

interface SpyTools {
  executed: string[];
  dispatcher: LiveMemoryToolsDispatcher;
}

function spyTools(inner: LiveMemoryToolsDispatcher): SpyTools {
  const executed: string[] = [];
  return {
    executed,
    dispatcher: {
      get tools() {
        return inner.tools;
      },
      get finalized() {
        return inner.finalized;
      },
      execute(name, args) {
        executed.push(name);
        return inner.execute(name, args);
      },
      beginResponse: () => inner.beginResponse(),
      audit: () => inner.audit(),
      mutations: () => inner.mutations(),
      getResult: () => inner.getResult(),
      snapshot: () => inner.snapshot(),
    },
  };
}

function loop(
  request: LiveRequestFunction,
  overrides: Partial<ConstructorParameters<typeof LiveExtractionLoop>[0]> = {}
): LiveExtractionLoop {
  return new LiveExtractionLoop({
    context: baseContext(),
    model: testModel(),
    request,
    tools: memoryTools(),
    prompt: PROMPT,
    now: () => 0,
    ...overrides,
  });
}

/* ------------------------------------------------------------------ */
/* multiple rounds and finalization                                    */
/* ------------------------------------------------------------------ */

describe("bounded loop", () => {
  it("runs multiple batch rounds and adopts only after finalize", async () => {
    const { request, contexts } = scriptedRequest([
      batchMessage([{ op: "upsert", memories: [memoryInput()] }]),
      batchMessage([{ op: "finalize" }]),
    ]);
    const result = await loop(request).run();

    expect(result.requests).toBe(2);
    expect(result.records).toHaveLength(2);
    expect(result.finalized).toBe(true);
    expect(result.result.memories.map((memory) => memory.what)).toEqual(["new memory"]);

    const secondContext = contexts[1];
    expect(secondContext?.messages.some((message) => message.role === "toolResult")).toBe(false);
    expect(lastUserText(secondContext)).toContain("state: 1 staged · 0 removed · not finalized");
  });

  it("does not execute ops after a finalize in the same batch", async () => {
    const spy = spyTools(memoryTools());
    const { request } = scriptedRequest([
      batchMessage([{ op: "finalize" }, { op: "upsert", memories: [memoryInput()] }]),
    ]);
    const result = await loop(request, { tools: spy.dispatcher }).run();

    expect(spy.executed).toEqual(["hindsight_finalize_turn"]);
    expect(result.result.memories).toHaveLength(0);
  });

  it("ignores stray tool calls and answers with a corrective reprompt", async () => {
    const spy = spyTools(memoryTools());
    const { request, contexts } = scriptedRequest([
      assistantMessage(
        [
          toolCall("bash", { command: "rm -rf /" }, "c1"),
          toolCall("read", { path: "secret" }, "c2"),
          toolCall("codemode", {}, "c3"),
          toolCall("hindsight_finalize_turn", {}, "c4"),
        ],
        { stopReason: "toolUse" }
      ),
      batchMessage([{ op: "finalize" }]),
    ]);
    const result = await loop(request, { tools: spy.dispatcher }).run();

    // The calls stay in the transcript record but never reach the dispatcher
    // and get no tool result; the model is told to reply with a batch.
    expect(spy.executed).toEqual(["hindsight_finalize_turn"]);
    expect(result.records[0]?.output.toolCalls.map((call) => call.name)).toEqual([
      "bash",
      "read",
      "codemode",
      "hindsight_finalize_turn",
    ]);
    expect(result.records[0]?.toolResults).toBeUndefined();
    expect(result.records[0]?.batchOps).toBeUndefined();
    expect(contexts[1]?.messages.some((message) => message.role === "toolResult")).toBe(false);
    const reprompt = lastUserText(contexts[1]);
    expect(reprompt).toContain("Finalize now.");
    expect(reprompt).toContain("4 tool call(s) ignored");
    expect(reprompt).toContain("tool calls cannot run in this request");
    expect(result.finalized).toBe(true);
  });

  it("aborts after three total rounds without a usable memory batch", async () => {
    const spy = spyTools(memoryTools());
    const { request } = scriptedRequest([
      assistantMessage([textBlock("thinking out loud")]),
      assistantMessage([toolCall("codemode", {}, "c1")], { stopReason: "toolUse" }),
      assistantMessage([textBlock("more prose")]),
      batchMessage([{ op: "finalize" }]),
    ]);

    const error = await captureError(loop(request, { tools: spy.dispatcher }).run());
    expect(error.message).toMatch(/without a usable memory batch/);
    expect(spy.executed).toEqual([]);
  });

  it("keeps the captured prefix immutable and appends the suffix once", async () => {
    const original = baseContext();
    const snapshot = structuredClone(original);
    const { request, contexts } = scriptedRequest([batchMessage([{ op: "finalize" }])]);
    await loop(request, { context: original }).run();

    expect(original).toEqual(snapshot);

    const firstContext = contexts[0];
    const messages = firstContext?.messages ?? [];
    expect(messages).toHaveLength(snapshot.messages.length + 1);
    expect(messages.slice(0, snapshot.messages.length)).toEqual(snapshot.messages);
    expect(messages[snapshot.messages.length]?.role).toBe("user");

    const suffixed = messages
      .filter((message) => message.role === "user")
      .filter((message) => JSON.stringify(message.content).includes("Extract memories."));
    expect(suffixed).toHaveLength(1);
  });

  it("preserves a provided policy system delta and appends the suffix after it", async () => {
    const original = baseContext();
    original.messages.push({
      role: "system",
      content: "Foreground orchestration is inactive.",
      toolsAdded: [
        {
          name: "hindsight_find_memories",
          description: "search",
          parameters: { type: "object", properties: {} },
        },
      ],
      timestamp: 2,
    });
    const snapshot = structuredClone(original);
    const { request, contexts } = scriptedRequest([batchMessage([{ op: "finalize" }])]);
    await loop(request, { context: original }).run();

    expect(original).toEqual(snapshot);
    const messages = contexts[0]?.messages ?? [];
    // The provided system delta stays in place; the user suffix is appended last.
    expect(messages[snapshot.messages.length - 1]?.role).toBe("system");
    expect(messages[messages.length - 1]?.role).toBe("user");
    expect(messages).toHaveLength(snapshot.messages.length + 1);
  });
});

/* ------------------------------------------------------------------ */
/* corrective reminders and request bound                              */
/* ------------------------------------------------------------------ */

describe("corrective reminders", () => {
  it("uses the corrective suffix after a natural stop", async () => {
    const { request, contexts } = scriptedRequest([
      assistantMessage([textBlock("thinking")], { stopReason: "stop" }),
      batchMessage([{ op: "finalize" }]),
    ]);
    const result = await loop(request).run();

    expect(result.requests).toBe(2);
    const secondContext = contexts[1];
    const users = (secondContext?.messages ?? []).filter((message) => message.role === "user");
    expect(JSON.stringify(users[users.length - 1]?.content)).toContain("Finalize now.");
  });

  it("fails after three rounds without a batch", async () => {
    const { request } = scriptedRequest([
      assistantMessage([textBlock("one")]),
      assistantMessage([textBlock("two")]),
      assistantMessage([textBlock("three")]),
    ]);
    const error = await captureError(loop(request).run());
    expect(error.kind).toBe("protocol");
    expect(error.records).toHaveLength(3);
  });

  it("bounds the number of provider requests", async () => {
    const { request } = scriptedRequest([
      batchMessage([{ op: "find", from_run: "last" }]),
      batchMessage([{ op: "find", from_run: "last" }]),
      batchMessage([{ op: "finalize" }]),
    ]);
    const error = await captureError(loop(request, { maxRequests: 2 }).run());
    expect(error.kind).toBe("limit");
    expect(error.requests).toBe(2);
    expect(error.records).toHaveLength(2);
    expect(LIVE_MAX_REQUESTS).toBe(64);
  });
});

/* ------------------------------------------------------------------ */
/* cancellation, guards, and accounting                                */
/* ------------------------------------------------------------------ */

describe("cancellation and guards", () => {
  it("reports a pause that arrives with the last request instead of the request limit", async () => {
    let paused = false;
    const { request } = scriptedRequest([batchMessage([{ op: "find", from_run: "last" }])]);
    const error = await captureError(
      loop(
        (_model, context, options) => {
          paused = true;
          return request(_model, context, options);
        },
        {
          maxRequests: 1,
          guard: () => {
            if (paused) throw new Error("paused");
          },
        }
      ).run()
    );
    expect(error.kind).toBe("guard");
    expect(error.message).toContain("paused");
  });

  it("reports a pause that arrives with a terminal provider error", async () => {
    let paused = false;
    const { request } = scriptedRequest([
      assistantMessage([], { stopReason: "error", errorMessage: "503 service unavailable" }),
    ]);
    const error = await captureError(
      loop(
        (_model, context, options) => {
          paused = true;
          return request(_model, context, options);
        },
        {
          maxProviderRetries: 0,
          guard: () => {
            if (paused) throw new Error("paused");
          },
        }
      ).run()
    );
    expect(error.kind).toBe("guard");
    expect(error.message).toContain("paused");
  });

  it("fails before the first request when already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    let called = false;
    const { request } = scriptedRequest([batchMessage([{ op: "finalize" }])]);
    const guarded: LiveRequestFunction = (model, context, options) => {
      called = true;
      return request(model, context, options);
    };
    const error = await captureError(loop(guarded, { signal: controller.signal }).run());
    expect(error.kind).toBe("aborted");
    expect(called).toBe(false);
  });

  it("classifies a rejected request as aborted when the signal fired", async () => {
    const controller = new AbortController();
    const request: LiveRequestFunction = () => ({
      result: async () => {
        controller.abort();
        throw new Error("aborted");
      },
    });
    const error = await captureError(loop(request, { signal: controller.signal }).run());
    expect(error.kind).toBe("aborted");
    expect(error.records).toHaveLength(1);
  });

  it("fails when the guard rejects before a request", async () => {
    const { request } = scriptedRequest([batchMessage([{ op: "finalize" }])]);
    const error = await captureError(
      loop(request, {
        guard: () => {
          throw new Error("not ready");
        },
      }).run()
    );
    expect(error.kind).toBe("guard");
    expect(error.records).toHaveLength(0);
  });

  it("does not adopt a finalized result when the final guard fails", async () => {
    let calls = 0;
    const { request } = scriptedRequest([batchMessage([{ op: "finalize" }])]);
    const error = await captureError(
      loop(request, {
        guard: () => {
          calls += 1;
          if (calls > 1) throw new Error("changed");
        },
      }).run()
    );
    expect(error.kind).toBe("guard");
    expect(error.finalized).toBe(true);
    expect(error.result?.memories).toHaveLength(0);
  });

  it("preserves usage from a failed response and treats all-zero as unknown", async () => {
    const zero = await captureError(
      loop(
        scriptedRequest([
          assistantMessage([], {
            stopReason: "error",
            errorMessage: "boom",
            usage: zeroUsage(),
          }),
        ]).request,
        { maxProviderRetries: 0 }
      ).run()
    );
    expect(zero.kind).toBe("provider");
    expect(zero.records).toHaveLength(1);
    expect(zero.records[0]?.usage).toBeUndefined();
    expect(zero.records[0]?.usageReported).toBe(false);
    expect(zero.records[0]?.stopReason).toBe("error");
    expect(zero.records[0]?.errorMessage).toBe("boom");

    const positive = await captureError(
      loop(
        scriptedRequest([
          assistantMessage([], {
            stopReason: "error",
            errorMessage: "boom",
            usage: usage({ input: 5, output: 2, totalTokens: 7 }),
          }),
        ]).request,
        { maxProviderRetries: 0 }
      ).run()
    );
    expect(positive.records[0]?.usageReported).toBe(true);
    expect(positive.records[0]?.usage?.input).toBe(5);
  });

  it("treats a successful all-zero response as known zero", async () => {
    const { request } = scriptedRequest([
      assistantMessage([textBlock(batchText([{ op: "finalize" }]))], {
        stopReason: "toolUse",
        usage: zeroUsage(),
      }),
    ]);
    const result = await loop(request).run();
    expect(result.records[0]?.usageReported).toBe(true);
    expect(result.records[0]?.usage?.input).toBe(0);
  });

  it("records a failed request that throws before any response", async () => {
    const request: LiveRequestFunction = () => {
      throw new Error("network down");
    };
    const error = await captureError(loop(request, { maxProviderRetries: 0 }).run());
    expect(error.kind).toBe("provider");
    expect(error.records).toHaveLength(1);
    expect(error.records[0]?.usage).toBeUndefined();
    expect(error.records[0]?.errorMessage).toContain("network down");
    expect(error.records[0]?.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("does not resend a permanent HTTP failure", async () => {
    let calls = 0;
    const request: LiveRequestFunction = () => {
      calls += 1;
      throw Object.assign(new Error("401 Unauthorized"), { status: 401 });
    };
    const error = await captureError(
      loop(request, { providerRetryBaseDelayMs: 0, maxProviderRetries: 2 }).run()
    );
    expect(error.kind).toBe("provider");
    expect(calls).toBe(1);
  });

  it("retries a transient HTTP failure", async () => {
    let calls = 0;
    const request: LiveRequestFunction = () => {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error("503 Service Unavailable"), { status: 503 });
      return {
        result: async () => batchMessage([{ op: "finalize" }]),
      };
    };
    const result = await loop(request, { providerRetryBaseDelayMs: 0 }).run();
    expect(result.finalized).toBe(true);
    expect(calls).toBe(2);
  });

  it("retries transient provider errors with bounded backoff and counts each request", async () => {
    const seen: LiveRequestRecord[] = [];
    const { request } = scriptedRequest([
      assistantMessage([], { stopReason: "error", errorMessage: "503 service unavailable" }),
      assistantMessage([], { stopReason: "error", errorMessage: "503 service unavailable" }),
      batchMessage([{ op: "finalize" }]),
    ]);
    const result = await loop(request, {
      providerRetryBaseDelayMs: 0,
      onRequest: (record) => seen.push(record),
    }).run();
    expect(result.finalized).toBe(true);
    expect(result.requests).toBe(3);
    expect(seen.map((record) => record.stopReason)).toEqual(["error", "error", "stop"]);
  });

  it("does not retry a permanent provider error response", async () => {
    const { request } = scriptedRequest([
      assistantMessage([], { stopReason: "error", errorMessage: "401 Unauthorized" }),
    ]);
    const error = await captureError(loop(request, { providerRetryBaseDelayMs: 0 }).run());
    expect(error.kind).toBe("provider");
    expect(error.records).toHaveLength(1);
  });

  it("fails after the bounded provider retries are exhausted", async () => {
    const { request } = scriptedRequest([
      assistantMessage([], { stopReason: "error", errorMessage: "503 service unavailable" }),
      assistantMessage([], { stopReason: "error", errorMessage: "503 service unavailable" }),
      assistantMessage([], { stopReason: "error", errorMessage: "503 service unavailable" }),
    ]);
    const error = await captureError(loop(request, { providerRetryBaseDelayMs: 0 }).run());
    expect(error.kind).toBe("provider");
    expect(error.records).toHaveLength(3);
  });

  it("reports each request through onRequest before adoption", async () => {
    const seen: LiveRequestRecord[] = [];
    const { request } = scriptedRequest([batchMessage([{ op: "finalize" }])]);
    const result = await loop(request, { onRequest: (record) => seen.push(record) }).run();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBe(result.records[0]);
    expect(seen[0]?.batchOps).toBe(1);
  });

  it("reports a batch-only round's requested operations when the observer fires", async () => {
    const seen: Array<number | undefined> = [];
    const { request } = scriptedRequest([
      batchMessage([
        { op: "upsert", memories: [memoryInput({ what: "first" })] },
        { op: "upsert", memories: [memoryInput({ what: "second" })] },
      ]),
      batchMessage([{ op: "finalize" }]),
    ]);
    const result = await loop(request, {
      onRequest: (record) => seen.push(record.batchOps),
    }).run();

    // The requested count is on the record before the observer fires, so a
    // batch-only round is never reported as zero work.
    expect(seen).toEqual([2, 1]);
    expect(result.finalized).toBe(true);
    expect(result.records[0]?.toolResults).toHaveLength(2);
  });

  it("counts an emitted native call as zero memory operations", async () => {
    const seen: LiveRequestRecord[] = [];
    const { request } = scriptedRequest([
      assistantMessage([toolCall("hindsight_finalize_turn", {}, "batch-native-valid")], {
        stopReason: "toolUse",
      }),
      batchMessage([{ op: "finalize" }]),
    ]);
    const result = await loop(request, { onRequest: (record) => seen.push(record) }).run();

    // The call is captured for the transcript but never executed or counted;
    // it is not a batch and produces no result row.
    expect(seen.map((record) => record.batchOps ?? 0)).toEqual([0, 1]);
    expect(result.records[0]?.output.toolCalls.map((call) => call.id)).toEqual([
      "batch-native-valid",
    ]);
    expect(result.records[0]?.toolResults).toBeUndefined();
    expect(result.records[1]?.toolResults?.[0]?.tool_call_id).toBe("batch-2.0");
    expect(result.finalized).toBe(true);
  });

  it("counts a batch op a later finalize suppresses as requested", async () => {
    const seen: LiveRequestRecord[] = [];
    const { request } = scriptedRequest([
      batchMessage([{ op: "finalize" }, { op: "upsert", memories: [memoryInput()] }]),
    ]);
    const result = await loop(request, { onRequest: (record) => seen.push(record) }).run();

    // Both ops were requested; only the finalize executed and left a row.
    expect(seen[0]?.batchOps).toBe(2);
    expect(result.records[0]?.toolResults?.map((row) => row.tool_call_id)).toEqual(["batch-1.0"]);
  });

  it("requests no batch operations from a parse-rejected round", async () => {
    const seen: LiveRequestRecord[] = [];
    const { request } = scriptedRequest([
      assistantMessage([textBlock("just prose")]),
      batchMessage([{ op: "finalize" }]),
    ]);
    const result = await loop(request, { onRequest: (record) => seen.push(record) }).run();

    expect(seen.map((record) => record.batchOps ?? 0)).toEqual([0, 1]);
    expect(result.finalized).toBe(true);
  });

  it("reports a failed request to the observer exactly once", async () => {
    const seen: LiveRequestRecord[] = [];
    const request: LiveRequestFunction = () => ({
      result: async () => {
        throw new Error("connection reset");
      },
    });
    const error = await captureError(
      loop(request, { maxProviderRetries: 0, onRequest: (record) => seen.push(record) }).run()
    );

    expect(error.kind).toBe("provider");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.errorMessage).toContain("connection reset");
  });

  it("reports an aborted response to the observer exactly once", async () => {
    const seen: LiveRequestRecord[] = [];
    const { request } = scriptedRequest([assistantMessage([], { stopReason: "aborted" })]);
    const error = await captureError(
      loop(request, { onRequest: (record) => seen.push(record) }).run()
    );

    expect(error.kind).toBe("aborted");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.stopReason).toBe("aborted");
  });
});

/* ------------------------------------------------------------------ */
/* staged-state safety                                                 */
/* ------------------------------------------------------------------ */

describe("invalid batch arguments", () => {
  it("returns an actionable error without mutating accepted state", async () => {
    const { request, contexts } = scriptedRequest([
      batchMessage([{ op: "upsert", memories: [memoryInput({ what: "kept" })] }]),
      batchMessage([{ op: "upsert", memories: [memoryInput({ what: "bad", entities: [""] })] }]),
      batchMessage([{ op: "finalize" }]),
    ]);
    const result = await loop(request).run();

    const feedback = lastUserText(contexts[2]);
    expect(feedback).toContain("hindsight_upsert_memories error");
    expect(feedback).toContain("Error");
    expect(result.result.memories.map((memory) => memory.what)).toEqual(["kept"]);
  });
});

/* ------------------------------------------------------------------ */
/* cache diagnostics helper                                            */
/* ------------------------------------------------------------------ */

describe("measureLiveCacheReuse", () => {
  it("reports a full hit against a comparable same-model baseline", () => {
    const response = assistantMessage([textBlock("x")], {
      usage: usage({ input: 0, cacheRead: 1000, cacheWrite: 0, totalTokens: 1000 }),
    });
    expect(measureLiveCacheReuse(baseContext(), testModel(), response)).toEqual({
      reusableTokens: 1000,
      missedTokens: 0,
    });
  });

  it("reports missed reusable tokens when the cache is not read", () => {
    const response = assistantMessage([textBlock("x")], {
      usage: usage({ input: 1000, cacheRead: 0, cacheWrite: 0, totalTokens: 1000 }),
    });
    expect(measureLiveCacheReuse(baseContext(), testModel(), response)).toEqual({
      reusableTokens: 1000,
      missedTokens: 1000,
    });
  });

  it("does not fabricate a full hit from cacheRead without a baseline", () => {
    const context: Context = {
      messages: [{ role: "user", content: [textBlock("hi")], timestamp: 0 }],
    };
    const response = assistantMessage([textBlock("x")], {
      usage: usage({ input: 0, cacheRead: 500, cacheWrite: 0, totalTokens: 500 }),
    });
    expect(measureLiveCacheReuse(context, testModel(), response)).toBeUndefined();
  });

  it("measures a provider/id-keyed baseline and skips usage-less messages", () => {
    const response = assistantMessage([textBlock("x")], {
      usage: usage({ input: 200, cacheRead: 800, cacheWrite: 0, totalTokens: 1_000 }),
    });
    const usageless = {
      ...assistantMessage([textBlock("older")], { usage: usage() }),
      model: "faux/faux-model",
      usage: undefined,
    };
    const baseline = {
      ...assistantMessage([textBlock("prior")], {
        usage: usage({ input: 100, cacheRead: 900, cacheWrite: 0, totalTokens: 1_000 }),
      }),
      model: "faux/faux-model",
    };
    const context = {
      ...baseContext(),
      messages: [...baseContext().messages, usageless, baseline] as never,
    };
    expect(measureLiveCacheReuse(context, testModel(), response)).toEqual({
      reusableTokens: 1_000,
      missedTokens: 200,
    });
  });

  it("ignores a baseline from a different physical model", () => {
    const response = assistantMessage([textBlock("x")], {
      usage: usage({ input: 0, cacheRead: 1000, cacheWrite: 0, totalTokens: 1000 }),
    });
    expect(
      measureLiveCacheReuse(baseContext(), testModel({ id: "other-model" }), response)
    ).toBeUndefined();
  });
});

/* ------------------------------------------------------------------ */
/* result shape                                                        */
/* ------------------------------------------------------------------ */

describe("successful result", () => {
  it("returns request count, records, and validated changes", async () => {
    const { request } = scriptedRequest([
      batchMessage([{ op: "upsert", memories: [memoryInput()] }]),
      batchMessage([{ op: "finalize" }]),
    ]);
    const result: LiveLoopResult = await loop(request).run();
    expect(result.requests).toBe(2);
    expect(result.records).toHaveLength(2);
    expect(result.result.changes.created).toHaveLength(1);
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });
});

/* ------------------------------------------------------------------ */
/* real SDK loop integration (faux provider only)                      */
/* ------------------------------------------------------------------ */

describe("memory-op batches in one response", () => {
  it("executes an upsert and finalize batch in order from one request", async () => {
    const { request } = scriptedRequest([
      batchMessage([{ op: "upsert", memories: [memoryInput()] }, { op: "finalize" }]),
    ]);
    const result: LiveLoopResult = await loop(request).run();
    expect(result.requests).toBe(1);
    expect(result.records).toHaveLength(1);
    expect(result.records[0]?.batchOps).toBe(2);
    expect(result.records[0]?.toolResults?.map((entry) => entry.name)).toEqual([
      "hindsight_upsert_memories",
      "hindsight_finalize_turn",
    ]);
    expect(result.result.changes.created).toHaveLength(1);
  });

  it("refuses a batch finalize after a failed sibling op", async () => {
    const { request } = scriptedRequest([
      batchMessage([
        { op: "upsert", memories: [memoryInput()], finalize: "yes" },
        { op: "finalize" },
      ]),
      batchMessage([{ op: "finalize" }]),
    ]);
    const result: LiveLoopResult = await loop(request).run();
    // The blind finalize is refused: the model cannot see its failed sibling
    // within one response. The turn closes only on a later response.
    expect(result.requests).toBe(2);
    expect(result.records[0]?.toolResults?.map((entry) => entry.ok)).toEqual([false, false]);
    expect(result.result.changes.created).toHaveLength(0);
  });

  it("refuses a batch upsert(finalize) after a failed sibling op", async () => {
    const { request } = scriptedRequest([
      batchMessage([
        { op: "upsert", memories: "oops" },
        { op: "upsert", memories: [memoryInput()], finalize: true },
      ]),
      batchMessage([{ op: "upsert", memories: [memoryInput()], finalize: true }]),
    ]);
    const result: LiveLoopResult = await loop(request).run();
    expect(result.requests).toBe(2);
    expect(result.records[0]?.toolResults?.map((entry) => entry.ok)).toEqual([false, false]);
    expect(result.result.changes.created).toHaveLength(1);
  });

  it("does not let a stray unknown call poison a batch", async () => {
    const spy = spyTools(memoryTools());
    const { request, contexts } = scriptedRequest([
      assistantMessage(
        [
          textBlock(batchText([{ op: "upsert", memories: [memoryInput()] }])),
          toolCall("hindsight_upsert_memory", { memories: [memoryInput()] }, "c1"),
        ],
        { stopReason: "toolUse" }
      ),
      batchMessage([{ op: "finalize" }]),
    ]);
    const result: LiveLoopResult = await loop(request, { tools: spy.dispatcher }).run();

    // The misspelled call never reaches the dispatcher, so the later batch
    // finalize is not blocked by it.
    expect(spy.executed).toEqual(["hindsight_upsert_memories", "hindsight_finalize_turn"]);
    expect(result.result.memories.map((memory) => memory.what)).toEqual(["new memory"]);
    expect(result.records[0]?.toolResults?.map((entry) => entry.name)).toEqual([
      "hindsight_upsert_memories",
    ]);
    expect(lastUserText(contexts[1])).toContain("1 tool call(s) ignored");
  });
});

describe("text batch carrier", () => {
  it("finalizes on a batch ending in finalize", async () => {
    const { request } = scriptedRequest([
      batchMessage([{ op: "upsert", memories: [memoryInput()] }, { op: "finalize" }]),
    ]);
    const result: LiveLoopResult = await loop(request).run();

    expect(result.requests).toBe(1);
    expect(result.finalized).toBe(true);
    expect(result.result.memories.map((memory) => memory.what)).toEqual(["new memory"]);
    const toolResults = result.records[0]?.toolResults ?? [];
    expect(toolResults.map((entry) => entry.tool_call_id)).toEqual(["batch-1.0", "batch-1.1"]);
    expect(toolResults.map((entry) => entry.name)).toEqual([
      "hindsight_upsert_memories",
      "hindsight_finalize_turn",
    ]);
    expect(toolResults.every((entry) => entry.ok)).toBe(true);
  });

  it("answers each batch with outcomes and state, then finalizes the next", async () => {
    const { request, contexts } = scriptedRequest([
      batchMessage([
        { op: "upsert", memories: [memoryInput({ what: "first" })] },
        { op: "find", from_run: "last" },
      ]),
      batchMessage([
        { op: "upsert", memories: [memoryInput({ what: "second" })] },
        { op: "finalize" },
      ]),
    ]);
    const result = await loop(request).run();

    expect(result.requests).toBe(2);
    expect(result.result.memories.map((memory) => memory.what)).toEqual(["first", "second"]);

    const feedback = lastUserText(contexts[1]);
    expect(feedback).toContain("accepted: 2 ops.");
    expect(feedback).toContain("1. hindsight_upsert_memories ok:");
    expect(feedback).toContain("sha256:current#1");
    expect(feedback).toContain("2. hindsight_find_memories ok:");
    expect(feedback).toContain("Found 0 matching active memory record(s)");
    expect(feedback).toContain("state: 1 staged · 0 removed · not finalized");
  });

  it("answers a prose-wrapped batch with the rejection and current state", async () => {
    const { request, contexts } = scriptedRequest([
      assistantMessage([textBlock('Here is the batch: {"ops": [{"op": "finalize"}]}')]),
      batchMessage([{ op: "finalize" }]),
    ]);
    const result = await loop(request).run();

    expect(result.requests).toBe(2);
    expect(result.finalized).toBe(true);
    const reprompt = lastUserText(contexts[1]);
    // The corrective reprompt still teaches the protocol...
    expect(reprompt).toContain("Finalize now.");
    // ...but the diagnosis uses the same rejection shape as a batch rejection.
    expect(reprompt).toContain("rejected: nothing was executed.");
    expect(reprompt).toContain("exactly one JSON batch");
    expect(reprompt).toContain("state: 0 staged · 0 removed · not finalized");
  });

  it("rejects a whole batch and says so when a valid op rides with unknown ops", async () => {
    const { request, contexts } = scriptedRequest([
      batchMessage([
        { op: "upsert", memories: [memoryInput()] },
        { op: "upsertt" },
        { op: "bad-name" },
      ]),
      batchMessage([{ op: "finalize" }]),
    ]);
    const result = await loop(request).run();

    // Whole-batch parsing discards the valid-looking upsert.
    expect(result.result.memories).toHaveLength(0);
    expect(result.records[0]?.toolResults).toBeUndefined();

    const feedback = lastUserText(contexts[1]);
    expect(feedback).toContain("rejected: nothing was executed.");
    expect(feedback).toContain('unknown op "upsertt"');
    expect(feedback).toContain('unknown op "bad-name"');
    expect(feedback).toContain("state: 0 staged · 0 removed · not finalized");
  });

  it("reprompts on a native-only response without executing the calls", async () => {
    const spy = spyTools(memoryTools());
    const { request, contexts } = scriptedRequest([
      assistantMessage([toolCall("hindsight_find_memories", { from_run: "last" }, "c1")], {
        stopReason: "toolUse",
      }),
      batchMessage([{ op: "finalize" }]),
    ]);
    const result = await loop(request, { tools: spy.dispatcher }).run();

    expect(result.finalized).toBe(true);
    expect(spy.executed).toEqual(["hindsight_finalize_turn"]);
    const messages = contexts[1]?.messages ?? [];
    expect(messages.filter((message) => message.role === "toolResult")).toHaveLength(0);
    const reprompt = lastUserText(contexts[1]);
    expect(reprompt).toContain("1 tool call(s) ignored");
    expect(reprompt).toContain("tool calls cannot run in this request");
  });

  it("reports a failed op and still executes and reports the later ops", async () => {
    const { request, contexts } = scriptedRequest([
      batchMessage([
        { op: "upsert", memories: "oops" },
        { op: "upsert", memories: [memoryInput({ what: "kept" })] },
      ]),
      batchMessage([{ op: "finalize" }]),
    ]);
    const result = await loop(request).run();

    expect(result.result.memories.map((memory) => memory.what)).toEqual(["kept"]);
    expect(result.records[0]?.toolResults?.map((entry) => entry.ok)).toEqual([false, true]);

    const feedback = lastUserText(contexts[1]);
    expect(feedback).toContain("1 of 2 ops applied.");
    expect(feedback).toContain("1. hindsight_upsert_memories error:");
    expect(feedback).toContain("2. hindsight_upsert_memories ok:");
    expect(feedback).toContain("state: 1 staged · 0 removed · not finalized");
  });

  it("blocks a finalize in the same batch as a failed mutation", async () => {
    const { request, contexts } = scriptedRequest([
      batchMessage([{ op: "upsert", memories: "oops" }, { op: "finalize" }]),
      batchMessage([{ op: "finalize" }]),
    ]);
    const result = await loop(request).run();

    // The model cannot see its failed sibling op, so the domain refuses the
    // blind finalize; the turn closes only on a later response.
    expect(result.requests).toBe(2);
    expect(result.records[0]?.toolResults?.map((entry) => entry.ok)).toEqual([false, false]);
    expect(result.result.memories).toHaveLength(0);
    const feedback = lastUserText(contexts[1]);
    expect(feedback).toContain("cannot finalize in this response");
    expect(feedback).toContain("state: 0 staged · 0 removed · not finalized");
  });

  it("ignores stray tool calls that arrive with a batch and says so", async () => {
    const spy = spyTools(memoryTools());
    const { request, contexts } = scriptedRequest([
      assistantMessage(
        [
          textBlock(batchText([{ op: "upsert", memories: [memoryInput()] }])),
          toolCall("hindsight_find_memories", { from_run: "last" }, "c1"),
        ],
        { stopReason: "toolUse" }
      ),
      batchMessage([{ op: "finalize" }]),
    ]);
    const result = await loop(request, { tools: spy.dispatcher }).run();

    expect(result.finalized).toBe(true);
    expect(spy.executed).toEqual(["hindsight_upsert_memories", "hindsight_finalize_turn"]);
    expect(result.records[0]?.toolResults?.map((entry) => entry.tool_call_id)).toEqual([
      "batch-1.0",
    ]);

    const messages = contexts[1]?.messages ?? [];
    expect(messages.some((message) => message.role === "toolResult")).toBe(false);
    const feedback = lastUserText(contexts[1]);
    expect(feedback).toContain("1 tool call(s) ignored");
    expect(feedback).toContain("state: 1 staged · 0 removed · not finalized");
  });

  it("fails the run after bounded rounds with no batch", async () => {
    const { request } = scriptedRequest([
      assistantMessage([textBlock("just prose")]),
      assistantMessage([toolCall("bash", { command: "ls" }, "c1")], { stopReason: "toolUse" }),
      assistantMessage([textBlock("more prose")]),
    ]);
    const error = await captureError(loop(request).run());

    expect(error.kind).toBe("protocol");
    expect(error.message).toContain("without a usable memory batch");
    expect(error.records).toHaveLength(3);
  });

  it("carries the found records' text and refs into the next response", async () => {
    const fact = {
      what: "The release codename is cobalt-731.",
      context: "project context",
    };
    const { dispatcher, ref } = committedMemory(fact);
    const { request, contexts } = scriptedRequest([
      batchMessage([{ op: "find", from_run: "last" }]),
      batchMessage([{ op: "finalize" }]),
    ]);
    const result = await loop(request, { tools: dispatcher }).run();

    const feedback = lastUserText(contexts[1]);
    expect(feedback).toContain(fact.what);
    expect(feedback).toContain(`${ref.chunk_id}#${ref.memory_id}`);
    // The record row keeps the dispatcher's own text, not a summary of it.
    const content = result.records[0]?.toolResults?.[0]?.content;
    expect(JSON.stringify(content)).toContain(fact.what);
  });

  it("carries the read records' fields into the next response", async () => {
    const fact = {
      what: "The release codename is cobalt-731.",
      context: "project context",
    };
    const { dispatcher, ref } = committedMemory(fact);
    const { request, contexts } = scriptedRequest([
      batchMessage([{ op: "read", refs: [ref] }]),
      batchMessage([{ op: "finalize" }]),
    ]);
    await loop(request, { tools: dispatcher }).run();

    const feedback = lastUserText(contexts[1]);
    expect(feedback).toContain(fact.what);
    expect(feedback).toContain(fact.context);
  });

  it("executes nothing when a prototype op rides along with a finalizing op", async () => {
    for (const name of ["constructor", "toString", "__proto__", "valueOf"]) {
      const spy = spyTools(memoryTools());
      const { request, contexts } = scriptedRequest([
        batchMessage([{ op: "upsert", memories: [memoryInput()], finalize: true }, { op: name }]),
        batchMessage([{ op: "finalize" }]),
      ]);
      const result = await loop(request, { tools: spy.dispatcher }).run();

      // The rejected batch ran nothing; only the next response's finalize did.
      expect(result.records[0]?.toolResults).toBeUndefined();
      expect(spy.executed).toEqual(["hindsight_finalize_turn"]);
      expect(result.result.memories).toHaveLength(0);
      expect(lastUserText(contexts[1])).toContain(`unknown op "${name}"`);
    }
  });

  it("ignores a tool call that follows a finalizing batch op", async () => {
    const spy = spyTools(memoryTools());
    const { request } = scriptedRequest([
      assistantMessage(
        [
          textBlock(batchText([{ op: "finalize" }])),
          toolCall("hindsight_find_memories", { from_run: "last" }, "c1"),
        ],
        { stopReason: "toolUse" }
      ),
    ]);
    const result = await loop(request, { tools: spy.dispatcher }).run();

    expect(spy.executed).toEqual(["hindsight_finalize_turn"]);
    expect(result.records[0]?.toolResults?.map((entry) => entry.name)).toEqual([
      "hindsight_finalize_turn",
    ]);
    expect(result.records[0]?.output.toolCalls.map((call) => call.id)).toEqual(["c1"]);
  });

  it("ignores a stray codemode call like any other tool call", async () => {
    const spy = spyTools(memoryTools());
    const { request } = scriptedRequest([
      assistantMessage(
        [
          textBlock(batchText([{ op: "finalize" }])),
          toolCall("codemode", { code: 'text("AFTER_TERMINAL_SENTINEL");' }, "later-code"),
        ],
        { stopReason: "toolUse" }
      ),
    ]);
    const result = await loop(request, { tools: spy.dispatcher }).run();

    // codemode has no special route: it is a stray call that never runs.
    expect(spy.executed).toEqual(["hindsight_finalize_turn"]);
    expect(result.records[0]?.toolResults?.map((entry) => entry.name)).toEqual([
      "hindsight_finalize_turn",
    ]);
  });
});

describe("request timing", () => {
  it("records ttft and the decode window from the stream event surface", async () => {
    let t = 0;
    const response = batchMessage([{ op: "finalize" }], "toolUse");
    const request: LiveRequestFunction = () => ({
      result: async () => response,
      async *[Symbol.asyncIterator]() {
        t = 10;
        yield { type: "start", partial: response };
        t = 40;
        yield { type: "text_delta", contentIndex: 0, delta: "hi", partial: response };
        t = 100;
        yield { type: "done", reason: "toolUse", message: response };
      },
    });
    const result = await loop(request, { now: () => t }).run();
    const record = result.records[0];
    expect(record?.ttftMs).toBe(40);
    expect(record?.decodeMs).toBe(60);
    expect(record?.durationMs).toBe(100);
  });
});

describe("real SDK loop integration", () => {
  async function createFauxRuntime() {
    const faux = createFauxCore({
      api: "faux-api",
      provider: "faux",
      models: [{ id: "faux-model", name: "Faux Model", contextWindow: 100_000, maxTokens: 4096 }],
    });
    const runtime = await ModelRuntime.create({ allowModelNetwork: false });
    runtime.registerProvider("faux", {
      name: "Faux",
      baseUrl: "http://localhost:1",
      api: "faux-api" as never,
      apiKey: "faux-key",
      streamSimple: faux.streamSimple as never,
      models: [
        {
          id: "faux-model",
          name: "Faux Model",
          api: "faux-api" as never,
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 100_000,
          maxTokens: 4096,
        },
      ],
    });
    const model = runtime.getModel("faux", "faux-model");
    if (!model) throw new Error("faux model was not registered");
    return { faux, runtime, model };
  }

  function fauxBatchMessage(ops: unknown[]): AssistantMessage {
    return fauxAssistantMessage([textBlock(batchText(ops))]);
  }

  it("drives multiple rounds through the real stream and finalizes", async () => {
    const { faux, runtime, model } = await createFauxRuntime();
    faux.setResponses([
      fauxBatchMessage([{ op: "upsert", memories: [memoryInput()] }]),
      fauxBatchMessage([{ op: "finalize" }]),
    ]);
    const result = await runLiveExtraction({
      context: baseContext(),
      model,
      request: runtime.streamSimple.bind(runtime),
      tools: memoryTools(),
      prompt: PROMPT,
    });
    expect(result.requests).toBe(2);
    expect(result.result.memories.map((memory) => memory.what)).toEqual(["new memory"]);
    expect(result.records.every((record) => record.usageReported)).toBe(true);
  });

  it("ignores stray tool calls before dispatch through the real stream", async () => {
    const { faux, runtime, model } = await createFauxRuntime();
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("bash", { command: "rm -rf /" }),
          fauxToolCall("read", { path: "secret" }),
          fauxToolCall("codemode", {}),
        ],
        { stopReason: "toolUse" }
      ),
      fauxBatchMessage([{ op: "finalize" }]),
    ]);
    const spy = spyTools(memoryTools());
    const result = await runLiveExtraction({
      context: baseContext(),
      model,
      request: runtime.streamSimple.bind(runtime),
      tools: spy.dispatcher,
      prompt: PROMPT,
    });
    expect(spy.executed).toEqual(["hindsight_finalize_turn"]);
    expect(result.finalized).toBe(true);
  });

  it("preserves the provided context and appends the suffix once", async () => {
    const { faux, runtime, model } = await createFauxRuntime();
    faux.setResponses([fauxBatchMessage([{ op: "finalize" }])]);
    const original = baseContext();
    const snapshot = structuredClone(original);
    const contexts: Context[] = [];
    const request: LiveRequestFunction = (m, c, o) => {
      contexts.push(structuredClone(c));
      return runtime.streamSimple(m, c, o);
    };
    await runLiveExtraction({
      context: original,
      model,
      request,
      tools: memoryTools(),
      prompt: PROMPT,
    });
    expect(original).toEqual(snapshot);
    const messages = contexts[0]?.messages ?? [];
    expect(messages).toHaveLength(snapshot.messages.length + 1);
    expect(messages.slice(0, snapshot.messages.length)).toEqual(snapshot.messages);
  });

  it("records usage from a failed response through the real stream", async () => {
    const { faux, runtime, model } = await createFauxRuntime();
    faux.setResponses([fauxAssistantMessage([], { stopReason: "error", errorMessage: "boom" })]);
    const error = await captureError(
      runLiveExtraction({
        context: baseContext(),
        model,
        request: runtime.streamSimple.bind(runtime),
        tools: memoryTools(),
        prompt: PROMPT,
        maxProviderRetries: 0,
      })
    );
    expect(error.kind).toBe("provider");
    expect(error.records).toHaveLength(1);
    expect(error.records[0]?.stopReason).toBe("error");
    expect(error.records[0]?.usageReported).toBe(true);
  });

  it("rechecks the guard before adopting a finalized result", async () => {
    const { faux, runtime, model } = await createFauxRuntime();
    faux.setResponses([fauxBatchMessage([{ op: "finalize" }])]);
    let calls = 0;
    const error = await captureError(
      runLiveExtraction({
        context: baseContext(),
        model,
        request: runtime.streamSimple.bind(runtime),
        tools: memoryTools(),
        prompt: PROMPT,
        guard: () => {
          calls += 1;
          if (calls > 1) throw new Error("changed");
        },
      })
    );
    expect(error.kind).toBe("guard");
    expect(error.finalized).toBe(true);
  });
});

describe("replacement graph validation", () => {
  it("rejects a finalize whose replacement drops an unasserted cause", () => {
    // A committed block created OLD; this reroll supersedes that block.
    const seed = memoryTools();
    seed.execute("hindsight_upsert_memories", { memories: [memoryInput({ what: "OLD" })] });
    seed.execute("hindsight_finalize_turn", {});
    const old = seed.getResult()?.memories[0];
    if (!old) throw new Error("expected a seeded memory");

    const reroll = createLiveMemoryTools({
      priorMemories: [old],
      sourceChunks: [currentChunk],
      currentChunk,
      committedBlocks: [],
      currentBankLabelGroups: [],
      supersededMemories: [old],
    });
    reroll.execute("hindsight_upsert_memories", {
      memories: [
        memoryInput({
          what: "EFFECT",
          causal_relations: [{ target_memory_ref: old.ref }],
        }),
      ],
    });
    const rejected = reroll.execute("hindsight_finalize_turn", {});
    expect(JSON.stringify(rejected)).toContain("which this replacement drops");
    expect(reroll.getResult() ?? null).toBeNull();

    // Re-asserting the cause makes the same replacement valid; the repair is the
    // model's next response, which clears the response-scoped failure ledger.
    reroll.beginResponse();
    reroll.execute("hindsight_upsert_memories", {
      memories: [memoryInput({ what: "OLD", ref: old.ref })],
    });
    reroll.execute("hindsight_finalize_turn", {});
    expect(
      reroll
        .getResult()
        ?.memories.map((memory) => memory.what)
        .sort()
    ).toEqual(["EFFECT", "OLD"]);
  });
});
