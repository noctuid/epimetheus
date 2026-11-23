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
  ToolResultMessage,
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
import type { LiveSourceChunk } from "../../src/live-extraction/types";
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

function isToolResult(message: Message): message is ToolResultMessage {
  return message.role === "toolResult";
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
      get capability() {
        return inner.capability;
      },
      execute(name, args) {
        executed.push(name);
        return inner.execute(name, args);
      },
      beginResponse: () => inner.beginResponse(),
      noteResponseFailure: () => inner.noteResponseFailure(),
      reject: (name, args, reason) => inner.reject(name, args, reason),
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
  it("runs multiple tool rounds and adopts only after finalize", async () => {
    const { request, contexts } = scriptedRequest([
      assistantMessage(
        [toolCall("hindsight_upsert_memories", { memories: [memoryInput()] }, "c1")],
        {
          stopReason: "toolUse",
        }
      ),
      assistantMessage([toolCall("hindsight_finalize_turn", {}, "c2")], { stopReason: "toolUse" }),
    ]);
    const result = await loop(request).run();

    expect(result.requests).toBe(2);
    expect(result.records).toHaveLength(2);
    expect(result.finalized).toBe(true);
    expect(result.result.memories.map((memory) => memory.what)).toEqual(["new memory"]);

    const secondContext = contexts[1];
    const toolResults = (secondContext?.messages ?? []).filter(
      (message) => message.role === "toolResult"
    );
    expect(toolResults.map((message) => message.toolCallId)).toEqual(["c1"]);
    expect(toolResults.every((message) => message.isError)).toBe(false);
  });

  it("does not dispatch mutations after finalization in the same batch", async () => {
    const spy = spyTools(memoryTools());
    const { request } = scriptedRequest([
      assistantMessage(
        [
          toolCall("hindsight_finalize_turn", {}, "f1"),
          toolCall("hindsight_upsert_memories", { memories: [memoryInput()] }, "c2"),
        ],
        { stopReason: "toolUse" }
      ),
    ]);
    const result = await loop(request, { tools: spy.dispatcher }).run();

    expect(spy.executed).toEqual(["hindsight_finalize_turn"]);
    expect(result.result.memories).toHaveLength(0);
  });

  it("rejects unavailable tools and invalid codemode calls before dispatch", async () => {
    const spy = spyTools(memoryTools());
    const { request, contexts } = scriptedRequest([
      assistantMessage(
        [
          toolCall("bash", { command: "rm -rf /" }, "c1"),
          toolCall("read", { path: "secret" }, "c2"),
          toolCall("codemode", {}, "c3"),
          toolCall("mcp__server__tool", {}, "c4"),
          toolCall("hindsight_recall", {}, "c5"),
        ],
        { stopReason: "toolUse" }
      ),
      assistantMessage([toolCall("hindsight_finalize_turn", {}, "c6")], {
        stopReason: "toolUse",
      }),
    ]);
    const result = await loop(request, { tools: spy.dispatcher }).run();

    expect(spy.executed).toEqual(["hindsight_finalize_turn"]);
    const secondContext = contexts[1];
    const rejected = (secondContext?.messages ?? []).filter(
      (message) => message.role === "toolResult"
    );
    expect(rejected).toHaveLength(5);
    expect(rejected.every((message) => message.isError)).toBe(true);
    expect(result.finalized).toBe(true);
  });

  it("aborts after three total rounds without a usable memory-tool call", async () => {
    const spy = spyTools(memoryTools());
    const { request } = scriptedRequest([
      assistantMessage([textBlock("thinking out loud")]),
      assistantMessage([toolCall("codemode", {}, "c1")], { stopReason: "toolUse" }),
      assistantMessage([textBlock("more prose")]),
      assistantMessage([toolCall("hindsight_finalize_turn", {}, "c2")], {
        stopReason: "toolUse",
      }),
    ]);

    const error = await captureError(loop(request, { tools: spy.dispatcher }).run());
    expect(error.message).toMatch(/without a usable memory-tool call/);
    expect(spy.executed).toEqual([]);
  });

  it("keeps the captured prefix immutable and appends the suffix once", async () => {
    const original = baseContext();
    const snapshot = structuredClone(original);
    const { request, contexts } = scriptedRequest([
      assistantMessage([toolCall("hindsight_finalize_turn", {}, "f1")], { stopReason: "toolUse" }),
    ]);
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
    const { request, contexts } = scriptedRequest([
      assistantMessage([toolCall("hindsight_finalize_turn", {}, "f1")], { stopReason: "toolUse" }),
    ]);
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
      assistantMessage([toolCall("hindsight_finalize_turn", {}, "f1")], { stopReason: "toolUse" }),
    ]);
    const result = await loop(request).run();

    expect(result.requests).toBe(2);
    const secondContext = contexts[1];
    const users = (secondContext?.messages ?? []).filter((message) => message.role === "user");
    expect(JSON.stringify(users[users.length - 1]?.content)).toContain("Finalize now.");
  });

  it("fails after three rounds without a tool call", async () => {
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
      assistantMessage([toolCall("hindsight_find_memories", {}, "c1")], { stopReason: "toolUse" }),
      assistantMessage([toolCall("hindsight_find_memories", {}, "c2")], { stopReason: "toolUse" }),
      assistantMessage([toolCall("hindsight_finalize_turn", {}, "c3")], { stopReason: "toolUse" }),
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
    const { request } = scriptedRequest([
      assistantMessage([toolCall("hindsight_find_memories", { from_run: "last" }, "c1")], {
        stopReason: "toolUse",
      }),
    ]);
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
    const { request } = scriptedRequest([
      assistantMessage([toolCall("hindsight_finalize_turn", {}, "f1")], { stopReason: "toolUse" }),
    ]);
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
    const { request } = scriptedRequest([
      assistantMessage([toolCall("hindsight_finalize_turn", {}, "f1")], { stopReason: "toolUse" }),
    ]);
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
    const { request } = scriptedRequest([
      assistantMessage([toolCall("hindsight_finalize_turn", {}, "f1")], { stopReason: "toolUse" }),
    ]);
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
      assistantMessage([toolCall("hindsight_finalize_turn", {}, "f1")], {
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
        result: async () =>
          assistantMessage([toolCall("hindsight_finalize_turn", {}, "f1")], {
            stopReason: "toolUse",
          }),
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
      assistantMessage([toolCall("hindsight_finalize_turn", {}, "f1")], { stopReason: "toolUse" }),
    ]);
    const result = await loop(request, {
      providerRetryBaseDelayMs: 0,
      onRequest: (record) => seen.push(record),
    }).run();
    expect(result.finalized).toBe(true);
    expect(result.requests).toBe(3);
    expect(seen.map((record) => record.stopReason)).toEqual(["error", "error", "toolUse"]);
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
    const { request } = scriptedRequest([
      assistantMessage([toolCall("hindsight_finalize_turn", {}, "f1")], { stopReason: "toolUse" }),
    ]);
    const result = await loop(request, { onRequest: (record) => seen.push(record) }).run();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBe(result.records[0]);
    expect(seen[0]?.output.toolCalls[0]?.name).toBe("hindsight_finalize_turn");
  });
});

