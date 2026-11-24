/**
 * Behavior tests for live-extraction prepared-body replay.
 *
 * These drive the real production replay helpers: the captured MAIN body is the
 * immutable anchor and the SDK-serialized minimal tail is appended whole. No
 * fixed last-N slice is assumed, and provider/system/tools fields are preserved
 * while generation controls (tool_choice) are dropped.
 */

import { describe, expect, it } from "bun:test";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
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
  it("accepts a matching physical model", () => {
    const decision = planLivePreparedReplay(snapshot(), model());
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
      model()
    );
    expect(decision.ok).toBe(true);
  });

  it("replays regardless of whether the provider can anchor tool declarations", () => {
    // The text tail carries no declarations, so there is nothing to anchor.
    const unsupported = model({
      compat: { supportsMidConvoSystemMessages: false } as unknown as Model<Api>["compat"],
    });
    expect(planLivePreparedReplay(snapshot(), unsupported).ok).toBe(true);
  });

  it("rejects a version, model, shape, or assistant mismatch", () => {
    expect(planLivePreparedReplay(snapshot({ version: 2 as never }), model())).toEqual({
      ok: false,
      reason: "prepared snapshot version mismatch",
    });
    expect(planLivePreparedReplay(snapshot(), model({ id: "other-model" }))).toEqual({
      ok: false,
      reason: "prepared snapshot physical model mismatch",
    });
    expect(planLivePreparedReplay(snapshot({ payload: { contents: [] } }), model())).toEqual({
      ok: false,
      reason: "unsupported prepared provider payload",
    });
    expect(planLivePreparedReplay(snapshot({ finalAssistant: undefined }), model())).toEqual({
      ok: false,
      reason: "prepared snapshot final assistant unavailable",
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
    const decision = planLivePreparedReplay(snapshot(), model());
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

  it("drops a captured tool choice so no forced call derails the text batch", () => {
    const decision = planLivePreparedReplay(
      snapshot({ payload: { messages: [], tool_choice: "none" } }),
      model()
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
      model()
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
    const decision = planLivePreparedReplay(snapshot(), model());
    if (!decision.ok) throw new Error("expected a replay plan");
    expect(() => replayLivePreparedBody(decision.plan, { input: [] })).toThrow(
      "matching item list"
    );
    expect(() => replayLivePreparedBody(decision.plan, null)).toThrow("not an object");
  });
});

describe("generation control overlay", () => {
  function plan(payload: Record<string, unknown>) {
    const decision = planLivePreparedReplay(snapshot({ payload }), model());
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
      model()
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
  it("returns only the settled run's final assistant", () => {
    // The caller appends the extraction instruction (policy, schemas, and batch
    // protocol); the tail itself starts from the final assistant alone.
    const context = buildPreparedTailContext(snapshot());
    expect(context.messages).toEqual([assistant("FINAL-ASSISTANT")]);
  });

  it("throws when the final assistant is unavailable", () => {
    expect(() => buildPreparedTailContext(snapshot({ finalAssistant: undefined }))).toThrow(
      "final assistant"
    );
  });
});
