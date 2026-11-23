/**
 * Live-extraction routing-header capture/replay behavior.
 *
 * Pure helper tests prove exact/case-insensitive allowlisting, credential
 * non-observation, and scoped replay. Capture tests drive the real
 * `createLiveCapture` handlers to prove header/payload pairing, that a turn
 * keeps its last headered observation across headerless auxiliary requests,
 * that the per-turn reset and settlement freeze clear it, and that the
 * capture-time probes distinguish our hook from the final-assembly payload read.
 * The native SDK test drives the production
 * extension through a real `AgentSessionRuntime` with an offline synthetic
 * provider and proves the frozen foreground routing value (never the session id)
 * reaches every auxiliary request even after a newer foreground selection
 * changes.
 *
 * Only the provider/network and bank-config boundaries are faked.
 */

import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import {
  fauxAssistantMessage,
  fauxToolCall,
  type JsonObject,
  type ProviderHeaders,
} from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import * as realConfig from "../../src/config";
import { createLiveCapture, type LiveCapture } from "../../src/live-extraction/capture";
import {
  type CapturedRoutingHeader,
  captureRoutingHeader,
  getReplayRoutingHeaders,
  ROUTING_HEADER,
  readRoutingConversationId,
  routingHeaderFromSnapshot,
  routingReplayScope,
} from "../../src/live-extraction/routing";
import { readLiveRoutingRecord } from "../../src/live-extraction/routing-store";
import {
  loadLiveQueue,
  readLiveDescriptor,
  readLiveSourceChunk,
} from "../../src/live-extraction/store";
import { setupTempAgentDir, testConfig } from "../fixtures";

/* ------------------------------------------------------------------ */
/* pure helpers                                                        */
/* ------------------------------------------------------------------ */

const MODEL = { provider: "neuralwatt", id: "model-1", api: "openai-completions" } as const;
const ROUTE = "route-value-not-a-session-id";

describe("routingHeaderFromSnapshot", () => {
  test("rebuilds the capture so the scoped replay checks pass", () => {
    const capture = routingHeaderFromSnapshot({
      conversationId: ROUTE,
      sourceSessionId: "s1",
      model: { ...MODEL },
    });
    expect(capture?.value).toBe(ROUTE);
    expect(getReplayRoutingHeaders(capture, MODEL, "s1")?.[ROUTING_HEADER]).toBe(ROUTE);
    expect(getReplayRoutingHeaders(capture, MODEL, "other")).toBeUndefined();
  });

  test("stays undefined without a paired value", () => {
    expect(
      routingHeaderFromSnapshot({ sourceSessionId: "s1", model: { ...MODEL } })
    ).toBeUndefined();
    expect(
      routingHeaderFromSnapshot({ conversationId: "", sourceSessionId: "s1", model: { ...MODEL } })
    ).toBeUndefined();
  });
});

describe("routingReplayScope", () => {
  test("reports each scope gate without touching the value", () => {
    const capture: CapturedRoutingHeader = {
      value: ROUTE,
      sessionId: "session-uuid",
      model: { ...MODEL },
    };
    expect(routingReplayScope(capture, MODEL, "session-uuid")).toEqual({
      sessionMatch: true,
      modelMatch: true,
    });
    expect(routingReplayScope(capture, MODEL, "other-session")).toEqual({
      sessionMatch: false,
      modelMatch: true,
    });
    expect(routingReplayScope(capture, { ...MODEL, id: "other" }, "session-uuid")).toEqual({
      sessionMatch: true,
      modelMatch: false,
    });
    expect(routingReplayScope(undefined, MODEL, "session-uuid")).toBeUndefined();
  });
});

describe("readRoutingConversationId", () => {
  test("returns the exact value of the case-insensitive allowlisted header", () => {
    expect(readRoutingConversationId({ "x-nw-conversation-id": "Exact Value" })).toBe(
      "Exact Value"
    );
    expect(readRoutingConversationId({ [ROUTING_HEADER]: "  spaced  " })).toBe("  spaced  ");
  });

  test("returns undefined for empty, null, or absent allowlisted values", () => {
    expect(readRoutingConversationId({ [ROUTING_HEADER]: "" })).toBeUndefined();
    expect(readRoutingConversationId({ [ROUTING_HEADER]: null })).toBeUndefined();
    expect(readRoutingConversationId({ Authorization: "Bearer secret" })).toBeUndefined();
  });

  test("never reads credential header getters", () => {
    let credentialRead = false;
    const headers = Object.defineProperty({ [ROUTING_HEADER]: "route" }, "Authorization", {
      enumerable: true,
      get() {
        credentialRead = true;
        return "Bearer secret";
      },
    }) as ProviderHeaders;
    expect(readRoutingConversationId(headers)).toBe("route");
    expect(credentialRead).toBe(false);
  });
});