/* ------------------------------------------------------------------ */
/* staged-state safety                                                 */
/* ------------------------------------------------------------------ */

describe("invalid tool arguments", () => {
  it("returns an actionable tool error without mutating accepted state", async () => {
    const { request, contexts } = scriptedRequest([
      assistantMessage(
        [
          toolCall(
            "hindsight_upsert_memories",
            { memories: [memoryInput({ what: "kept" })] },
            "c1"
          ),
        ],
        { stopReason: "toolUse" }
      ),
      assistantMessage(
        [
          toolCall(
            "hindsight_upsert_memories",
            { memories: [memoryInput({ what: "bad", entities: [""] })] },
            "c2"
          ),
        ],
        { stopReason: "toolUse" }
      ),
      assistantMessage([toolCall("hindsight_finalize_turn", {}, "c3")], { stopReason: "toolUse" }),
    ]);
    const result = await loop(request).run();

    const thirdContext = contexts[2];
    const rejected = (thirdContext?.messages ?? [])
      .filter(isToolResult)
      .find((message) => message.toolCallId === "c2");
    expect(rejected?.isError).toBe(true);
    expect(JSON.stringify(rejected?.content)).toContain("Error");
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
      assistantMessage(
        [toolCall("hindsight_upsert_memories", { memories: [memoryInput()] }, "c1")],
        {
          stopReason: "toolUse",
        }
      ),
      assistantMessage([toolCall("hindsight_finalize_turn", {}, "c2")], { stopReason: "toolUse" }),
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

describe("batched tool calls in one response", () => {
  it("executes upsert and finalize from a single request, in order", async () => {
    const { request } = scriptedRequest([
      assistantMessage(
        [
          toolCall("hindsight_upsert_memories", { memories: [memoryInput()] }, "c1"),
          toolCall("hindsight_finalize_turn", {}, "c2"),
        ],
        { stopReason: "toolUse" }
      ),
    ]);
    const result: LiveLoopResult = await loop(request).run();
    // One provider request carried both calls; the count line reports both.
    expect(result.requests).toBe(1);
    expect(result.records).toHaveLength(1);
    expect(result.records[0]?.output.toolCalls.map((call) => call.name)).toEqual([
      "hindsight_upsert_memories",
      "hindsight_finalize_turn",
    ]);
    expect(result.result.changes.created).toHaveLength(1);
  });

  it("refuses a batched finalize after a failed sibling call", async () => {
    const { request } = scriptedRequest([
      assistantMessage(
        [
          toolCall(
            "hindsight_upsert_memories",
            { memories: [memoryInput()], finalize: "yes" },
            "c1"
          ),
          toolCall("hindsight_finalize_turn", {}, "c2"),
        ],
        { stopReason: "toolUse" }
      ),
      assistantMessage([toolCall("hindsight_finalize_turn", {}, "c3")], { stopReason: "toolUse" }),
    ]);
    const result: LiveLoopResult = await loop(request).run();
    // The blind finalize is refused: the model cannot see its failed sibling
    // within one response. The turn closes only on a later response.
    expect(result.requests).toBe(2);
    expect(result.records[0]?.toolResults?.map((entry) => entry.ok)).toEqual([false, false]);
    expect(result.result.changes.created).toHaveLength(0);
  });

  it("refuses a batched upsert(finalize) after a failed sibling call", async () => {
    const { request } = scriptedRequest([
      assistantMessage(
        [
          toolCall("hindsight_upsert_memories", { memories: "oops" }, "c1"),
          toolCall(
            "hindsight_upsert_memories",
            { memories: [memoryInput()], finalize: true },
            "c2"
          ),
        ],
        { stopReason: "toolUse" }
      ),
      assistantMessage(
        [
          toolCall(
            "hindsight_upsert_memories",
            { memories: [memoryInput()], finalize: true },
            "c3"
          ),
        ],
        { stopReason: "toolUse" }
      ),
    ]);
    const result: LiveLoopResult = await loop(request).run();
    expect(result.requests).toBe(2);
    expect(result.records[0]?.toolResults?.map((entry) => entry.ok)).toEqual([false, false]);
    expect(result.result.changes.created).toHaveLength(1);
  });

  it("refuses a batched finalize after a failed unknown (e.g. misspelled) call", async () => {
    const { request } = scriptedRequest([
      assistantMessage(
        [
          toolCall("hindsight_upsert_memory", { memories: [memoryInput()] }, "c1"),
          toolCall("hindsight_finalize_turn", {}, "c2"),
        ],
        { stopReason: "toolUse" }
      ),
      assistantMessage([toolCall("hindsight_finalize_turn", {}, "c3")], { stopReason: "toolUse" }),
    ]);
    const result: LiveLoopResult = await loop(request).run();
    // An unknown name may have been meant as a mutation, so it poisons the
    // sibling finalize just like a known mutating failure.
    expect(result.requests).toBe(2);
    expect(result.records[0]?.toolResults?.map((entry) => entry.ok)).toEqual([false, false]);
    expect(result.result.memories).toHaveLength(0);
  });
});

describe("request timing", () => {
  it("records ttft and the decode window from the stream event surface", async () => {
    let t = 0;
    const response = assistantMessage([toolCall("hindsight_finalize_turn", {}, "c1")], {
      stopReason: "toolUse",
    });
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

  function fauxMemoryArgs(memories: Record<string, unknown>[]): JsonObject {
    return { memories } as unknown as JsonObject;
  }

  it("drives multiple rounds through the real stream and finalizes", async () => {
    const { faux, runtime, model } = await createFauxRuntime();
    faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("hindsight_upsert_memories", fauxMemoryArgs([memoryInput()]))],
        { stopReason: "toolUse" }
      ),
      fauxAssistantMessage([fauxToolCall("hindsight_finalize_turn", {})], {
        stopReason: "toolUse",
      }),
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

  it("gates unavailable tools and invalid codemode calls before dispatch through the real stream", async () => {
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
      fauxAssistantMessage([fauxToolCall("hindsight_finalize_turn", {})], {
        stopReason: "toolUse",
      }),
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
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("hindsight_finalize_turn", {})], {
        stopReason: "toolUse",
      }),
    ]);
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
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("hindsight_finalize_turn", {})], {
        stopReason: "toolUse",
      }),
    ]);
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
