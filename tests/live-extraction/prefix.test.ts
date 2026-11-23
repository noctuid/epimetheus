/**
 * Behavior tests for live-extraction prefix projection and capture.
 *
 * These exercise the real production helpers against the Pi 1.0.4 public API.
 * Capture uses a fake Pi boundary and a real temporary session file; the parent
 * session manager is never touched. The anchored/consolidated append paths are
 * driven through the explicit capability override so both wire outcomes are
 * covered without a provider call.
 */

import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Api,
  type AssistantMessage,
  type Context,
  createFauxCore,
  fauxAssistantMessage,
  getDeclaredTools,
  type Message,
  type Model,
  type SystemMessage,
  type Tool,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionFactory,
  ModelRuntime,
  type NormalizedBuildSystemPromptOptions,
  SessionManager,
  SettingsManager,
  type ToolInfo,
} from "@earendil-works/pi-coding-agent";
import {
  createLiveCapture,
  type LiveCaptureOptions,
  type LiveContextEvent,
  type LiveFrozenBounds,
  type LiveFrozenCapture,
  reconstructSavedPrefix,
} from "../../src/live-extraction/capture";
import { findUnsafeMetadataKeys } from "../../src/live-extraction/descriptor";
import {
  appendMemoryToolDeclarations,
  applyForcedSystemPrompt,
  applyLiveProjection,
  detectToolAdditionCapability,
  filterHiddenDeclarations,
  LIVE_MEMORY_TOOL_POLICY,
  type LiveToolAdditionCapability,
  normalizeLiveProjection,
} from "../../src/live-extraction/prefix";
import { savedResolvedOptions } from "../../src/live-extraction/resolved-options";
import type { LiveToolSchemaInfo } from "../../src/live-extraction/tools";
import { setupTempAgentDir } from "../fixtures";

/* ------------------------------------------------------------------ */
/* fixtures                                                            */
/* ------------------------------------------------------------------ */

function tool(name: string): Tool {
  return { name, description: `${name} desc`, parameters: { type: "object" } };
}

function schema(name: string): LiveToolSchemaInfo {
  return { name, description: `${name} desc`, parameters: { type: "object" } };
}

function systemMessage(overrides: Partial<SystemMessage> = {}): SystemMessage {
  return { role: "system", content: "", timestamp: 0, ...overrides };
}

function userMessage(text: string): Message {
  return { role: "user", content: [{ type: "text", text }], timestamp: 1 };
}

function assistantMessage(text: string, timestamp = 2): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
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
    timestamp,
  };
}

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

function withCompat(compat: Record<string, boolean>, api = "openai-completions"): Model<Api> {
  return model({ api, compat } as Partial<Model<Api>>);
}

function messageText(message: Message): string {
  if (typeof message.content === "string") return message.content;
  return message.content
    .map((block) => ("text" in block && typeof block.text === "string" ? block.text : ""))
    .join("");
}

/* ------------------------------------------------------------------ */
/* projection helpers                                                  */
/* ------------------------------------------------------------------ */

describe("live prefix projection", () => {
  it("removes hidden names from both tool fields and drops empty fields", () => {
    const message = systemMessage({
      toolsAdded: [tool("a"), tool("hidden")],
      toolsRemoved: [{ name: "old" }, { name: "hidden" }],
    });
    const [filtered] = filterHiddenDeclarations([message], new Set(["hidden"]));
    const system = filtered as SystemMessage;
    expect(system.toolsAdded?.map((entry) => entry.name)).toEqual(["a"]);
    expect(system.toolsRemoved?.map((entry) => entry.name)).toEqual(["old"]);
  });

  it("drops a tool field that becomes empty", () => {
    const [filtered] = filterHiddenDeclarations(
      [systemMessage({ toolsAdded: [tool("hidden")] })],
      new Set(["hidden"])
    );
    expect((filtered as SystemMessage).toolsAdded).toBeUndefined();
  });

  it("returns the input unchanged when nothing is hidden", () => {
    const messages: Message[] = [userMessage("hi"), systemMessage({ content: "base" })];
    expect(filterHiddenDeclarations(messages, new Set())).toEqual(messages);
  });

  it("filters only when projection metadata is known", () => {
    const messages: Message[] = [systemMessage({ toolsAdded: [tool("a"), tool("hidden")] })];
    const known = { hiddenDeclarations: ["hidden"], known: true };
    expect(
      (applyLiveProjection(messages, known)[0] as SystemMessage).toolsAdded?.map(
        (entry) => entry.name
      )
    ).toEqual(["a"]);
    expect(applyLiveProjection(messages, { hiddenDeclarations: ["hidden"], known: false })).toEqual(
      messages
    );
  });

  it("normalizes valid metadata and rejects malformed values", () => {
    expect(normalizeLiveProjection({ hiddenDeclarations: ["a"], known: true })).toEqual({
      hiddenDeclarations: ["a"],
      known: true,
    });
    expect(normalizeLiveProjection(undefined)).toBeUndefined();
    expect(normalizeLiveProjection({ known: true })).toBeUndefined();
    expect(normalizeLiveProjection({ hiddenDeclarations: [1], known: true })).toBeUndefined();
  });

  it("rebuilds a forced system-prompt head and reports it", () => {
    const messages: Message[] = [
      systemMessage({ content: "BASE", toolsAdded: [tool("a")] }),
      userMessage("hi"),
    ];
    const result = applyForcedSystemPrompt(messages, "FORCED");
    expect(result.forced).toBe(true);
    const head = result.messages[0] as SystemMessage;
    expect(head.content).toBe("FORCED");
    expect(head.toolsAdded?.map((entry) => entry.name)).toEqual(["a"]);
    expect(result.messages).toHaveLength(2);
  });

  it("leaves a matching system prompt unchanged", () => {
    const messages: Message[] = [systemMessage({ content: "SAME" }), userMessage("hi")];
    expect(applyForcedSystemPrompt(messages, "SAME").forced).toBe(false);
  });

  it("tracks first-declaration tool names without duplication", () => {
    const messages: Message[] = [
      systemMessage({ toolsAdded: [tool("a"), tool("b")] }),
      systemMessage({ toolsAdded: [tool("a"), tool("c")] }),
    ];
    expect(getDeclaredTools(messages).map((entry) => entry.name)).toEqual(["a", "b", "c"]);
  });
});