describe("captureRoutingHeader", () => {
  test("scopes the exact value to the physical model and source session", () => {
    const capture = captureRoutingHeader(
      { "X-NW-Conversation-ID": ROUTE, Authorization: "Bearer secret" },
      MODEL,
      "session-uuid"
    );
    expect(capture).toEqual({ value: ROUTE, sessionId: "session-uuid", model: { ...MODEL } });
    expect(JSON.stringify(capture)).not.toContain("Bearer secret");
  });

  test("returns undefined for a missing header, missing model, or missing session", () => {
    expect(captureRoutingHeader({}, MODEL, "session-uuid")).toBeUndefined();
    expect(captureRoutingHeader({ [ROUTING_HEADER]: ROUTE }, undefined, "session-uuid")).toBe(
      undefined
    );
    expect(captureRoutingHeader({ [ROUTING_HEADER]: ROUTE }, MODEL, undefined)).toBeUndefined();
  });

  test("never derives the value from the session id", () => {
    const capture = captureRoutingHeader({ [ROUTING_HEADER]: ROUTE }, MODEL, "session-uuid");
    expect(capture?.value).not.toBe("session-uuid");
  });
});

describe("getReplayRoutingHeaders", () => {
  const capture: CapturedRoutingHeader = {
    value: ROUTE,
    sessionId: "session-uuid",
    model: { ...MODEL },
  };

  test("replays only the exact captured header value", () => {
    expect(getReplayRoutingHeaders(capture, MODEL, "session-uuid")).toEqual({
      [ROUTING_HEADER]: ROUTE,
    });
    expect(getReplayRoutingHeaders(capture, MODEL, "session-uuid")?.[ROUTING_HEADER]).not.toBe(
      "session-uuid"
    );
  });

  test("does not replay for mismatched session, provider, id, api, or absent capture", () => {
    expect(getReplayRoutingHeaders(capture, MODEL, "other-session")).toBeUndefined();
    expect(getReplayRoutingHeaders(capture, MODEL, undefined)).toBeUndefined();
    expect(
      getReplayRoutingHeaders(capture, { ...MODEL, provider: "other" }, "session-uuid")
    ).toBeUndefined();
    expect(
      getReplayRoutingHeaders(capture, { ...MODEL, id: "other" }, "session-uuid")
    ).toBeUndefined();
    expect(
      getReplayRoutingHeaders(capture, { ...MODEL, api: "other" }, "session-uuid")
    ).toBeUndefined();
    expect(
      getReplayRoutingHeaders({ ...capture, value: "" }, MODEL, "session-uuid")
    ).toBeUndefined();
  });

  test("a cold request with no capture never invents a value", () => {
    expect(getReplayRoutingHeaders(undefined, MODEL, "session-uuid")).toBeUndefined();
  });
});

/* ------------------------------------------------------------------ */
/* capture pairing                                                     */
/* ------------------------------------------------------------------ */

interface FakePi {
  pi: ExtensionAPI;
  handlers: Map<string, (...args: unknown[]) => unknown>;
}

function fakePi(): FakePi {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const pi = {
    on: (event: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(event, handler);
    },
    getAllTools: () => [],
    getActiveTools: () => [],
  } as unknown as ExtensionAPI;
  return { pi, handlers };
}

function fakeCtx(): ExtensionContext {
  return {
    cwd: "/test/project",
    model: { ...MODEL },
    thinkingLevel: "low",
    modelRegistry: {},
    sessionManager: {
      getBranch: () => [],
      getSessionId: () => "session-uuid",
      getSessionFile: () => "/tmp/session-uuid.jsonl",
      buildSessionProjection: () => ({ messages: [] }),
    },
  } as unknown as ExtensionContext;
}

