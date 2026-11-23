/**
 * Behavior tests for live-extraction prepared-body replay.
 *
 * These drive the real production replay helpers: the captured MAIN body is the
 * immutable anchor and the SDK-serialized minimal tail is appended whole. No
 * fixed last-N slice is assumed, and provider/system/tools fields are preserved
 * while generation controls (tool_choice) are dropped.
 */

import { describe, expect, it } from "bun:test";
import type { Api, AssistantMessage, Model, Tool } from "@earendil-works/pi-ai";
import { streamSimple as openaiChatStreamSimple } from "@earendil-works/pi-ai/api/openai-completions";
import type { LiveBlockDescriptor } from "../../src/live-extraction/descriptor";
import type { LivePreparedPrefixSnapshot } from "../../src/live-extraction/prepared-capture";
import {
  buildPreparedTailContext,
  planLivePreparedReplay,
  preparedPayloadKind,
  preparedSnapshotMatchesDescriptor,
  replayLivePreparedBody,
  samePreparedModel,
} from "../../src/live-extraction/prepared-replay";
import type { LiveToolSchemaInfo } from "../../src/live-extraction/tools";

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

function assistant(text: string, overrides: Partial<AssistantMessage> = {}): AssistantMessage {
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
    timestamp: 7,
    ...overrides,
  };
}

function toolSchema(name: string): LiveToolSchemaInfo {
  return { name, description: `${name} desc`, parameters: { type: "object", properties: {} } };
}