/* ------------------------------------------------------------------ */
/* tool addition capability + append                                   */
/* ------------------------------------------------------------------ */

describe("memory-tool declaration append", () => {
  it("anchors additions on absent flags and refuses only on an explicit false", () => {
    // An absent flag means the registry does not model the capability; only an
    // explicit false disables tail anchoring (consolidation would break the
    // inherited wire prefix and forfeit prompt-cache reuse).
    expect(detectToolAdditionCapability(model())).toEqual({
      anchoredAdditions: true,
      api: "faux",
    });
    expect(
      detectToolAdditionCapability(
        withCompat({ supportsMidConvoSystemMessages: true, supportsMidConvoToolAdditions: true })
      ).anchoredAdditions
    ).toBe(true);
    expect(
      detectToolAdditionCapability(withCompat({ supportsMidConvoSystemMessages: true }))
        .anchoredAdditions
    ).toBe(true);
    expect(
      detectToolAdditionCapability(
        withCompat(
          { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true },
          "anthropic-messages"
        )
      ).anchoredAdditions
    ).toBe(true);
    expect(
      detectToolAdditionCapability(withCompat({ supportsMidConvoSystemMessages: false }))
        .anchoredAdditions
    ).toBe(false);
    expect(
      detectToolAdditionCapability(
        withCompat({
          supportsMidConvoToolAdditions: false,
          supportsMidConvoToolChanges: false,
          supportsAdditionalTools: false,
          supportsToolSearch: false,
        })
      ).anchoredAdditions
    ).toBe(false);
  });

  it("honors an explicit false on the flag its API family actually uses", () => {
    // Each API family models mid-conversation additions with a different flag;
    // an absent flag from another family must not overrule an explicit false.
    expect(
      detectToolAdditionCapability(
        withCompat(
          { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: false },
          "anthropic-messages"
        )
      ).anchoredAdditions
    ).toBe(false);
    expect(
      detectToolAdditionCapability(
        withCompat(
          {
            supportsMidConvoSystemMessages: true,
            supportsAdditionalTools: false,
            supportsToolSearch: false,
          },
          "openai-responses"
        )
      ).anchoredAdditions
    ).toBe(false);
    expect(
      detectToolAdditionCapability(
        withCompat(
          { supportsMidConvoSystemMessages: true, supportsMidConvoToolAdditions: false },
          "openai-completions"
        )
      ).anchoredAdditions
    ).toBe(false);
  });

  it("appends a tail system delta and leaves the earlier declarations intact", () => {
    const leading = systemMessage({ content: "SYSTEM", toolsAdded: [tool("read")] });
    const context: Context = { messages: [leading, userMessage("hi")] };
    const capability: LiveToolAdditionCapability = {
      anchoredAdditions: true,
      api: "anthropic-messages",
    };
    const result = appendMemoryToolDeclarations(context, [schema("hindsight_finalize_turn")], {
      model: model(),
      capability,
    });
    expect(result.mode).toBe("system-delta");
    expect(result.cacheUncertain).toBe(false);
    expect(result.warning).toBeUndefined();
    expect(result.context.messages[0]).toEqual(leading);
    const tail = result.context.messages.at(-1) as SystemMessage;
    expect(tail.role).toBe("system");
    expect(tail.content).toContain(LIVE_MEMORY_TOOL_POLICY);
    expect(tail.content).toContain("only the Hindsight memory tools");
    expect(tail.content).toContain("entirely inert");
    // The exact schemas ride the delta text — the one channel that always
    // reaches the model regardless of provider tool-declaration support.
    expect(tail.content).toContain('"name":"hindsight_finalize_turn"');
    expect(tail.toolsAdded?.map((entry) => entry.name)).toEqual(["hindsight_finalize_turn"]);
    expect(context.messages).toHaveLength(2);
  });

  it("keeps the inherited prefix byte-identical while adding the policy tail", () => {
    const leading = systemMessage({
      content: "SYSTEM",
      sections: { preamble: "PREAMBLE" },
      toolsAdded: [tool("read"), tool("hidden")],
      timestamp: 11,
    });
    const history: Message[] = [leading, userMessage("hi"), assistantMessage("reply")];
    const context: Context = { messages: history };
    const result = appendMemoryToolDeclarations(context, [schema("hindsight_upsert_memories")], {
      model: model(),
      capability: { anchoredAdditions: true, api: "anthropic-messages" },
    });
    // The inherited prefix is the same objects, unmodified and un-reordered.
    expect(result.context.messages.slice(0, history.length)).toEqual(history);
    result.context.messages.slice(0, history.length).forEach((message, index) => {
      expect(message).toBe(history[index]!);
    });
    expect(result.context.messages).toHaveLength(history.length + 1);
    const tail = result.context.messages.at(-1) as SystemMessage;
    expect(tail.content).toContain(LIVE_MEMORY_TOOL_POLICY);
    expect(tail.content).toContain('"name":"hindsight_upsert_memories"');
    expect(tail.toolsAdded?.map((entry) => entry.name)).toEqual(["hindsight_upsert_memories"]);
  });

  it("never rewrites the request tool list", () => {
    const inherited = tool("read");
    const context: Context = { messages: [userMessage("hi")], tools: [inherited] };
    const result = appendMemoryToolDeclarations(context, [schema("hindsight_read_memories")], {
      model: model(),
      capability: { anchoredAdditions: false, api: "faux" },
    });
    expect(result.mode).toBe("consolidated-system");
    expect(result.context.tools).toEqual([inherited]);
    expect(context.tools).toEqual([inherited]);
    expect(result.context.messages.at(-1)?.role).toBe("system");
  });

  it("warns when the provider consolidates the appended delta", () => {
    const capability: LiveToolAdditionCapability = {
      anchoredAdditions: false,
      api: "openai-completions",
    };
    const result = appendMemoryToolDeclarations(
      { messages: [userMessage("hi")] },
      [schema("hindsight_find_memories")],
      { model: model(), capability }
    );
    expect(result.mode).toBe("consolidated-system");
    expect(result.cacheUncertain).toBe(true);
    expect(result.warning).toContain("consolidates");
    expect(result.warning).toContain("not wire-identical");
  });

  it("does not declare a memory tool twice", () => {
    const first = appendMemoryToolDeclarations(
      { messages: [userMessage("hi")] },
      [schema("hindsight_read_memories")],
      { model: model() }
    );
    const second = appendMemoryToolDeclarations(
      first.context,
      [schema("hindsight_read_memories")],
      { model: model() }
    );
    expect(second.declaredToolNames).toEqual([]);
    expect(getDeclaredTools(second.context.messages).map((entry) => entry.name)).toEqual([
      "hindsight_read_memories",
    ]);
  });

  it("rejects an incomplete declaration", () => {
    expect(() =>
      appendMemoryToolDeclarations(
        { messages: [] },
        [{ name: "hindsight_finalize_turn", description: "", parameters: {} }],
        { model: model() }
      )
    ).toThrow("description");
  });
});