async function invoke(
  handlers: Map<string, (...args: unknown[]) => unknown>,
  event: string,
  payload: unknown,
  ctx: ExtensionContext
): Promise<void> {
  const handler = handlers.get(event);
  if (!handler) throw new Error(`no handler for ${event}`);
  await handler(payload, ctx);
}

async function pairRequest(
  handlers: Map<string, (...args: unknown[]) => unknown>,
  ctx: ExtensionContext,
  headers: ProviderHeaders
): Promise<void> {
  await invoke(
    handlers,
    "before_provider_headers",
    { type: "before_provider_headers", headers },
    ctx
  );
  await invoke(handlers, "before_provider_request", { type: "before_provider_request" }, ctx);
}

async function observe(
  capture: LiveCapture,
  handlers: Map<string, (...args: unknown[]) => unknown>,
  ctx: ExtensionContext,
  headers: ProviderHeaders
): Promise<CapturedRoutingHeader | undefined> {
  await invoke(handlers, "before_agent_start", { systemPromptOptions: { hiddenTools: [] } }, ctx);
  await pairRequest(handlers, ctx, headers);
  await invoke(
    handlers,
    "context_with_system",
    { type: "context_with_system", messages: [{ role: "user", content: "hi", timestamp: 1 }] },
    ctx
  );
  return capture.freezeAtSettlement(ctx).routingHeader;
}