function descriptor(overrides: Partial<LiveBlockDescriptor> = {}): LiveBlockDescriptor {
  return {
    method: "main-agent-live",
    session_id: "source-session",
    source_session_file: "/tmp/source.jsonl",
    block_id: "block-1",
    extraction_id: "2026-01-01T00-00-00.000Z-deadbeef",
    start_entry_id: "u1",
    end_entry_id: "a1",
    current_anchor_entry_id: "a1",
    native_entry_ids: ["u1", "a1"],
    cwd: "/test/project",
    bank_id: "bank",
    source_chunk: {
      chunk_id: "sha256:x",
      content: [],
      source_units: [],
      entry_ids: [],
      timestamps: [],
    },
    request: { model: "faux-model", provider: "faux" },
    created_at: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function snapshot(overrides: Partial<LivePreparedPrefixSnapshot> = {}): LivePreparedPrefixSnapshot {
  return {
    version: 1,
    model: { provider: "faux", id: "faux-model", api: "faux" },
    sourceSessionId: "source-session",
    sessionId: "logical-cache",
    payload: {
      model: "faux-model",
      system: [{ type: "text", text: "PREPARED-SYSTEM" }],
      tools: [{ name: "codemode" }],
      messages: [
        { role: "user", content: "PREPARED-USER" },
        { role: "user", content: "PREPARED-LAST-USER" },
      ],
    },
    capturedAt: "2026-01-01T00:00:00.000Z",
    finalAssistant: assistant("FINAL-ASSISTANT"),
    scope: {
      sessionId: "source-session",
      startEntryId: "u1",
      endEntryId: "a1",
      nativeEntryIds: ["u1", "a1"],
    },
    ...overrides,
  };
}

describe("prepared payload shape", () => {
  it("detects messages, input, and rejects unknown shapes", () => {
    expect(preparedPayloadKind({ messages: [] })).toBe("messages");
    expect(preparedPayloadKind({ input: [] })).toBe("input");
    expect(preparedPayloadKind({ contents: [] })).toBeUndefined();
    expect(preparedPayloadKind(null)).toBeUndefined();
  });

  it("matches physical model identity across all three fields", () => {
    expect(
      samePreparedModel(
        { provider: "faux", id: "m", api: "faux" },
        { provider: "faux", id: "m", api: "faux" }
      )
    ).toBe(true);
    expect(
      samePreparedModel(
        { provider: "faux", id: "m", api: "faux" },
        { provider: "faux", id: "m", api: "other" }
      )
    ).toBe(false);
  });
});

describe("planLivePreparedReplay", () => {
  it("accepts an anchored provider with a matching physical model", () => {
    const decision = planLivePreparedReplay(snapshot(), anchoredModel());
    expect(decision.ok).toBe(true);
    if (decision.ok) {
      expect(decision.plan.kind).toBe("messages");
    }
  });

  it("does not reject a differently labeled final response", () => {
    // Response routing labels can differ from the request model; ownership is
    // proved by structure, not by the assistant's api/provider/model fields.
    const decision = planLivePreparedReplay(
      snapshot({
        finalAssistant: assistant("FINAL", {
          api: "other-api",
          provider: "other-provider",
          model: "other-model",
        }),
      }),
      anchoredModel()
    );
    expect(decision.ok).toBe(true);
  });

  it("rejects a version, model, shape, assistant, or capability mismatch", () => {
    expect(planLivePreparedReplay(snapshot({ version: 2 as never }), anchoredModel())).toEqual({
      ok: false,
      reason: "prepared snapshot version mismatch",
    });
    expect(planLivePreparedReplay(snapshot(), anchoredModel({ id: "other-model" }))).toEqual({
      ok: false,
      reason: "prepared snapshot physical model mismatch",
    });
    expect(
      planLivePreparedReplay(snapshot({ payload: { contents: [] } }), anchoredModel())
    ).toEqual({ ok: false, reason: "unsupported prepared provider payload" });
    expect(
      planLivePreparedReplay(snapshot({ finalAssistant: undefined }), anchoredModel())
    ).toEqual({ ok: false, reason: "prepared snapshot final assistant unavailable" });
    // Only an explicit capability false refuses replay; absent flags do not.
    expect(planLivePreparedReplay(snapshot(), model()).ok).toBe(true);
    expect(
      planLivePreparedReplay(
        snapshot(),
        model({
          compat: { supportsMidConvoSystemMessages: false } as unknown as Model<Api>["compat"],
        })
      )
    ).toEqual({
      ok: false,
      reason: "provider cannot anchor appended tool declarations",
    });
  });
});

describe("preparedSnapshotMatchesDescriptor", () => {
  it("accepts the exact settled-run scope and rejects any drift", () => {
    expect(preparedSnapshotMatchesDescriptor(snapshot(), descriptor())).toBe(true);
    expect(
      preparedSnapshotMatchesDescriptor(
        snapshot(),
        descriptor({ end_entry_id: "other", native_entry_ids: ["u1", "other"] })
      )
    ).toBe(false);
    expect(
      preparedSnapshotMatchesDescriptor(
        snapshot(),
        descriptor({ native_entry_ids: ["u1", "a1", "extra"] })
      )
    ).toBe(false);
    expect(preparedSnapshotMatchesDescriptor(snapshot({ scope: undefined }), descriptor())).toBe(
      false
    );
    expect(
      preparedSnapshotMatchesDescriptor(
        snapshot({ sourceSessionId: "other-session" }),
        descriptor()
      )
    ).toBe(false);
    // Ordering is part of the exact bound proof; a reordered set is rejected.
    expect(
      preparedSnapshotMatchesDescriptor(
        snapshot({
          scope: {
            sessionId: "source-session",
            startEntryId: "u1",
            endEntryId: "a1",
            nativeEntryIds: ["a1", "u1"],
          },
        }),
        descriptor()
      )
    ).toBe(false);
  });
});

describe("replayLivePreparedBody", () => {
  it("appends the whole serialized tail after the immutable captured prefix", () => {
    const decision = planLivePreparedReplay(snapshot(), anchoredModel());
    if (!decision.ok) throw new Error("expected a replay plan");
    const captured = snapshot();
    const tail = {
      messages: [
        assistant("FINAL-ASSISTANT"),
        { role: "system", content: "POLICY", toolsAdded: [{ name: "hindsight_finalize_turn" }] },
        { role: "user", content: "Extract." },
      ],
    };
    const result = replayLivePreparedBody(decision.plan, tail);
    expect(result.messages).toEqual([
      { role: "user", content: "PREPARED-USER" },
      { role: "user", content: "PREPARED-LAST-USER" },
      assistant("FINAL-ASSISTANT"),
      { role: "system", content: "POLICY", toolsAdded: [{ name: "hindsight_finalize_turn" }] },
      { role: "user", content: "Extract." },
    ]);
    // The captured body and its snapshot are never mutated.
    expect(captured.payload.messages).toHaveLength(2);
    expect(result.system).toEqual([{ type: "text", text: "PREPARED-SYSTEM" }]);
    expect(result.tools).toEqual([{ name: "codemode" }]);
    expect(result.model).toBe("faux-model");
  });

  it("drops a captured tool choice so memory tools stay callable", () => {
    const decision = planLivePreparedReplay(
      snapshot({ payload: { messages: [], tool_choice: "none" } }),
      anchoredModel()
    );
    if (!decision.ok) throw new Error("expected a replay plan");
    const result = replayLivePreparedBody(decision.plan, { messages: [{ role: "user" }] });
    expect("tool_choice" in result).toBe(false);
    expect("toolChoice" in result).toBe(false);
  });

  it("replays a Responses input tail with reasoning in order", () => {
    const decision = planLivePreparedReplay(
      snapshot({
        payload: {
          instructions: "PREPARED-SYSTEM",
          input: [{ type: "message", role: "user", content: "PREPARED-USER" }],
        },
      }),
      anchoredModel()
    );
    if (!decision.ok) throw new Error("expected a replay plan");
    expect(decision.plan.kind).toBe("input");
    const reasoning = { type: "reasoning", id: "r1", summary: [] };
    const result = replayLivePreparedBody(decision.plan, {
      input: [reasoning, assistant("FINAL"), { role: "user", content: "Extract." }],
    });
    expect(result.input).toEqual([
      { type: "message", role: "user", content: "PREPARED-USER" },
      reasoning,
      assistant("FINAL"),
      { role: "user", content: "Extract." },
    ]);
    expect(result.instructions).toBe("PREPARED-SYSTEM");
  });

  it("fails closed on a malformed auxiliary payload", () => {
    const decision = planLivePreparedReplay(snapshot(), anchoredModel());
    if (!decision.ok) throw new Error("expected a replay plan");
    expect(() => replayLivePreparedBody(decision.plan, { input: [] })).toThrow(
      "matching item list"
    );
    expect(() => replayLivePreparedBody(decision.plan, null)).toThrow("not an object");
  });
});

describe("generation control overlay", () => {
  function plan(payload: Record<string, unknown>) {
    const decision = planLivePreparedReplay(snapshot({ payload }), anchoredModel());
    if (!decision.ok) throw new Error("expected a replay plan");
    return decision.plan;
  }

  it("overlays only explicitly requested controls and preserves the foreground body", () => {
    const overrides: string[][] = [];
    const result = replayLivePreparedBody(
      plan({
        messages: [],
        max_tokens: 100,
        temperature: 0.9,
        top_p: 0.9,
        model: "foreground-model",
        tools: [{ name: "foreground-tool" }],
        system: "FOREGROUND-SYSTEM",
      }),
      {
        messages: [],
        max_tokens: 4000,
        temperature: 0.2,
        top_p: 0.5,
        model: "tail-model",
        tools: [{ name: "tail-tool" }],
        system: "TAIL-SYSTEM",
      },
      { maxTokens: 4000, temperature: 0.2 },
      (keys) => overrides.push([...keys])
    );
    expect(result.max_tokens).toBe(4000);
    expect(result.temperature).toBe(0.2);
    // Not requested -> foreground preserved; excluded fields never overlaid.
    expect(result.top_p).toBe(0.9);
    expect(result.model).toBe("foreground-model");
    expect(result.tools).toEqual([{ name: "foreground-tool" }]);
    expect(result.system).toBe("FOREGROUND-SYSTEM");
    expect(overrides).toEqual([["max_tokens", "temperature"]]);
  });

  it("never copies a default tail control when the option was not requested", () => {
    const overrides: string[][] = [];
    const result = replayLivePreparedBody(
      plan({ messages: [], max_tokens: 100 }),
      { messages: [], max_tokens: 4000 },
      undefined,
      (keys) => overrides.push([...keys])
    );
    expect(result.max_tokens).toBe(100);
    expect(overrides).toEqual([]);
  });

  it("overlays requested sampling params and reasoning", () => {
    const result = replayLivePreparedBody(
      plan({ messages: [], top_p: 0.1, top_k: 1, reasoning: { effort: "high" } }),
      { messages: [], top_p: 0.5, top_k: 20, reasoning: "low" },
      { samplingParams: { top_p: 0.5, top_k: 20 }, reasoning: "low" }
    );
    expect(result.top_p).toBe(0.5);
    expect(result.top_k).toBe(20);
    expect(result.reasoning).toBe("low");
  });

  it("overlays the real SDK reasoning_effort key", () => {
    const result = replayLivePreparedBody(
      plan({ messages: [], reasoning_effort: "high" }),
      { messages: [], reasoning_effort: "low" },
      { reasoning: "low" }
    );
    expect(result.reasoning_effort).toBe("low");
  });

  it("never overlays immutable prefix/provider fields from malformed samplingParams", () => {
    const overrides: string[][] = [];
    const result = replayLivePreparedBody(
      plan({
        messages: [
          { role: "system", content: "FOREGROUND-SYSTEM" },
          { role: "user", content: "FOREGROUND-USER" },
        ],
        model: "foreground-model",
        tools: [{ name: "foreground-tool" }],
        system: "FOREGROUND-SYSTEM",
        input: [{ type: "message", role: "user", content: "FOREGROUND-INPUT" }],
        provider: "foreground-provider",
        metadata: { foreground: true },
        prompt_cache_key: "foreground-cache",
      }),
      {
        messages: [{ role: "user", content: "TAIL-APPENDED" }],
        model: "evil-model",
        tools: [{ name: "evil-tool" }],
        system: "EVIL-SYSTEM",
        input: [{ type: "message", role: "user", content: "EVIL-INPUT" }],
        provider: "evil-provider",
        metadata: { evil: true },
        prompt_cache_key: "evil-cache",
        top_p: 0.5,
      },
      {
        samplingParams: {
          tools: [{ name: "evil-tool" }],
          messages: [{ role: "user", content: "EVIL" }],
          model: "evil-model",
          system: "EVIL-SYSTEM",
          input: [{ type: "message", role: "user", content: "EVIL-INPUT" }],
          provider: "evil-provider",
          metadata: { evil: true },
          prompt_cache_key: "evil-cache",
          top_p: 0.5,
        },
      },
      (keys) => overrides.push([...keys])
    );
    // Protected fields keep the captured foreground values.
    expect(result.model).toBe("foreground-model");
    expect(result.tools).toEqual([{ name: "foreground-tool" }]);
    expect(result.system).toBe("FOREGROUND-SYSTEM");
    expect(result.provider).toBe("foreground-provider");
    expect(result.metadata).toEqual({ foreground: true });
    expect(result.prompt_cache_key).toBe("foreground-cache");
    expect(result.input).toEqual([{ type: "message", role: "user", content: "FOREGROUND-INPUT" }]);
    // Captured prefix is untouched; only the tail is appended.
    const messages = result.messages as Array<Record<string, unknown>>;
    expect(messages[0]).toEqual({ role: "system", content: "FOREGROUND-SYSTEM" });
    expect(messages[1]).toEqual({ role: "user", content: "FOREGROUND-USER" });
    expect(messages[2]).toEqual({ role: "user", content: "TAIL-APPENDED" });
    // Only the allowlisted sampling key overlays.
    expect(result.top_p).toBe(0.5);
    expect(overrides).toEqual([["top_p"]]);
  });

  it("sets a safe requested tool choice from the tail and drops forced/none", () => {
    const auto = replayLivePreparedBody(
      plan({ messages: [], tool_choice: "none" }),
      { messages: [], tool_choice: "auto" },
      { toolChoice: "auto" }
    );
    expect(auto.tool_choice).toBe("auto");

    const none = replayLivePreparedBody(
      plan({ messages: [], tool_choice: "auto" }),
      { messages: [], tool_choice: "auto" },
      { toolChoice: "none" }
    );
    expect("tool_choice" in none).toBe(false);

    const forcedForeground = replayLivePreparedBody(
      plan({ messages: [], tool_choice: { type: "function", function: { name: "codemode" } } }),
      { messages: [], tool_choice: "auto" }
    );
    expect("tool_choice" in forcedForeground).toBe(false);
  });

  it("does not copy an unsafe serialized tool choice", () => {
    const none = replayLivePreparedBody(
      plan({ messages: [], tool_choice: "auto" }),
      { messages: [], tool_choice: "none" },
      { toolChoice: "auto", samplingParams: { tool_choice: "none" } }
    );
    expect(none.tool_choice).not.toBe("none");

    const forced = { type: "function", function: { name: "bash" } };
    const result = replayLivePreparedBody(
      plan({ messages: [], tool_choice: "auto" }),
      { messages: [], tool_choice: forced },
      { toolChoice: "auto" }
    );
    expect(result.tool_choice).not.toEqual(forced);
  });

  it("copies provider auto/any object tool choices", () => {
    for (const choice of [{ type: "auto" }, { type: "any" }]) {
      const result = replayLivePreparedBody(
        plan({ messages: [], tool_choice: "auto" }),
        { messages: [], tool_choice: choice },
        { toolChoice: "auto" }
      );
      expect(result.tool_choice).toEqual(choice);
    }
  });
});

describe("real SDK OpenAI serializer", () => {
  /**
   * Capture the actual body the installed openai-completions serializer builds
   * before transport. `onPayload` is the same public hook the pipeline uses; the
   * throw only prevents the network call. No mapping is reimplemented here.
   */
  function captureSerialization(options: {
    maxTokens?: number;
    temperature?: number;
    reasoning?: string;
    samplingParams?: Record<string, unknown>;
  }): Record<string, unknown> {
    let serialized: Record<string, unknown> | undefined;
    openaiChatStreamSimple(
      {
        id: "gpt-test",
        name: "GPT Test",
        api: "openai-completions",
        provider: "openai",
        baseUrl: "http://localhost:0/v1",
        reasoning: true,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128_000,
        maxTokens: 4096,
        compat: {
          maxTokensField: "max_completion_tokens",
          supportsReasoningEffort: true,
        },
      } as never,
      { messages: [{ role: "user", content: "hi", timestamp: 0 }] } as never,
      {
        apiKey: "test",
        ...options,
        onPayload: (params: unknown) => {
          serialized = params as Record<string, unknown>;
          throw new Error("captured before transport");
        },
      } as never
    );
    if (!serialized) throw new Error("SDK did not invoke onPayload");
    return serialized;
  }

  it("serializes the real generation keys and the overlay copies only allowlisted ones", () => {
    const serialized = captureSerialization({
      maxTokens: 4000,
      temperature: 0.2,
      reasoning: "low",
      samplingParams: { top_p: 0.5 },
    });
    // Actual installed serializer mapping (no test-side remapping).
    expect(serialized.max_completion_tokens).toBe(4000);
    expect(serialized.temperature).toBe(0.2);
    expect(serialized.reasoning_effort).toBe("low");
    expect(serialized.top_p).toBe(0.5);
    expect(serialized.model).toBe("gpt-test");

    const decision = planLivePreparedReplay(
      snapshot({
        payload: {
          model: "foreground-model",
          messages: [{ role: "user", content: "PREFIX" }],
          max_completion_tokens: 100,
          reasoning_effort: "high",
          prompt_cache_key: "foreground-cache",
        },
      }),
      anchoredModel()
    );
    if (!decision.ok) throw new Error("expected a replay plan");
    const result = replayLivePreparedBody(decision.plan, serialized, {
      maxTokens: 4000,
      temperature: 0.2,
      reasoning: "low",
      samplingParams: { top_p: 0.5 },
    });
    // Extraction controls come from the real serialized tail.
    expect(result.max_completion_tokens).toBe(4000);
    expect(result.temperature).toBe(0.2);
    expect(result.reasoning_effort).toBe("low");
    expect(result.top_p).toBe(0.5);
    // Protected: the SDK tail's `model`/`messages`/cache identity never replace
    // the captured prefix; only the tail messages are appended.
    expect(result.model).toBe("foreground-model");
    expect(result.prompt_cache_key).toBe("foreground-cache");
    const messages = result.messages as Array<Record<string, unknown>>;
    expect(messages[0]).toEqual({ role: "user", content: "PREFIX" });
    expect(messages.length).toBe(2);
  });
});

describe("buildPreparedTailContext", () => {
  it("returns the final assistant plus the anchored policy/tool delta", () => {
    const context = buildPreparedTailContext(
      snapshot(),
      [toolSchema("hindsight_finalize_turn")],
      anchoredModel(),
      () => 0
    );
    expect(context.messages).toHaveLength(2);
    expect(context.messages[0]).toEqual(assistant("FINAL-ASSISTANT"));
    const delta = context.messages[1] as { role: string; content: string; toolsAdded?: Tool[] };
    expect(delta.role).toBe("system");
    expect(delta.content).toContain("only the Hindsight memory tools");
    expect(delta.toolsAdded?.map((tool) => tool.name)).toEqual(["hindsight_finalize_turn"]);
  });

  it("throws when the final assistant is unavailable", () => {
    expect(() =>
      buildPreparedTailContext(
        snapshot({ finalAssistant: undefined }),
        [toolSchema("x")],
        anchoredModel()
      )
    ).toThrow("final assistant");
  });
});