/* ------------------------------------------------------------------ */
/* capture + reconstruct                                               */
/* ------------------------------------------------------------------ */

interface FakeSessionManager {
  getBranch(): Array<{ type: string; message?: Message }>;
  getSessionId(): string;
  getSessionFile(): string | undefined;
  buildSessionProjection(): { messages: Message[] };
}

interface FakePi {
  pi: ExtensionAPI;
  handlers: Map<string, (...args: unknown[]) => unknown>;
  allTools: ToolInfo[];
  activeTools: string[];
}

function toolInfo(name: string, exposure = "direct"): ToolInfo {
  return {
    name,
    description: `${name} desc`,
    parameters: {},
    exposure,
    sourceInfo: {},
  } as ToolInfo;
}

function fakePi(): FakePi {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const state: FakePi = {
    handlers,
    allTools: [toolInfo("read"), toolInfo("hidden", "hidden")],
    activeTools: ["read", "hidden"],
    pi: {} as ExtensionAPI,
  };
  state.pi = {
    on: (event: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(event, handler);
    },
    getAllTools: () => state.allTools,
    getActiveTools: () => [...state.activeTools],
  } as unknown as ExtensionAPI;
  (state.pi as unknown as { handlers: typeof handlers }).handlers = handlers;
  return state;
}

function fakeSessionManager(
  branch: Array<{ type: string; message?: Message }>
): FakeSessionManager {
  return {
    getBranch: () => branch,
    getSessionId: () => "sess-1",
    getSessionFile: () => "/tmp/sess-1.jsonl",
    buildSessionProjection: () => ({ messages: [] }),
  };
}

function fakeCtx(
  manager: FakeSessionManager,
  overrides: Partial<ExtensionContext> = {}
): ExtensionContext {
  return {
    cwd: "/test/project",
    model: model(),
    thinkingLevel: "low",
    modelRegistry: {} as ExtensionContext["modelRegistry"],
    sessionManager: manager,
    ...overrides,
  } as unknown as ExtensionContext;
}

function normalizedOptions(
  overrides: Partial<NormalizedBuildSystemPromptOptions> = {}
): NormalizedBuildSystemPromptOptions {
  return { hiddenTools: [], ...overrides } as NormalizedBuildSystemPromptOptions;
}

function runBeforeAgentStart(
  pi: FakePi | ExtensionAPI,
  options: NormalizedBuildSystemPromptOptions
): void {
  const handlers = (pi as unknown as FakePi).handlers;
  const handler = handlers.get("before_agent_start");
  if (!handler) throw new Error("before_agent_start was not registered");
  handler({ systemPromptOptions: options });
}