describe("createLiveCapture routing capture", () => {
  test("pairs the latest header observation with the payload and freezes it", async () => {
    const { pi, handlers } = fakePi();
    const capture = createLiveCapture(pi);
    const ctx = fakeCtx();
    const frozen = await observe(capture, handlers, ctx, {
      "x-nw-conversation-id": ROUTE,
      Authorization: "Bearer secret",
    });
    expect(frozen).toEqual({ value: ROUTE, sessionId: "session-uuid", model: { ...MODEL } });
    expect(handlers.has("before_provider_headers")).toBe(true);
  });

  test("captures a routing header injected after our headers handler ran", async () => {
    const { pi, handlers } = fakePi();
    const capture = createLiveCapture(pi);
    const ctx = fakeCtx();
    await invoke(handlers, "before_agent_start", { systemPromptOptions: { hiddenTools: [] } }, ctx);
    await invoke(
      handlers,
      "context_with_system",
      { type: "context_with_system", messages: [{ role: "user", content: "hi", timestamp: 1 }] },
      ctx
    );
    // The headers dict is shared in place across handlers: at our turn in the
    // dispatch the allowlisted header is not there yet...
    const headers: ProviderHeaders = { Authorization: "Bearer secret" };
    await invoke(
      handlers,
      "before_provider_headers",
      { type: "before_provider_headers", headers },
      ctx
    );
    // ...and a later handler (the provider's own assembly) injects it before
    // the payload stage. The retained assembly is re-read so the capture wins.
    headers[ROUTING_HEADER] = ROUTE;
    await invoke(handlers, "before_provider_request", { type: "before_provider_request" }, ctx);

    const frozen = capture.freezeAtSettlement(ctx);
    expect(frozen.routingHeader).toEqual({
      value: ROUTE,
      sessionId: "session-uuid",
      model: { ...MODEL },
    });
    expect(getReplayRoutingHeaders(frozen.routingHeader, MODEL, "session-uuid")).toEqual({
      [ROUTING_HEADER]: ROUTE,
    });
    // The two probes stay distinct: our handler never saw the header, but the
    // final assembly did and it paired into a capture.
    expect(frozen.routingProbe).toEqual({
      headersHook: true,
      headerAtHook: false,
      headerAtPairing: true,
      modelAtHook: true,
      sessionAtHook: true,
      paired: true,
    });
  });

  test("uses the final headered value when a later handler changes it", async () => {
    const { pi, handlers } = fakePi();
    const capture = createLiveCapture(pi);
    const ctx = fakeCtx();
    await invoke(handlers, "before_agent_start", { systemPromptOptions: { hiddenTools: [] } }, ctx);
    const headers: ProviderHeaders = { [ROUTING_HEADER]: "early-value-not-final" };
    await invoke(
      handlers,
      "before_provider_headers",
      { type: "before_provider_headers", headers },
      ctx
    );
    // A later handler replaces the value; the final one must win.
    headers[ROUTING_HEADER] = ROUTE;
    await invoke(handlers, "before_provider_request", { type: "before_provider_request" }, ctx);

    expect(capture.freezeAtSettlement(ctx).routingHeader?.value).toBe(ROUTE);
  });

  test("drops the early value when a later handler deletes the header", async () => {
    const { pi, handlers } = fakePi();
    const capture = createLiveCapture(pi);
    const ctx = fakeCtx();
    await invoke(handlers, "before_agent_start", { systemPromptOptions: { hiddenTools: [] } }, ctx);
    const headers: ProviderHeaders = { [ROUTING_HEADER]: "early-value-not-final" };
    await invoke(
      handlers,
      "before_provider_headers",
      { type: "before_provider_headers", headers },
      ctx
    );
    // A later handler removes the header: the superseded early value must not
    // be frozen or replayed.
    delete headers[ROUTING_HEADER];
    await invoke(handlers, "before_provider_request", { type: "before_provider_request" }, ctx);

    const frozen = capture.freezeAtSettlement(ctx);
    expect(frozen.routingHeader).toBeUndefined();
    expect(frozen.routingProbe?.headerAtHook).toBe(true);
    expect(frozen.routingProbe?.headerAtPairing).toBe(false);
    expect(frozen.routingProbe?.paired).toBe(false);
  });

  test("ignores a header nulled or emptied by a later handler", async () => {
    for (const cleared of [null, ""] as const) {
      const { pi, handlers } = fakePi();
      const capture = createLiveCapture(pi);
      const ctx = fakeCtx();
      await invoke(
        handlers,
        "before_agent_start",
        { systemPromptOptions: { hiddenTools: [] } },
        ctx
      );
      const headers: ProviderHeaders = { [ROUTING_HEADER]: ROUTE };
      await invoke(
        handlers,
        "before_provider_headers",
        { type: "before_provider_headers", headers },
        ctx
      );
      // An empty/null value is not a routing value: the final assembly wins and
      // yields no capture, even though our handler saw a non-empty early value.
      (headers as Record<string, string | null>)[ROUTING_HEADER] = cleared;
      await invoke(handlers, "before_provider_request", { type: "before_provider_request" }, ctx);

      const frozen = capture.freezeAtSettlement(ctx);
      expect(frozen.routingHeader).toBeUndefined();
      expect(frozen.routingProbe?.headerAtHook).toBe(true);
      expect(frozen.routingProbe?.headerAtPairing).toBe(false);
      expect(frozen.routingProbe?.paired).toBe(false);
    }
  });

  test("keeps the turn's capture when an auxiliary request has no header", async () => {
    const { pi, handlers } = fakePi();
    const capture = createLiveCapture(pi);
    const ctx = fakeCtx();
    await invoke(handlers, "before_agent_start", { systemPromptOptions: { hiddenTools: [] } }, ctx);
    await invoke(
      handlers,
      "context_with_system",
      { type: "context_with_system", messages: [{ role: "user", content: "hi", timestamp: 1 }] },
      ctx
    );
    // The foreground request carries the provider's affinity header...
    await pairRequest(handlers, ctx, { [ROUTING_HEADER]: ROUTE });
    // ...then an auxiliary request in the same turn (the questions worker, a
    // subagent) fires without one and must not erase the foreground capture.
    await pairRequest(handlers, ctx, { Authorization: "Bearer secret" });

    const frozen = capture.freezeAtSettlement(ctx).routingHeader;
    expect(frozen).toEqual({ value: ROUTE, sessionId: "session-uuid", model: { ...MODEL } });
    // The extraction request therefore presents the affinity header
    // (`routing=present(ram)` in the attempt transcript) instead of re-billing the prefix.
    expect(getReplayRoutingHeaders(frozen, MODEL, "session-uuid")).toEqual({
      [ROUTING_HEADER]: ROUTE,
    });
  });

  test("keeps the last headered observation within a turn", async () => {
    const { pi, handlers } = fakePi();
    const capture = createLiveCapture(pi);
    const ctx = fakeCtx();
    await invoke(handlers, "before_agent_start", { systemPromptOptions: { hiddenTools: [] } }, ctx);
    await pairRequest(handlers, ctx, { [ROUTING_HEADER]: "ROUTE-FIRST" });
    await pairRequest(handlers, ctx, { [ROUTING_HEADER]: "ROUTE-LATEST" });
    await pairRequest(handlers, ctx, {});
    expect(capture.freezeAtSettlement(ctx).routingHeader?.value).toBe("ROUTE-LATEST");
  });

  test("promotes a later headered auxiliary request's value", async () => {
    const { pi, handlers } = fakePi();
    const capture = createLiveCapture(pi);
    const ctx = fakeCtx();
    await invoke(handlers, "before_agent_start", { systemPromptOptions: { hiddenTools: [] } }, ctx);
    await pairRequest(handlers, ctx, { [ROUTING_HEADER]: "ROUTE-MAIN" });
    // A headered auxiliary request with a different value promotes the later
    // observation. Header hooks carry no request identity, so the capture cannot
    // tell main from auxiliary; this last-writer behavior is accepted and pinned
    // here rather than treated as a guarantee.
    await pairRequest(handlers, ctx, { [ROUTING_HEADER]: "ROUTE-AUXILIARY" });
    expect(capture.freezeAtSettlement(ctx).routingHeader?.value).toBe("ROUTE-AUXILIARY");
  });

  test("a new turn without a header does not reuse the previous turn's capture", async () => {
    const { pi, handlers } = fakePi();
    const capture = createLiveCapture(pi);
    const ctx = fakeCtx();
    await observe(capture, handlers, ctx, { [ROUTING_HEADER]: ROUTE });
    // The turn reset clears the capture; headerless auxiliary requests within a
    // turn keep it, but a headerless new turn must not replay it.
    const cleared = await observe(capture, handlers, ctx, { Authorization: "Bearer secret" });
    expect(cleared).toBeUndefined();
  });

  test("records content-free capture-time gates for a successful pairing", async () => {
    const { pi, handlers } = fakePi();
    const capture = createLiveCapture(pi);
    const ctx = fakeCtx();
    await invoke(handlers, "before_agent_start", { systemPromptOptions: { hiddenTools: [] } }, ctx);
    await pairRequest(handlers, ctx, { [ROUTING_HEADER]: ROUTE });
    expect(capture.freezeAtSettlement(ctx).routingProbe).toEqual({
      headersHook: true,
      headerAtHook: true,
      headerAtPairing: true,
      modelAtHook: true,
      sessionAtHook: true,
      paired: true,
    });
  });

  test("records the gate that rejected an observed header", async () => {
    const { pi, handlers } = fakePi();
    const capture = createLiveCapture(pi);
    const ctx = fakeCtx();
    const noModelCtx = { ...ctx, model: undefined } as unknown as ExtensionContext;
    await invoke(handlers, "before_agent_start", { systemPromptOptions: { hiddenTools: [] } }, ctx);
    // The header is on the wire, but this hook call has no physical model.
    await pairRequest(handlers, noModelCtx, { [ROUTING_HEADER]: ROUTE });

    const frozen = capture.freezeAtSettlement(ctx);
    expect(frozen.routingHeader).toBeUndefined();
    expect(frozen.routingProbe).toEqual({
      headersHook: true,
      headerAtHook: true,
      // The final assembly still carried the header; only our model/session
      // gate rejected the capture, so the pairing probe stays true.
      headerAtPairing: true,
      modelAtHook: false,
      sessionAtHook: true,
      paired: false,
    });
  });

  test("records a headerless turn as an unpaired observation", async () => {
    const { pi, handlers } = fakePi();
    const capture = createLiveCapture(pi);
    const ctx = fakeCtx();
    const frozen = await observe(capture, handlers, ctx, { Authorization: "Bearer secret" });
    expect(frozen).toBeUndefined();
    const probe = capture.freezeAtSettlement(ctx).routingProbe;
    expect(probe?.headersHook).toBe(true);
    expect(probe?.headerAtHook).toBe(false);
    expect(probe?.headerAtPairing).toBe(false);
    expect(probe?.paired).toBe(false);
  });

  test("does not read credential getters during header capture", async () => {
    const { pi, handlers } = fakePi();
    const capture = createLiveCapture(pi);
    const ctx = fakeCtx();
    let credentialRead = false;
    const headers = Object.defineProperty({ [ROUTING_HEADER]: ROUTE }, "Authorization", {
      enumerable: true,
      get() {
        credentialRead = true;
        throw new Error("credential value read");
      },
    }) as ProviderHeaders;
    // `observe` drives both stages: our header hook and the payload-stage read
    // of the final assembly. Neither may touch a non-allowlisted key.
    const frozen = await observe(capture, handlers, ctx, headers);
    expect(frozen?.value).toBe(ROUTE);
    expect(credentialRead).toBe(false);
  });

  test("does not read a credential getter added by a later handler at the payload stage", async () => {
    const { pi, handlers } = fakePi();
    const capture = createLiveCapture(pi);
    const ctx = fakeCtx();
    let credentialRead = false;
    await invoke(handlers, "before_agent_start", { systemPromptOptions: { hiddenTools: [] } }, ctx);
    const headers: ProviderHeaders = {};
    await invoke(
      handlers,
      "before_provider_headers",
      { type: "before_provider_headers", headers },
      ctx
    );
    // The final assembly carries the allowlisted header plus a credential
    // getter; the payload-stage presence/capture reads must not invoke it.
    Object.defineProperty(headers, ROUTING_HEADER, { enumerable: true, value: ROUTE });
    Object.defineProperty(headers, "Authorization", {
      enumerable: true,
      get() {
        credentialRead = true;
        throw new Error("credential value read");
      },
    });
    await invoke(handlers, "before_provider_request", { type: "before_provider_request" }, ctx);

    expect(capture.freezeAtSettlement(ctx).routingHeader?.value).toBe(ROUTE);
    expect(credentialRead).toBe(false);
  });

  test("drops the retained header map at settlement freeze", async () => {
    const { pi, handlers } = fakePi();
    const capture = createLiveCapture(pi);
    const ctx = fakeCtx();
    await invoke(handlers, "before_agent_start", { systemPromptOptions: { hiddenTools: [] } }, ctx);
    // Our headers hook runs, but the payload stage never does: this turn never
    // reaches a provider dispatch, so the header map reference must not be held
    // past settlement.
    const headers: ProviderHeaders = { [ROUTING_HEADER]: ROUTE };
    await invoke(
      handlers,
      "before_provider_headers",
      { type: "before_provider_headers", headers },
      ctx
    );
    const before = capture.freezeAtSettlement(ctx);
    expect(before.routingHeader).toBeUndefined();
    expect(before.routingProbe?.headerAtPairing).toBe(false);

    // A payload stage that runs only after settlement sees none of it: the late
    // value is not read from the cleared reference. (The pending hook
    // observation may still pair; that carries no header map.)
    headers[ROUTING_HEADER] = "ROUTE-CHANGED-AFTER-FREEZE";
    await invoke(handlers, "before_provider_request", { type: "before_provider_request" }, ctx);
    const after = capture.freezeAtSettlement(ctx);
    expect(after.routingHeader?.value).toBe(ROUTE);
    expect(after.routingProbe?.headerAtPairing).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* native SDK replay                                                   */
/* ------------------------------------------------------------------ */

const agentDir = setupTempAgentDir("live-routing");
const TEST_TIMEOUT = 40_000;

let savedOffline: string | undefined;
beforeAll(() => {
  savedOffline = process.env.PI_OFFLINE;
  process.env.PI_OFFLINE = "1";
});
afterAll(() => {
  if (savedOffline === undefined) delete process.env.PI_OFFLINE;
  else process.env.PI_OFFLINE = savedOffline;
});

const liveConfig = {
  ...testConfig,
  defaultExtractionMethod: "main-agent-live" as const,
  autoRecallEnabled: false,
  autoRetainEnabled: false,
  autoFlushPendingOn: [] as string[],
  autoFlushSessionOn: [] as string[],
  debug: false,
};

mock.module("../../src/config", () => ({
  ...realConfig,
  loadConfig: () => ({
    config: liveConfig,
    configPath: undefined,
    warning: undefined,
    envVars: [],
  }),
}));

mock.module("../../src/client", () => ({
  HindsightClientWrapper: class {
    async healthCheck() {
      return { success: true };
    }
    async getServerVersion() {
      return { success: true, version: "0.9.0" };
    }
    async getBankExtractionInputs() {
      return {
        success: true,
        inputs: { retainMission: "Extract durable memories.", entityLabels: [] },
      };
    }
    async retain() {
      return { success: true };
    }
    async retainBatch() {
      return { success: true };
    }
    async recall() {
      return { success: true, response: { results: [] } };
    }
    async reflect() {
      return { success: true, response: { text: "" } };
    }
  },
}));

function memoryArgs(): JsonObject {
  return {
    memories: [
      {
        text: "new memory",
        fact_type: "experience",
        context: "current context",
        source_refs: [{ content_index: 0 }],
        start: null,
        end: null,
        entities: [],
        causal_relations: [],
      },
    ],
  } as unknown as JsonObject;
}

async function waitFor(predicate: () => boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("native SDK live routing replay", () => {
  test(
    "freezes the foreground routing value and replays it to every auxiliary request",
    async () => {
      const rootFactory = (await import("../../src/index")).default as ExtensionFactory;
      let currentRoute = "ROUTE-FIRST-FOREGROUND";
      const routingFactory: ExtensionFactory = (pi) => {
        pi.on("before_provider_headers", (event) => {
          event.headers["X-NW-Conversation-ID"] = currentRoute;
          event.headers["X-Hindsight-Main-Only"] = "must-not-be-replayed";
        });
      };
      const { createNativeHarness } = await import("./native-harness");
      const harness = await createNativeHarness({
        agentDir,
        factories: [routingFactory, rootFactory],
      });
      try {
        const mainHeaders: Array<string | null | undefined> = [];
        const auxHeaders: Array<string | null | undefined> = [];
        let release: (() => void) | undefined;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });

        harness.setResponses([
          async (context, options, _state, model) => {
            mainHeaders.push(options?.headers?.["X-NW-Conversation-ID"]);
            await options?.onPayload?.({ messages: context.messages }, model);
            return fauxAssistantMessage("FIRST-MAIN-REPLY");
          },
          async (_context, options) => {
            auxHeaders.push(options?.headers?.["X-NW-Conversation-ID"]);
            expect(options?.headers?.["X-Hindsight-Main-Only"]).toBeUndefined();
            await gate;
            return fauxAssistantMessage([fauxToolCall("hindsight_upsert_memories", memoryArgs())], {
              stopReason: "toolUse",
            });
          },
          async (context, options, _state, model) => {
            mainHeaders.push(options?.headers?.["X-NW-Conversation-ID"]);
            await options?.onPayload?.({ messages: context.messages }, model);
            return fauxAssistantMessage("SECOND-MAIN-REPLY");
          },
          async (_context, options) => {
            auxHeaders.push(options?.headers?.["X-NW-Conversation-ID"]);
            expect(options?.headers?.["X-Hindsight-Main-Only"]).toBeUndefined();
            return fauxAssistantMessage([fauxToolCall("hindsight_finalize_turn", {})], {
              stopReason: "toolUse",
            });
          },
        ]);

        await harness.session.prompt("first prompt");
        await waitFor(() => auxHeaders.length >= 1);

        // A newer foreground selection changes the routing value while the first
        // block's auxiliary request is still in flight.
        currentRoute = "ROUTE-SECOND-FOREGROUND";
        await harness.session.prompt("second prompt");

        release?.();
        await waitFor(() => auxHeaders.length >= 2);

        const sessionId = harness.session.sessionManager.getSessionId();
        expect(sessionId).not.toBe("ROUTE-FIRST-FOREGROUND");
        expect(auxHeaders).toEqual(["ROUTE-FIRST-FOREGROUND", "ROUTE-FIRST-FOREGROUND"]);
        expect(mainHeaders).toEqual(["ROUTE-FIRST-FOREGROUND", "ROUTE-SECOND-FOREGROUND"]);

        // The raw routing value never enters the persisted session, descriptor,
        // source chunk, or safe request metadata.
        const serialized = JSON.stringify(harness.session.sessionManager.getEntries());
        expect(serialized).not.toContain("ROUTE-FIRST-FOREGROUND");
        const queue = loadLiveQueue(sessionId);
        const block = queue.blocks[0];
        expect(block).toBeDefined();
        const persisted = JSON.stringify({
          descriptor: readLiveDescriptor(sessionId, block!.block_id),
          chunk: readLiveSourceChunk(sessionId, block!.block_id),
        });
        expect(persisted).not.toContain("ROUTE-FIRST-FOREGROUND");
        // The value is durable only in the block's private routing record, which
        // is what a reload or a new process replays from.
        expect(readLiveRoutingRecord(sessionId, block!.block_id).capture?.value).toBe(
          "ROUTE-FIRST-FOREGROUND"
        );
      } finally {
        await harness.dispose();
      }
    },
    TEST_TIMEOUT
  );
});