describe("live capture", () => {
  it("registers the current request-time hooks", () => {
    const { pi, handlers } = fakePi();
    createLiveCapture(pi);
    expect(handlers.has("before_agent_start")).toBe(true);
    expect(handlers.has("context_with_system")).toBe(true);
    expect(handlers.has("before_provider_request")).toBe(true);
  });

  it("freezes the observed prefix and appends the final native assistant", () => {
    const { pi } = fakePi();
    const finalAssistant = assistantMessage("FINAL-ASSISTANT");
    const manager = fakeSessionManager([
      { type: "message", message: finalAssistant },
      { type: "custom" },
    ]);
    const ctx = fakeCtx(manager);
    const capture = createLiveCapture(pi);
    runBeforeAgentStart(pi, normalizedOptions());
    capture.observeContext(
      { messages: [systemMessage({ content: "SYSTEM" }), userMessage("PROMPT")] },
      ctx
    );
    const frozen = capture.freezeAtSettlement(ctx);

    expect(frozen.context.messages.map(messageText)).toEqual([
      "SYSTEM",
      "PROMPT",
      "FINAL-ASSISTANT",
    ]);
    expect(frozen.model.id).toBe("faux-model");
    expect(frozen.streamOptions.sessionId).toBe("sess-1");
    expect(frozen.streamOptions.reasoning).toBe("low");
    expect(frozen.metadata.model).toBe("faux-model");
    expect(frozen.metadata.provider).toBe("faux");
    expect(frozen.metadata.thinking).toBe("low");
    expect(findUnsafeMetadataKeys(frozen.metadata)).toEqual([]);
  });

  it("uses the request-time model and thinking level, not the settlement context", () => {
    const { pi } = fakePi();
    const manager = fakeSessionManager([{ type: "message", message: assistantMessage("REPLY") }]);
    const ctx = fakeCtx(manager, { model: model({ id: "request-model" }), thinkingLevel: "high" });
    const capture = createLiveCapture(pi);
    runBeforeAgentStart(pi, normalizedOptions());
    capture.observeContext({ messages: [userMessage("PROMPT")] }, ctx);

    ctx.model = model({ id: "newer-model" });
    ctx.thinkingLevel = "off";
    const frozen = capture.freezeAtSettlement(ctx);
    expect(frozen.model.id).toBe("request-model");
    expect(frozen.streamOptions.reasoning).toBe("high");
    expect(frozen.metadata.thinking).toBe("high");
  });

  it("prefers the observed reasoning over the context thinking level", () => {
    const { pi } = fakePi();
    const manager = fakeSessionManager([{ type: "message", message: assistantMessage("REPLY") }]);
    const ctx = fakeCtx(manager, { thinkingLevel: "high" });
    const capture = createLiveCapture(pi, { resolvedOptions: () => ({ reasoning: "low" }) });
    runBeforeAgentStart(pi, normalizedOptions());
    capture.observeContext({ messages: [userMessage("PROMPT")] }, ctx);
    const requestHandler = (pi as unknown as FakePi).handlers.get("before_provider_request");
    requestHandler?.({ payload: {} }, ctx);
    const frozen = capture.freezeAtSettlement(ctx);

    expect(frozen.streamOptions.reasoning).toBe("low");
    expect(savedResolvedOptions(frozen.metadata.request_options)?.reasoning).toBe(
      frozen.streamOptions.reasoning
    );
  });

  it("does not alias caller-owned nested request controls after freeze", () => {
    const { pi } = fakePi();
    const manager = fakeSessionManager([{ type: "message", message: assistantMessage("REPLY") }]);
    const ctx = fakeCtx(manager);
    const controls = {
      samplingParams: { top_p: 0.8 },
      thinkingBudgets: { low: 512 },
    };
    const capture = createLiveCapture(pi, { streamOptions: controls });
    runBeforeAgentStart(pi, normalizedOptions());
    capture.observeContext({ messages: [userMessage("PROMPT")] }, ctx);
    const frozen = capture.freezeAtSettlement(ctx);

    controls.samplingParams.top_p = 0.1;
    controls.thinkingBudgets.low = 1;
    expect(frozen.streamOptions.samplingParams).toEqual({ top_p: 0.8 });
    expect(frozen.streamOptions.thinkingBudgets).toEqual({ low: 512 });
  });

  it("does not duplicate the final assistant when it is already observed", () => {
    const { pi } = fakePi();
    const finalAssistant = assistantMessage("FINAL", 7);
    const manager = fakeSessionManager([{ type: "message", message: finalAssistant }]);
    const ctx = fakeCtx(manager);
    const capture = createLiveCapture(pi);
    runBeforeAgentStart(pi, normalizedOptions());
    capture.observeContext(
      { messages: [systemMessage({ content: "SYSTEM" }), userMessage("PROMPT"), finalAssistant] },
      ctx
    );
    const frozen = capture.freezeAtSettlement(ctx);
    expect(frozen.context.messages.map(messageText)).toEqual(["SYSTEM", "PROMPT", "FINAL"]);
  });

  it("replays hidden declarations from the captured loadout", () => {
    const { pi } = fakePi();
    const manager = fakeSessionManager([{ type: "message", message: assistantMessage("REPLY") }]);
    const ctx = fakeCtx(manager);
    const capture = createLiveCapture(pi);
    runBeforeAgentStart(pi, normalizedOptions({ hiddenTools: ["hidden"] }));
    capture.observeContext(
      {
        messages: [
          systemMessage({ content: "SYSTEM", toolsAdded: [tool("read"), tool("hidden")] }),
          userMessage("PROMPT"),
        ],
      },
      ctx
    );
    const frozen = capture.freezeAtSettlement(ctx);
    const system = frozen.context.messages[0] as SystemMessage;
    expect(system.toolsAdded?.map((entry) => entry.name)).toEqual(["read"]);
    expect(frozen.metadata.projection).toEqual({ known: true, hiddenDeclarations: ["hidden"] });
  });

  it("reports an unknown projection when the loadout changed after capture", () => {
    const pi = fakePi();
    const manager = fakeSessionManager([{ type: "message", message: assistantMessage("REPLY") }]);
    const ctx = fakeCtx(manager);
    const capture = createLiveCapture(pi.pi);
    runBeforeAgentStart(pi, normalizedOptions({ hiddenTools: ["hidden"] }));
    pi.activeTools = ["read"];
    capture.observeContext({ messages: [userMessage("PROMPT")] }, ctx);
    const frozen = capture.freezeAtSettlement(ctx);
    expect(frozen.metadata.projection).toMatchObject({
      known: false,
      reason: "tool-loadout-changed",
    });
    expect(frozen.warnings.join(" ")).toContain("changed");
  });

  it("isolates the frozen snapshot from later mutation of the source", () => {
    const { pi } = fakePi();
    const manager = fakeSessionManager([{ type: "message", message: assistantMessage("REPLY") }]);
    const ctx = fakeCtx(manager);
    const capture = createLiveCapture(pi);
    runBeforeAgentStart(pi, normalizedOptions());
    const source: Message[] = [userMessage("ORIGINAL")];
    capture.observeContext({ messages: source } as LiveContextEvent, ctx);
    source.push(userMessage("ADDED-LATER"));
    const frozen = capture.freezeAtSettlement(ctx);
    expect(frozen.context.messages.map(messageText)).toEqual(["ORIGINAL", "REPLY"]);

    const before = frozen.context.messages.map(messageText);
    frozen.context.messages.push(userMessage("MUTATED"));
    expect(capture.freezeAtSettlement(ctx).context.messages.map(messageText)).toEqual(before);
  });

  it("freezes the resolved foreground controls and persists them for a cold restore", () => {
    const { pi } = fakePi();
    const manager = fakeSessionManager([{ type: "message", message: assistantMessage("REPLY") }]);
    const ctx = fakeCtx(manager);
    const capture = createLiveCapture(pi, {
      resolvedOptions: () => ({
        temperature: 0.3,
        maxTokens: 2048,
        samplingParams: { top_p: 0.7 },
        // Resolved values win over an older descriptor-carried setting.
        cacheRetention: "long",
      }),
    });
    runBeforeAgentStart(pi, normalizedOptions());
    const requestHandler = (pi as unknown as FakePi).handlers.get("before_provider_request");
    requestHandler?.({ payload: {} }, ctx);
    capture.observeContext({ messages: [userMessage("PROMPT")] }, ctx);
    const frozen = capture.freezeAtSettlement(ctx);

    expect(frozen.streamOptions.temperature).toBe(0.3);
    expect(frozen.streamOptions.maxTokens).toBe(2048);
    expect(frozen.streamOptions.samplingParams).toEqual({ top_p: 0.7 });
    expect(frozen.streamOptions.cacheRetention).toBe("long");

    const requestOptions = frozen.metadata.request_options ?? {};
    const resolved = requestOptions.resolved_stream_options as Record<string, unknown>;
    expect(resolved).toEqual({
      temperature: 0.3,
      maxTokens: 2048,
      samplingParams: { top_p: 0.7 },
      cacheRetention: "long",
    });
    // The cold path restores the observed controls from the saved descriptor.
    expect(
      savedResolvedOptions(requestOptions as unknown as Record<string, unknown>)
    ).toMatchObject({ temperature: 0.3, maxTokens: 2048, cacheRetention: "long" });
    expect(findUnsafeMetadataKeys(frozen.metadata)).toEqual([]);
  });

  it("keeps the descriptor-carried settings when the boundary is unobserved", () => {
    const { pi } = fakePi();
    const manager = fakeSessionManager([{ type: "message", message: assistantMessage("REPLY") }]);
    const ctx = fakeCtx(manager);
    // No resolved observation (e.g. a Pi version whose stream boundary differs).
    const capture = createLiveCapture(pi, {
      streamOptions: { maxTokens: 256, temperature: 0.1 },
    });
    runBeforeAgentStart(pi, normalizedOptions());
    const requestHandler = (pi as unknown as FakePi).handlers.get("before_provider_request");
    requestHandler?.({ payload: {} }, ctx);
    capture.observeContext({ messages: [userMessage("PROMPT")] }, ctx);
    const frozen = capture.freezeAtSettlement(ctx);

    expect(frozen.streamOptions.maxTokens).toBe(256);
    expect(frozen.streamOptions.temperature).toBe(0.1);
    const requestOptions = frozen.metadata.request_options ?? {};
    expect(requestOptions.resolved_stream_options).toBeUndefined();
    expect(
      savedResolvedOptions(requestOptions as unknown as Record<string, unknown>)
    ).toMatchObject({ maxTokens: 256, temperature: 0.1 });
  });

  it("drops credentials and a tool-suppressing choice from the safe stream options", () => {
    const { pi } = fakePi();
    const manager = fakeSessionManager([{ type: "message", message: assistantMessage("REPLY") }]);
    const ctx = fakeCtx(manager);
    const capture = createLiveCapture(pi, {
      streamOptions: {
        cacheRetention: "long",
        maxTokens: 256,
        apiKey: "SECRET",
        headers: { authorization: "SECRET" },
        toolChoice: "none",
      } as unknown as LiveCaptureOptions["streamOptions"],
    });
    runBeforeAgentStart(pi, normalizedOptions());
    capture.observeContext({ messages: [userMessage("PROMPT")] }, ctx);
    const frozen = capture.freezeAtSettlement(ctx);
    expect(frozen.streamOptions.cacheRetention).toBe("long");
    expect(frozen.streamOptions.maxTokens).toBe(256);
    expect("apiKey" in frozen.streamOptions).toBe(false);
    expect("headers" in frozen.streamOptions).toBe(false);
    expect("toolChoice" in frozen.streamOptions).toBe(false);
    expect(findUnsafeMetadataKeys(frozen.metadata)).toEqual([]);
  });
});

/* ------------------------------------------------------------------ */
/* reconstructSavedPrefix                                              */
/* ------------------------------------------------------------------ */

function writeSessionChain(dir: string, sessionId: string): string {
  const file = join(dir, `${sessionId}.jsonl`);
  const lines = [
    JSON.stringify({
      type: "session",
      version: 3,
      id: sessionId,
      timestamp: "2026-01-01T00:00:00Z",
      cwd: "/test/project",
    }),
    JSON.stringify({
      type: "message",
      id: "sys",
      parentId: null,
      timestamp: "2026-01-01T00:00:00Z",
      message: {
        role: "system",
        content: "SYS",
        toolsAdded: [tool("read"), tool("hidden")],
        timestamp: 0,
      },
    }),
    JSON.stringify({
      type: "message",
      id: "u1",
      parentId: "sys",
      timestamp: "2026-01-01T00:00:01Z",
      message: { role: "user", content: [{ type: "text", text: "first" }], timestamp: 1 },
    }),
    JSON.stringify({
      type: "message",
      id: "a1",
      parentId: "u1",
      timestamp: "2026-01-01T00:00:02Z",
      message: assistantMessage("reply one"),
    }),
    JSON.stringify({
      type: "message",
      id: "u2",
      parentId: "a1",
      timestamp: "2026-01-01T00:00:03Z",
      message: { role: "user", content: [{ type: "text", text: "second" }], timestamp: 3 },
    }),
    JSON.stringify({
      type: "message",
      id: "a2",
      parentId: "u2",
      timestamp: "2026-01-01T00:00:04Z",
      message: assistantMessage("reply two"),
    }),
  ];
  writeFileSync(file, `${lines.join("\n")}\n`, "utf8");
  return file;
}

describe("reconstructSavedPrefix", () => {
  const dir = mkdtempSync(join(tmpdir(), "epimetheus-live-prefix-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const bounds: LiveFrozenBounds = {
    sessionId: "sess-1",
    startEntryId: "u1",
    endEntryId: "a1",
    nativeEntryIds: ["u1", "a1"],
  };

  it("reconstructs the frozen leaf, not the newer session tail", () => {
    const file = writeSessionChain(dir, "sess-1");
    const before = readFileSync(file, "utf8");
    const result = reconstructSavedPrefix({ cwd: "/test/project" }, file, bounds, {
      model: "faux-model",
      provider: "faux",
      projection: { known: true, hiddenDeclarations: [] },
    });
    expect(result.context.messages.map(messageText)).toEqual(["SYS", "first", "reply one"]);
    expect(result.fidelity).toBe("exact");
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("applies the saved hidden-declaration projection", () => {
    const file = writeSessionChain(dir, "sess-hidden");
    const result = reconstructSavedPrefix(
      { cwd: "/test/project" },
      file,
      { ...bounds, sessionId: "sess-hidden" },
      {
        model: "faux-model",
        provider: "faux",
        projection: { known: true, hiddenDeclarations: ["hidden"] },
      }
    );
    const system = result.context.messages[0] as SystemMessage;
    expect(system.toolsAdded?.map((entry) => entry.name)).toEqual(["read"]);
    expect(result.fidelity).toBe("exact");
  });

  it("replays a saved forced system prompt", () => {
    const file = writeSessionChain(dir, "sess-forced");
    const result = reconstructSavedPrefix(
      { cwd: "/test/project" },
      file,
      { ...bounds, sessionId: "sess-forced" },
      {
        model: "faux-model",
        provider: "faux",
        projection: { known: true, hiddenDeclarations: [] },
        system: { forced: true, force_prompt: "FORCED" },
      }
    );
    const system = result.context.messages[0] as SystemMessage;
    expect(system.content).toBe("FORCED");
    expect(result.fidelity).toBe("exact");
  });

  it("blocks reconstruction when a forced prompt was not saved", () => {
    const file = writeSessionChain(dir, "sess-blocked");
    const result = reconstructSavedPrefix(
      { cwd: "/test/project" },
      file,
      { ...bounds, sessionId: "sess-blocked" },
      {
        model: "faux-model",
        provider: "faux",
        projection: { known: true, hiddenDeclarations: [] },
        system: { forced: true },
      }
    );
    expect(result.fidelity).toBe("blocked");
    expect(result.warnings.join(" ")).toContain("blocked");
  });

  it("warns when the saved source identity differs from the frozen bounds", () => {
    const file = writeSessionChain(dir, "sess-identity");
    const result = reconstructSavedPrefix(
      { cwd: "/test/project" },
      file,
      { ...bounds, sessionId: "different-session" },
      { model: "faux-model", provider: "faux" }
    );
    expect(result.fidelity).toBe("degraded");
    expect(result.warnings.join(" ")).toContain("does not match frozen session");
  });
});

/* ------------------------------------------------------------------ */
/* native offline proof                                                */
/* ------------------------------------------------------------------ */

const nativeAgentDir = setupTempAgentDir("live-extraction-prefix-native");

describe("native offline prefix proof", () => {
  it("captures the exact provider-bound prefix and appends the final assistant", async () => {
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

    const providerRequests: TranscriptContext[] = [];
    faux.setResponses([
      (context) => {
        providerRequests.push(structuredClone(context));
        return fauxAssistantMessage("NATIVE-REPLY");
      },
    ]);

    let frozen: LiveFrozenCapture | undefined;
    const factory: ExtensionFactory = (pi) => {
      const capture = createLiveCapture(pi);
      pi.on("agent_settled", (_event, ctx) => {
        frozen = capture.freezeAtSettlement(ctx);
      });
    };

    const settings = SettingsManager.inMemory({ retry: { enabled: false }, cacheWarming: "off" });
    const resourceLoader = new DefaultResourceLoader({
      cwd: "/test/project",
      agentDir: nativeAgentDir,
      settingsManager: settings,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionFactories: [factory],
    });
    await resourceLoader.reload();
    const { session } = await createAgentSession({
      cwd: "/test/project",
      agentDir: nativeAgentDir,
      modelRuntime: runtime,
      model,
      thinkingLevel: "off",
      resourceLoader,
      settingsManager: settings,
      sessionManager: SessionManager.inMemory("/test/project"),
      noTools: "all",
    });
    try {
      await session.bindExtensions({ mode: "print" });
      await session.prompt("NATIVE-PROMPT");
      await session.waitForIdle();

      expect(frozen).toBeDefined();
      const providerMessages = providerRequests[0]?.messages ?? [];
      expect(providerMessages.length).toBeGreaterThan(0);
      const captured = frozen?.context.messages ?? [];
      // The frozen prefix matches the actual normalized provider request exactly,
      // then adds only the final main assistant.
      expect(captured.slice(0, providerMessages.length)).toEqual(providerMessages);
      expect(captured).toHaveLength(providerMessages.length + 1);
      expect(captured.at(-1)?.role).toBe("assistant");
      expect(frozen?.metadata.model).toBe("faux-model");
      expect(findUnsafeMetadataKeys(frozen?.metadata ?? {})).toEqual([]);
    } finally {
      session.dispose();
    }
  });
});

/* ------------------------------------------------------------------ */
/* shortened prefix                                                    */
/* ------------------------------------------------------------------ */

describe("reconstructSavedPrefix with shortened context", () => {
  const dir = mkdtempSync(join(tmpdir(), "live-prefix-shortened-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  function writeChain(sessionId: string): string {
    const file = join(dir, `${sessionId}.jsonl`);
    const lines = [
      JSON.stringify({
        type: "session",
        version: 3,
        id: sessionId,
        timestamp: "2026-01-01T00:00:00Z",
        cwd: "/test/project",
      }),
      JSON.stringify({
        type: "message",
        id: "sys",
        parentId: null,
        timestamp: "2026-01-01T00:00:00Z",
        message: { role: "system", content: "SYS", timestamp: 0 },
      }),
    ];
    // Run 1 is deliberately long so a small budget holds run 2 but not run 1.
    const texts: [string, string][] = [
      ["x".repeat(2000), "y".repeat(2000)],
      ["user 2", "reply 2"],
      ["user 3", "reply 3"],
    ];
    let parent = "sys";
    texts.forEach(([userText, replyText], index) => {
      const n = index + 1;
      lines.push(
        JSON.stringify({
          type: "message",
          id: `u${n}`,
          parentId: parent,
          timestamp: `2026-01-01T00:00:0${n}Z`,
          message: { role: "user", content: [{ type: "text", text: userText }], timestamp: n },
        }),
        JSON.stringify({
          type: "message",
          id: `a${n}`,
          parentId: `u${n}`,
          timestamp: `2026-01-01T00:00:0${n}Z`,
          message: {
            role: "assistant",
            content: [{ type: "text", text: replyText }],
            timestamp: n,
          },
        })
      );
      parent = `a${n}`;
    });
    writeFileSync(file, `${lines.join("\n")}\n`);
    return file;
  }

  const boundsFor = (sessionId: string): LiveFrozenBounds => ({
    sessionId,
    startEntryId: "u3",
    endEntryId: "a3",
    nativeEntryIds: ["u3", "a3"],
  });
  const metadata = {
    model: "faux-model",
    provider: "faux",
    projection: { known: true, hiddenDeclarations: [] },
  };
  const priorRanges = [
    { blockId: "r1", entryIds: ["u1", "a1"] },
    { blockId: "r2", entryIds: ["u2", "a2"] },
  ];

  it("keeps everything when the budget covers every prior run", () => {
    const file = writeChain("sess-s-all");
    const result = reconstructSavedPrefix(
      { cwd: "/test/project" },
      file,
      boundsFor("sess-s-all"),
      metadata,
      { shortened: { budgetChars: 100_000, priorRanges } }
    );
    expect(result.context.messages.map(messageText)).toEqual([
      "SYS",
      "x".repeat(2000),
      "y".repeat(2000),
      "user 2",
      "reply 2",
      "user 3",
      "reply 3",
    ]);
    expect(result.warnings).toEqual([]);
    expect(result.fidelity).toBe("exact");
  });

  it("keeps whole prior runs newest-first and drops older ones within the budget", () => {
    const file = writeChain("sess-s-one");
    const result = reconstructSavedPrefix(
      { cwd: "/test/project" },
      file,
      boundsFor("sess-s-one"),
      metadata,
      {
        // Fits run 2 but not the long run 1.
        shortened: { budgetChars: 1_000, priorRanges },
      }
    );
    expect(result.context.messages.map(messageText)).toEqual([
      "SYS",
      "user 2",
      "reply 2",
      "user 3",
      "reply 3",
    ]);
    expect(
      result.warnings.some((warning) => warning.includes("2 older prefix messages dropped"))
    ).toBe(true);
    expect(result.fidelity).toBe("degraded");
  });

  it("keeps only the current range when no prior run fits", () => {
    const file = writeChain("sess-s-none");
    const result = reconstructSavedPrefix(
      { cwd: "/test/project" },
      file,
      boundsFor("sess-s-none"),
      metadata,
      { shortened: { budgetChars: 1, priorRanges } }
    );
    expect(result.context.messages.map(messageText)).toEqual(["SYS", "user 3", "reply 3"]);
    expect(
      result.warnings.some((warning) => warning.includes("4 older prefix messages dropped"))
    ).toBe(true);
  });

  it("never mutates the source: the full reconstruction of the same file is complete", () => {
    const file = writeChain("sess-s-full");
    const full = reconstructSavedPrefix(
      { cwd: "/test/project" },
      file,
      boundsFor("sess-s-full"),
      metadata
    );
    expect(full.context.messages.map(messageText).length).toBe(7);
  });

  it("an abandoned-branch prior run never keeps the full context silently", () => {
    // Fork at a1: the abandoned branch owns the only prior run, so the budget
    // it "fits" must not keep the active chain's large ancestor around.
    const sessionId = "sess-s-fork";
    const file = join(dir, `${sessionId}.jsonl`);
    const lines = [
      JSON.stringify({
        type: "session",
        version: 3,
        id: sessionId,
        timestamp: "2026-01-01T00:00:00Z",
        cwd: "/test/project",
      }),
      JSON.stringify({
        type: "message",
        id: "sys",
        parentId: null,
        timestamp: "2026-01-01T00:00:00Z",
        message: { role: "system", content: "SYS", timestamp: 0 },
      }),
      JSON.stringify({
        type: "message",
        id: "u1",
        parentId: "sys",
        timestamp: "2026-01-01T00:00:01Z",
        message: {
          role: "user",
          content: [{ type: "text", text: "x".repeat(2000) }],
          timestamp: 1,
        },
      }),
      JSON.stringify({
        type: "message",
        id: "a1",
        parentId: "u1",
        timestamp: "2026-01-01T00:00:01Z",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "y".repeat(2000) }],
          timestamp: 1,
        },
      }),
      JSON.stringify({
        type: "message",
        id: "ua",
        parentId: "a1",
        timestamp: "2026-01-01T00:00:02Z",
        message: { role: "user", content: [{ type: "text", text: "abandoned" }], timestamp: 2 },
      }),
      JSON.stringify({
        type: "message",
        id: "aa",
        parentId: "ua",
        timestamp: "2026-01-01T00:00:02Z",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "abandoned reply" }],
          timestamp: 2,
        },
      }),
      JSON.stringify({
        type: "message",
        id: "u3",
        parentId: "a1",
        timestamp: "2026-01-01T00:00:03Z",
        message: { role: "user", content: [{ type: "text", text: "user 3" }], timestamp: 3 },
      }),
      JSON.stringify({
        type: "message",
        id: "a3",
        parentId: "u3",
        timestamp: "2026-01-01T00:00:03Z",
        message: { role: "assistant", content: [{ type: "text", text: "reply 3" }], timestamp: 3 },
      }),
    ];
    writeFileSync(file, `${lines.join("\n")}\n`);
    const result = reconstructSavedPrefix(
      { cwd: "/test/project" },
      file,
      boundsFor(sessionId),
      metadata,
      {
        shortened: {
          budgetChars: 100_000,
          priorRanges: [{ blockId: "off-branch", entryIds: ["ua", "aa"] }],
        },
      }
    );
    // The abandoned run cannot be kept (it is not on the projection), so the
    // large ancestor is dropped and the outcome is reported, never silent.
    expect(result.context.messages.map(messageText)).toEqual(["SYS", "user 3", "reply 3"]);
    expect(
      result.warnings.some((warning) => warning.includes("2 older prefix messages dropped"))
    ).toBe(true);
    expect(result.fidelity).toBe("degraded");
  });
});
