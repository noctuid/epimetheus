/* oxlint-disable eslint/max-lines, eslint/max-lines-per-function -- one cohesive capture suite */
/**
 * Prepared MAIN-request capture tests.
 *
 * The unit suite drives a fake host seam so the exact wrapper behavior
 * (idempotency, receiver preservation, epoch fencing, warmer restoration) can be
 * observed without an SDK. The final suite drives a real native `AgentSession`
 * through a late install plus reload, exercising the private `_buildRuntime`
 * re-instrumentation path that preloaded inline factories would hide.
 */

import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { type FauxResponseStep, fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import {
  clearLivePreparedCapture,
  getLivePreparedCaptureStatus,
  installLivePreparedCapture,
  setLivePreparedCaptureEnabled,
  takeLivePreparedPrefix,
} from "../../src/live-extraction/prepared-capture";
import { setupTempAgentDir } from "../fixtures";
import { createNativeHarness } from "./native-harness";

const MODEL = { provider: "anthropic", id: "claude", api: "anthropic-messages" };

/* ------------------------------------------------------------------ */
/* fake host seam                                                      */
/* ------------------------------------------------------------------ */

type FakeOnPayload = (this: unknown, payload: unknown, model: unknown) => unknown;

interface FakeStreamOptions {
  onPayload?: FakeOnPayload;
  sessionId?: string;
  [key: string]: unknown;
}

interface FakeStream {
  result: () => Promise<unknown>;
}

type FakeHandler = (
  this: unknown,
  model: unknown,
  context: unknown,
  options?: FakeStreamOptions
) => FakeStream | Promise<FakeStream>;

interface FakeAgent {
  streamFunction: FakeHandler;
  calls: number;
  lastThis?: unknown;
  lastOptions?: FakeStreamOptions;
}

interface FakeWarmer {
  start?: (...args: unknown[]) => unknown;
}

class FakeSession {
  agent: FakeAgent;
  sessionManager: { getSessionId: () => string };
  _cacheWarmer?: FakeWarmer;
  bindCalls = 0;

  constructor(agent: FakeAgent, sessionId: string, warmer?: FakeWarmer) {
    this.agent = agent;
    this.sessionManager = { getSessionId: () => sessionId };
    if (warmer) this._cacheWarmer = warmer;
  }

  async bindExtensions(): Promise<void> {
    this.bindCalls += 1;
  }
}

const INSTALL = installLivePreparedCapture(FakeSession);

let ownerCounter = 0;
const owners: string[] = [];

function nextOwner(): string {
  ownerCounter += 1;
  const id = `owner-${ownerCounter}`;
  owners.push(id);
  return id;
}

function assistant(text: string, extra: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude",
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
    ...extra,
  };
}

function makeAgent(handler: FakeHandler): FakeAgent {
  const agent: FakeAgent = {
    calls: 0,
    streamFunction(this: unknown, model, context, options) {
      agent.calls += 1;
      agent.lastThis = this;
      agent.lastOptions = options;
      return handler.call(this, model, context, options);
    },
  };
  return agent;
}

function mainAgent(onPayloadArg?: unknown): FakeAgent {
  return makeAgent((_model, _context, options) => {
    const payload = options?.onPayload?.(onPayloadArg ?? { messages: ["main"] }, MODEL);
    return {
      result: async () => {
        await payload;
        return assistant("done");
      },
    };
  });
}

async function bind(session: FakeSession): Promise<void> {
  await session.bindExtensions();
}

async function runMain(agent: FakeAgent, options: FakeStreamOptions): Promise<FakeStream> {
  const stream = await agent.streamFunction(MODEL, { messages: [] }, options);
  await stream.result();
  return stream;
}

beforeAll(() => {
  expect(INSTALL.installed).toBe(true);
});

afterEach(() => {
  for (const id of owners) setLivePreparedCaptureEnabled(id, false);
  owners.length = 0;
});

/* ------------------------------------------------------------------ */
/* installation                                                        */
/* ------------------------------------------------------------------ */

describe("installLivePreparedCapture", () => {
  test("is idempotent for the same constructor", () => {
    expect(installLivePreparedCapture(FakeSession)).toEqual({ installed: true });
  });

  test("rejects a missing prototype or bindExtensions", () => {
    expect(installLivePreparedCapture({}).installed).toBe(false);
    expect(installLivePreparedCapture({}).reason).toBeDefined();
    expect(installLivePreparedCapture(class {}).installed).toBe(false);
    expect(installLivePreparedCapture(class {}).reason).toBeDefined();
  });
});

describe("runtime rebuild capture", () => {
  test("instruments an already-bound session after rebuild and preserves its result", async () => {
    class RebuiltSession extends FakeSession {
      builds = 0;
      override async bindExtensions(): Promise<void> {
        this.bindCalls += 1;
      }
      _buildRuntime(): string {
        this.builds += 1;
        return "rebuilt";
      }
    }
    const owner = nextOwner();
    const agent = mainAgent();
    const session = new RebuiltSession(agent, owner);
    await session.bindExtensions();
    setLivePreparedCaptureEnabled(owner, true);
    expect(getLivePreparedCaptureStatus(owner).available).toBe(false);
    expect(installLivePreparedCapture(RebuiltSession).installed).toBe(true);
    expect(session._buildRuntime()).toBe("rebuilt");
    expect(session.builds).toBe(1);
    expect(session.bindCalls).toBe(1);
    expect(getLivePreparedCaptureStatus(owner)).toEqual({ available: true });
    await runMain(agent, { sessionId: "logical", onPayload: (payload) => payload });
    expect(takeLivePreparedPrefix(owner)?.payload).toEqual({ messages: ["main"] });
  });

  test("adds the rebuild hook even when the bind patch was installed previously", async () => {
    class ExistingPatchSession extends FakeSession {
      override async bindExtensions(): Promise<void> {
        this.bindCalls += 1;
      }
    }
    expect(installLivePreparedCapture(ExistingPatchSession).installed).toBe(true);
    Object.defineProperty(ExistingPatchSession.prototype, "_buildRuntime", {
      value: () => "late rebuild",
      writable: true,
      configurable: true,
    });
    expect(installLivePreparedCapture(ExistingPatchSession).installed).toBe(true);
    const owner = nextOwner();
    setLivePreparedCaptureEnabled(owner, true);
    const session = new ExistingPatchSession(mainAgent(), owner) as ExistingPatchSession & {
      _buildRuntime(): string;
    };
    expect(session._buildRuntime()).toBe("late rebuild");
    expect(getLivePreparedCaptureStatus(owner)).toEqual({ available: true });
    await runMain(session.agent, { sessionId: "logical", onPayload: (payload) => payload });
    expect(takeLivePreparedPrefix(owner)).toBeDefined();
  });

  test("reload reports a degraded owner instead of trusting the global install", async () => {
    class ReloadSession extends FakeSession {
      override async bindExtensions(): Promise<void> {
        this.bindCalls += 1;
      }
      _buildRuntime(): string {
        return "rebuilt";
      }
    }
    const owner = nextOwner();
    const agent = mainAgent();
    Object.defineProperty(agent, "streamFunction", {
      value: agent.streamFunction,
      writable: false,
      configurable: true,
    });
    const session = new ReloadSession(agent, owner);
    await session.bindExtensions();
    setLivePreparedCaptureEnabled(owner, true);
    installLivePreparedCapture(ReloadSession);
    session._buildRuntime();
    expect(getLivePreparedCaptureStatus(owner)).toEqual({
      available: false,
      reason: "agent stream function not writable",
    });
  });

  test("reports an unpatchable rebuild method rather than claiming success", () => {
    class LockedRebuildSession extends FakeSession {}
    Object.defineProperty(LockedRebuildSession.prototype, "_buildRuntime", {
      value: () => undefined,
      writable: false,
    });
    expect(installLivePreparedCapture(LockedRebuildSession)).toEqual({
      installed: false,
      reason: "AgentSession runtime rebuild is not writable",
    });
  });
});

/* ------------------------------------------------------------------ */
/* main capture                                                        */
/* ------------------------------------------------------------------ */

describe("main capture", () => {
  test("captures the final replacement payload, receiver, and frozen body", async () => {
    const owner = nextOwner();
    const logical = "logical-1";
    setLivePreparedCaptureEnabled(owner, true);

    let originalCalls = 0;
    const originalThis: { value?: unknown } = {};
    const originalOptions: FakeStreamOptions = {
      sessionId: logical,
      onPayload(this: unknown, payload: unknown) {
        originalCalls += 1;
        originalThis.value = this;
        const afterFirst = { ...(payload as Record<string, unknown>), firstHook: true };
        return { ...afterFirst, secondHook: true };
      },
    };
    const final = assistant("final answer");
    let received: unknown;
    const agent = makeAgent((_model, _context, options) => {
      const payload = options?.onPayload?.({ messages: ["original"] }, MODEL);
      return {
        result: async () => {
          received = await payload;
          return final;
        },
      };
    });
    const session = new FakeSession(agent, owner);
    await bind(session);

    await runMain(agent, originalOptions);

    expect(originalCalls).toBe(1);
    expect(originalThis.value).toBe(originalOptions);
    expect(received).toEqual({ messages: ["original"], firstHook: true, secondHook: true });

    const snapshot = takeLivePreparedPrefix(owner);
    expect(snapshot?.version).toBe(1);
    expect(snapshot?.sourceSessionId).toBe(owner);
    expect(snapshot?.sessionId).toBe(logical);
    expect(snapshot?.model).toEqual(MODEL);
    expect(snapshot?.payload).toEqual(received as Record<string, unknown>);
    expect(snapshot?.finalAssistant?.content).toEqual(final.content);
    expect(Object.isFrozen(snapshot?.payload)).toBe(true);
    expect(Object.isFrozen(snapshot?.finalAssistant)).toBe(true);
    // Consuming take clears the stored capture.
    expect(takeLivePreparedPrefix(owner)).toBeUndefined();
  });

  test("keeps the last main capture across requests without onPayload", async () => {
    const owner = nextOwner();
    setLivePreparedCaptureEnabled(owner, true);
    const agent = mainAgent();
    const session = new FakeSession(agent, owner);
    await bind(session);

    await runMain(agent, { sessionId: "logical", onPayload: (payload) => payload });
    // A compaction-style call has no onPayload and must not disturb the capture.
    await runMain(agent, { sessionId: "logical" });

    expect(takeLivePreparedPrefix(owner)?.payload).toEqual({ messages: ["main"] });
  });

  test("the latest of two tool rounds owns the final main prefix", async () => {
    const owner = nextOwner();
    setLivePreparedCaptureEnabled(owner, true);
    const agent = mainAgent();
    const session = new FakeSession(agent, owner);
    await bind(session);

    await runMain(agent, { sessionId: "logical", onPayload: () => ({ messages: ["first"] }) });
    await runMain(agent, { sessionId: "logical", onPayload: () => ({ messages: ["second"] }) });

    expect(takeLivePreparedPrefix(owner)?.payload).toEqual({ messages: ["second"] });
  });

  test("preserves assistant response labels, content, and signatures exactly", async () => {
    const owner = nextOwner();
    setLivePreparedCaptureEnabled(owner, true);
    const final = assistant("exact", {
      responseId: "resp-1",
      stopReason: "toolUse",
      model: "claude",
      api: "anthropic-messages",
      provider: "anthropic",
    });
    const agent = makeAgent((_model, _context, options) => {
      const payload = options?.onPayload?.({ messages: ["main"] }, MODEL);
      return {
        result: async () => {
          await payload;
          return final;
        },
      };
    });
    await bind(new FakeSession(agent, owner));

    await runMain(agent, { sessionId: "logical", onPayload: (payload) => payload });
    expect(takeLivePreparedPrefix(owner)?.finalAssistant).toEqual(final);
  });

  test("clears the prior capture when a later main request fails to clone", async () => {
    const owner = nextOwner();
    setLivePreparedCaptureEnabled(owner, true);
    const agent = mainAgent();
    const session = new FakeSession(agent, owner);
    await bind(session);

    await runMain(agent, { sessionId: "logical", onPayload: () => ({ messages: ["first"] }) });
    expect(takeLivePreparedPrefix(owner)?.payload).toEqual({ messages: ["first"] });

    await runMain(agent, {
      sessionId: "logical",
      onPayload: () => ({ messages: ["second"], fn: () => undefined }),
    });

    expect(takeLivePreparedPrefix(owner)).toBeUndefined();
    expect(getLivePreparedCaptureStatus(owner)).toEqual({
      available: false,
      reason: "payload clone failed",
    });
  });

  test("supports a promise-returning stream function", async () => {
    const owner = nextOwner();
    setLivePreparedCaptureEnabled(owner, true);
    const agent = makeAgent((_model, _context, options) => {
      const payload = options?.onPayload?.({ messages: ["async"] }, MODEL);
      return Promise.resolve({
        result: async () => {
          await payload;
          return assistant("async-final");
        },
      });
    });
    const session = new FakeSession(agent, owner);
    await bind(session);

    await runMain(agent, { sessionId: "logical", onPayload: (payload) => payload });
    expect(takeLivePreparedPrefix(owner)?.payload).toEqual({ messages: ["async"] });
  });

  test("omits the logical session id when the provider did not supply one", async () => {
    const owner = nextOwner();
    setLivePreparedCaptureEnabled(owner, true);
    const agent = mainAgent();
    await bind(new FakeSession(agent, owner));

    await runMain(agent, { onPayload: (payload) => payload });
    const snapshot = takeLivePreparedPrefix(owner);
    expect(snapshot?.sourceSessionId).toBe(owner);
    expect(snapshot?.sessionId).toBeUndefined();
  });
});

/* ------------------------------------------------------------------ */
/* reproduced independent broker (for nested-wrapper fences)           */
/* ------------------------------------------------------------------ */

const OTHER_BROKER_KEY = Symbol.for("test:prepared-capture:other-broker");

interface OtherBrokerState {
  patched: WeakSet<object>;
  payloadOriginals: WeakMap<FakeOnPayload, FakeOnPayload>;
  wrappedWarmers: WeakSet<object>;
}

function getOtherBroker(): OtherBrokerState {
  const store = globalThis as Record<PropertyKey, unknown>;
  const existing = store[OTHER_BROKER_KEY] as OtherBrokerState | undefined;
  if (existing) return existing;
  const created: OtherBrokerState = {
    patched: new WeakSet(),
    payloadOriginals: new WeakMap(),
    wrappedWarmers: new WeakSet(),
  };
  store[OTHER_BROKER_KEY] = created;
  return created;
}

/** Minimal second capture broker: wraps the stream function and warmer only. */
function installOtherBroker(hostCtor: unknown): void {
  const broker = getOtherBroker();
  const prototype = (hostCtor as { prototype?: FakeSession } | undefined)?.prototype;
  if (!prototype || broker.patched.has(prototype)) return;
  const originalBind = prototype.bindExtensions;
  if (typeof originalBind !== "function") return;
  prototype.bindExtensions = async function (this: FakeSession, ...args: unknown[]): Promise<void> {
    const agent = this.agent;
    const streamFn = agent?.streamFunction;
    if (agent && typeof streamFn === "function") {
      agent.streamFunction = ((model, context, options) => {
        const onPayload = options?.onPayload;
        if (typeof onPayload !== "function") return streamFn.call(agent, model, context, options);
        const wrapped: FakeOnPayload = async (payload, payloadModel) =>
          onPayload.call(options, payload, payloadModel);
        broker.payloadOriginals.set(wrapped, onPayload);
        return streamFn.call(agent, model, context, { ...options, onPayload: wrapped });
      }) as FakeHandler;
    }
    const warmer = this._cacheWarmer;
    if (warmer && typeof warmer.start === "function" && !broker.wrappedWarmers.has(warmer)) {
      const originalStart = warmer.start;
      warmer.start = function (this: unknown, request: unknown, ...rest: unknown[]) {
        const record = request as { options?: FakeStreamOptions };
        const options = record?.options;
        const onPayload = options?.onPayload;
        const original = onPayload ? broker.payloadOriginals.get(onPayload) : undefined;
        if (original) {
          return originalStart.call(
            this,
            { ...record, options: { ...options, onPayload: original } },
            ...rest
          );
        }
        return originalStart.call(this, request, ...rest);
      };
      broker.wrappedWarmers.add(warmer);
    }
    await (originalBind as (...a: unknown[]) => Promise<unknown>).apply(this, args);
  };
  broker.patched.add(prototype);
}

/* ------------------------------------------------------------------ */
/* fences                                                              */
/* ------------------------------------------------------------------ */

describe("fences", () => {
  test("restores the original callback for the cache warmer before the main completes", async () => {
    const owner = nextOwner();
    setLivePreparedCaptureEnabled(owner, true);
    const warmerCalls: { options?: FakeStreamOptions }[] = [];
    const warmer: FakeWarmer = {
      start(request: unknown) {
        warmerCalls.push(request as { options?: FakeStreamOptions });
      },
    };
    const originalOnPayload: FakeOnPayload = (payload: unknown) => ({
      ...(payload as Record<string, unknown>),
      main: true,
    });
    const agent = makeAgent((_model, _context, options) => {
      const payload = options?.onPayload?.({ messages: ["main"] }, MODEL);
      warmer.start?.({ model: MODEL, context: {}, options }, () => true);
      return {
        result: async () => {
          await payload;
          return assistant("main-final");
        },
      };
    });
    const session = new FakeSession(agent, owner, warmer);
    await bind(session);

    const stream = await agent.streamFunction(
      MODEL,
      {},
      {
        sessionId: "logical",
        onPayload: originalOnPayload,
      }
    );

    // The warm request receives the original, non-capturing callback.
    expect(warmerCalls).toHaveLength(1);
    expect(warmerCalls[0]?.options?.onPayload).toBe(originalOnPayload);
    // Warming before the main result must not capture.
    await warmerCalls[0]?.options?.onPayload?.({ messages: ["warm"] }, MODEL);

    await stream.result();
    expect(takeLivePreparedPrefix(owner)?.payload).toEqual({ messages: ["main"], main: true });
  });

  test("a later main run does not resurrect an old warm capture", async () => {
    const owner = nextOwner();
    setLivePreparedCaptureEnabled(owner, true);
    let warmCallback: FakeOnPayload | undefined;
    const warmer: FakeWarmer = {
      start(request: unknown) {
        const options = (request as { options?: FakeStreamOptions }).options;
        warmCallback = options?.onPayload;
      },
    };
    const agent = mainAgent();
    const session = new FakeSession(agent, owner, warmer);
    await bind(session);

    await runMain(agent, { sessionId: "first", onPayload: () => ({ messages: ["first"] }) });
    // The stored capture is replaced by the next main run.
    await runMain(agent, { sessionId: "second", onPayload: () => ({ messages: ["second"] }) });
    await warmCallback?.({ messages: ["warm"] }, MODEL);

    expect(takeLivePreparedPrefix(owner)?.payload).toEqual({ messages: ["second"] });
  });

  test("an inner Hindsight wrapper keeps its fence under a second broker", async () => {
    class NestedSession extends FakeSession {
      override async bindExtensions(): Promise<void> {
        this.bindCalls += 1;
      }
    }
    // Other broker first so Hindsight is installed outermost: Hindsight wraps the
    // stream function first (inner) and the warmer second (inner), while the
    // other broker wraps both last (outer).
    installOtherBroker(NestedSession);
    installLivePreparedCapture(NestedSession);

    const owner = nextOwner();
    setLivePreparedCaptureEnabled(owner, true);
    const warmerCalls: { options?: FakeStreamOptions }[] = [];
    const warmer: FakeWarmer = {
      start(request: unknown) {
        warmerCalls.push(request as { options?: FakeStreamOptions });
      },
    };
    const originalOnPayload: FakeOnPayload = (payload) => ({
      ...(payload as Record<string, unknown>),
      main: true,
    });
    const agent = makeAgent((_model, _context, options) => {
      const payload = options?.onPayload?.({ messages: ["main"] }, MODEL);
      warmer.start?.({ model: MODEL, context: {}, options }, () => true);
      return {
        result: async () => {
          await payload;
          return assistant("main-final");
        },
      };
    });
    await bind(new NestedSession(agent, owner, warmer));

    const stream = await agent.streamFunction(
      MODEL,
      {},
      {
        sessionId: "logical",
        onPayload: originalOnPayload,
      }
    );
    // Warming before the main result must not capture even though a second
    // broker's wrapper still remains on the warm callback.
    await warmerCalls[0]?.options?.onPayload?.({ messages: ["warm"] }, MODEL);
    await stream.result();
    expect(takeLivePreparedPrefix(owner)?.payload).toEqual({ messages: ["main"], main: true });
  });

  test("disables capture and reports degraded for a misshaped cache warmer", async () => {
    const owner = nextOwner();
    const agent = mainAgent();
    const session = new FakeSession(agent, owner, {});
    await bind(session);
    setLivePreparedCaptureEnabled(owner, true);

    expect(getLivePreparedCaptureStatus(owner)).toEqual({
      available: false,
      reason: "cache warmer shape incompatible",
    });

    await runMain(agent, { sessionId: "logical", onPayload: (payload) => payload });
    expect(takeLivePreparedPrefix(owner)).toBeUndefined();
  });

  test("direct auxiliary requests bypass the agent stream function", async () => {
    const owner = nextOwner();
    setLivePreparedCaptureEnabled(owner, true);
    const agent = mainAgent();
    await bind(new FakeSession(agent, owner));

    const registry = {
      streamSimple(_model: unknown, _context: unknown, options?: FakeStreamOptions) {
        options?.onPayload?.({ messages: ["aux"] }, MODEL);
        return { result: async () => assistant("aux") };
      },
    };
    await registry.streamSimple(MODEL, {}, { onPayload: (payload) => payload }).result();

    expect(takeLivePreparedPrefix(owner)).toBeUndefined();
    expect(getLivePreparedCaptureStatus(owner)).toEqual({ available: true });
  });

  test("reports unavailable when the provider never calls onPayload", async () => {
    const owner = nextOwner();
    setLivePreparedCaptureEnabled(owner, true);
    const agent = makeAgent(() => ({ result: async () => assistant("done") }));
    const session = new FakeSession(agent, owner);
    await bind(session);

    await runMain(agent, { sessionId: "logical", onPayload: (payload) => payload });
    expect(takeLivePreparedPrefix(owner)).toBeUndefined();
    expect(getLivePreparedCaptureStatus(owner)).toEqual({
      available: false,
      reason: "no provider payload",
    });
  });

  test("reports unavailable when the stream result is not patchable", async () => {
    const owner = nextOwner();
    setLivePreparedCaptureEnabled(owner, true);
    const agent = makeAgent((_model, _context, options) => {
      const payload = options?.onPayload?.({ messages: ["main"] }, MODEL);
      const stream: FakeStream = {
        result: async () => {
          await payload;
          return assistant("done");
        },
      };
      Object.defineProperty(stream, "result", {
        value: stream.result,
        writable: false,
        configurable: true,
      });
      return stream;
    });
    const session = new FakeSession(agent, owner);
    await bind(session);

    const stream = await agent.streamFunction(
      MODEL,
      {},
      {
        sessionId: "logical",
        onPayload: (payload) => payload,
      }
    );
    const final = await stream.result();
    expect((final as AssistantMessage).content).toEqual(assistant("done").content);
    expect(getLivePreparedCaptureStatus(owner)).toEqual({
      available: false,
      reason: "stream result not patchable",
    });
    expect(takeLivePreparedPrefix(owner)).toBeUndefined();
  });
});

/* ------------------------------------------------------------------ */
/* owner scoping                                                       */
/* ------------------------------------------------------------------ */

describe("owner scoping", () => {
  test("keeps different physical sessions and logical cache ids separate", async () => {
    const ownerA = nextOwner();
    const ownerB = nextOwner();
    setLivePreparedCaptureEnabled(ownerA, true);
    setLivePreparedCaptureEnabled(ownerB, true);

    const agentA = mainAgent();
    const agentB = mainAgent();
    await bind(new FakeSession(agentA, ownerA));
    await bind(new FakeSession(agentB, ownerB));

    await runMain(agentA, { sessionId: "cache-a", onPayload: () => ({ messages: ["a"] }) });
    await runMain(agentB, { sessionId: "cache-b", onPayload: () => ({ messages: ["b"] }) });

    const snapshotA = takeLivePreparedPrefix(ownerA);
    const snapshotB = takeLivePreparedPrefix(ownerB);
    expect(snapshotA?.sessionId).toBe("cache-a");
    expect(snapshotA?.payload).toEqual({ messages: ["a"] });
    expect(snapshotB?.sessionId).toBe("cache-b");
    expect(snapshotB?.payload).toEqual({ messages: ["b"] });
  });

  test("a disabled owner captures nothing and disabling clears stored data", async () => {
    const owner = nextOwner();
    setLivePreparedCaptureEnabled(owner, true);
    const agent = mainAgent();
    const session = new FakeSession(agent, owner);
    await bind(session);

    await runMain(agent, { sessionId: "logical", onPayload: () => ({ messages: ["main"] }) });
    expect(takeLivePreparedPrefix(owner)).toBeDefined();

    setLivePreparedCaptureEnabled(owner, false);
    expect(takeLivePreparedPrefix(owner)).toBeUndefined();
    expect(getLivePreparedCaptureStatus(owner).available).toBe(false);

    await runMain(agent, { sessionId: "logical", onPayload: () => ({ messages: ["again"] }) });
    expect(takeLivePreparedPrefix(owner)).toBeUndefined();
  });

  test("clearLivePreparedCapture drops data without disabling", async () => {
    const owner = nextOwner();
    setLivePreparedCaptureEnabled(owner, true);
    const agent = mainAgent();
    const session = new FakeSession(agent, owner);
    await bind(session);

    await runMain(agent, { sessionId: "logical", onPayload: () => ({ messages: ["main"] }) });
    clearLivePreparedCapture(owner);
    expect(takeLivePreparedPrefix(owner)).toBeUndefined();
    expect(getLivePreparedCaptureStatus(owner)).toEqual({ available: true });
  });

  test("a reused agent follows the session it is rebound to", async () => {
    const ownerA = nextOwner();
    const ownerB = nextOwner();
    const agent = mainAgent();
    await bind(new FakeSession(agent, ownerA));
    setLivePreparedCaptureEnabled(ownerA, true);
    await runMain(agent, { sessionId: "cache-a", onPayload: () => ({ messages: ["a"] }) });

    await bind(new FakeSession(agent, ownerB));
    setLivePreparedCaptureEnabled(ownerB, true);
    await runMain(agent, { sessionId: "cache-b", onPayload: () => ({ messages: ["b"] }) });

    expect(takeLivePreparedPrefix(ownerA)?.sessionId).toBe("cache-a");
    expect(takeLivePreparedPrefix(ownerB)?.sessionId).toBe("cache-b");
  });

  test("the returned snapshot accepts a parent-attached scope", async () => {
    const owner = nextOwner();
    setLivePreparedCaptureEnabled(owner, true);
    const agent = mainAgent();
    await bind(new FakeSession(agent, owner));
    await runMain(agent, { sessionId: "logical", onPayload: () => ({ messages: ["main"] }) });

    const snapshot = takeLivePreparedPrefix(owner);
    if (!snapshot) throw new Error("expected a prepared snapshot");
    snapshot.scope = {
      sessionId: "logical",
      startEntryId: "start",
      endEntryId: "end",
      nativeEntryIds: ["start", "end"],
    };
    expect(snapshot.scope.endEntryId).toBe("end");
  });
});

/* ------------------------------------------------------------------ */
/* epoch and binding correctness                                       */
/* ------------------------------------------------------------------ */

describe("epoch and binding correctness", () => {
  test("a clear invalidates an in-flight main result", async () => {
    const owner = nextOwner();
    setLivePreparedCaptureEnabled(owner, true);
    let resolveResult: ((value: unknown) => void) | undefined;
    let payloadPromise: unknown;
    const agent = makeAgent((_model, _context, options) => {
      payloadPromise = options?.onPayload?.({ messages: ["pending"] }, MODEL);
      return {
        result: () =>
          new Promise<unknown>((resolve) => {
            resolveResult = resolve;
          }),
      };
    });
    await bind(new FakeSession(agent, owner));

    const stream = await agent.streamFunction(
      MODEL,
      {},
      {
        sessionId: "logical",
        onPayload: (payload) => payload,
      }
    );
    await payloadPromise;
    const resultPromise = stream.result();
    clearLivePreparedCapture(owner);
    resolveResult?.(assistant("late"));
    await resultPromise;

    expect(takeLivePreparedPrefix(owner)).toBeUndefined();
    expect(getLivePreparedCaptureStatus(owner)).toEqual({ available: true });
  });

  test("a newer main result wins over an older pending result", async () => {
    const owner = nextOwner();
    setLivePreparedCaptureEnabled(owner, true);
    let resolveOld: ((value: unknown) => void) | undefined;
    const agent = makeAgent((_model, _context, options) => {
      const payload = options?.onPayload?.({ messages: ["old"] }, MODEL);
      if (options?.sessionId === "old") {
        void payload;
        return {
          result: () =>
            new Promise<unknown>((resolve) => {
              resolveOld = resolve;
            }),
        };
      }
      return {
        result: async () => {
          await payload;
          return assistant("new");
        },
      };
    });
    await bind(new FakeSession(agent, owner));

    const oldStream = await agent.streamFunction(
      MODEL,
      {},
      {
        sessionId: "old",
        onPayload: (payload) => payload,
      }
    );
    const oldResult = oldStream.result();
    await Promise.resolve();
    await runMain(agent, { sessionId: "new", onPayload: () => ({ messages: ["new"] }) });
    resolveOld?.(assistant("old"));
    await oldResult;

    expect(takeLivePreparedPrefix(owner)?.payload).toEqual({ messages: ["new"] });
  });

  test("a late result after disable and re-enable does not pollute", async () => {
    const owner = nextOwner();
    setLivePreparedCaptureEnabled(owner, true);
    let resolveResult: ((value: unknown) => void) | undefined;
    let payloadPromise: unknown;
    const agent = makeAgent((_model, _context, options) => {
      payloadPromise = options?.onPayload?.({ messages: ["stale"] }, MODEL);
      return {
        result: () =>
          new Promise<unknown>((resolve) => {
            resolveResult = resolve;
          }),
      };
    });
    await bind(new FakeSession(agent, owner));

    const stream = await agent.streamFunction(
      MODEL,
      {},
      {
        sessionId: "logical",
        onPayload: (payload) => payload,
      }
    );
    await payloadPromise;
    const resultPromise = stream.result();
    setLivePreparedCaptureEnabled(owner, false);
    setLivePreparedCaptureEnabled(owner, true);
    resolveResult?.(assistant("late"));
    await resultPromise;

    expect(takeLivePreparedPrefix(owner)).toBeUndefined();
  });

  test("an enabled but unbound owner reports unavailable", () => {
    const boundOwner = nextOwner();
    const unboundOwner = nextOwner();
    void bind(new FakeSession(mainAgent(), boundOwner));
    setLivePreparedCaptureEnabled(boundOwner, true);
    setLivePreparedCaptureEnabled(unboundOwner, true);

    expect(getLivePreparedCaptureStatus(boundOwner)).toEqual({ available: true });
    expect(getLivePreparedCaptureStatus(unboundOwner)).toEqual({
      available: false,
      reason: "prepared capture not bound",
    });
  });

  test("a readonly stream function degrades and is retried on rebind", async () => {
    const owner = nextOwner();
    const agent = mainAgent();
    Object.defineProperty(agent, "streamFunction", {
      value: agent.streamFunction,
      writable: false,
      configurable: true,
    });
    await bind(new FakeSession(agent, owner));
    setLivePreparedCaptureEnabled(owner, true);
    expect(getLivePreparedCaptureStatus(owner)).toEqual({
      available: false,
      reason: "agent stream function not writable",
    });

    Object.defineProperty(agent, "streamFunction", {
      value: agent.streamFunction,
      writable: true,
      configurable: true,
    });
    const retryOwner = nextOwner();
    await bind(new FakeSession(agent, retryOwner));
    setLivePreparedCaptureEnabled(retryOwner, true);
    expect(getLivePreparedCaptureStatus(retryOwner)).toEqual({ available: true });

    await runMain(agent, { sessionId: "logical", onPayload: () => ({ messages: ["retry"] }) });
    expect(takeLivePreparedPrefix(retryOwner)?.payload).toEqual({ messages: ["retry"] });
  });

  test("a repaired binding recovers for the same owner", async () => {
    const owner = nextOwner();
    const agent = mainAgent();
    const original = agent.streamFunction;
    Object.defineProperty(agent, "streamFunction", {
      value: original,
      writable: false,
      configurable: true,
    });
    const session = new FakeSession(agent, owner);
    await bind(session);
    setLivePreparedCaptureEnabled(owner, true);
    expect(getLivePreparedCaptureStatus(owner)).toEqual({
      available: false,
      reason: "agent stream function not writable",
    });

    Object.defineProperty(agent, "streamFunction", {
      value: original,
      writable: true,
      configurable: true,
    });
    await bind(session);
    expect(getLivePreparedCaptureStatus(owner)).toEqual({ available: true });

    await runMain(agent, { sessionId: "logical", onPayload: () => ({ messages: ["repaired"] }) });
    expect(takeLivePreparedPrefix(owner)?.payload).toEqual({ messages: ["repaired"] });
  });

  test("a successful rebind keeps an active request failure", async () => {
    const owner = nextOwner();
    const agent = makeAgent((_model, _context, options) => {
      void options?.onPayload?.({ messages: ["main"] }, MODEL);
      return { result: async () => Promise.reject(new Error("transport failed")) };
    });
    const session = new FakeSession(agent, owner);
    await bind(session);
    setLivePreparedCaptureEnabled(owner, true);

    const result = () =>
      runMain(agent, { sessionId: "logical", onPayload: () => ({ messages: ["main"] }) });
    await expect(result()).rejects.toThrow("transport failed");
    expect(getLivePreparedCaptureStatus(owner)).toEqual({
      available: false,
      reason: "stream result rejected",
    });

    await bind(session);
    expect(getLivePreparedCaptureStatus(owner)).toEqual({
      available: false,
      reason: "stream result rejected",
    });
  });

  test("a readonly warmer start degrades without marking it wrapped", async () => {
    const owner = nextOwner();
    const warmer: FakeWarmer = { start: () => undefined };
    Object.defineProperty(warmer, "start", {
      value: warmer.start,
      writable: false,
      configurable: true,
    });
    await bind(new FakeSession(mainAgent(), owner, warmer));
    setLivePreparedCaptureEnabled(owner, true);
    expect(getLivePreparedCaptureStatus(owner)).toEqual({
      available: false,
      reason: "cache warmer shape incompatible",
    });
  });

  test("rejects a snapshot whose physical model is empty", async () => {
    const owner = nextOwner();
    setLivePreparedCaptureEnabled(owner, true);
    const agent = mainAgent();
    await bind(new FakeSession(agent, owner));

    const stream = await agent.streamFunction(
      { provider: "", id: "", api: "" },
      { messages: [] },
      { sessionId: "logical", onPayload: () => ({ messages: ["main"] }) }
    );
    await stream.result();

    expect(takeLivePreparedPrefix(owner)).toBeUndefined();
    expect(getLivePreparedCaptureStatus(owner)).toEqual({
      available: false,
      reason: "captured snapshot rejected",
    });
  });

  test("degrades when the final assistant cannot be cloned", async () => {
    const owner = nextOwner();
    setLivePreparedCaptureEnabled(owner, true);
    const agent = makeAgent((_model, _context, options) => {
      const payload = options?.onPayload?.({ messages: ["main"] }, MODEL);
      return {
        result: async () => {
          await payload;
          return { fn: () => undefined };
        },
      };
    });
    await bind(new FakeSession(agent, owner));

    await runMain(agent, { sessionId: "logical", onPayload: () => ({ messages: ["main"] }) });
    expect(takeLivePreparedPrefix(owner)).toBeUndefined();
    expect(getLivePreparedCaptureStatus(owner)).toEqual({
      available: false,
      reason: "final assistant clone failed",
    });
  });

  test("degrades when the final assistant is missing", async () => {
    const owner = nextOwner();
    setLivePreparedCaptureEnabled(owner, true);
    const agent = makeAgent((_model, _context, options) => {
      const payload = options?.onPayload?.({ messages: ["main"] }, MODEL);
      return {
        result: async () => {
          await payload;
          return undefined;
        },
      };
    });
    await bind(new FakeSession(agent, owner));

    await runMain(agent, { sessionId: "logical", onPayload: () => ({ messages: ["main"] }) });
    expect(takeLivePreparedPrefix(owner)).toBeUndefined();
    expect(getLivePreparedCaptureStatus(owner)).toEqual({
      available: false,
      reason: "final assistant unavailable",
    });
  });
});

/* ------------------------------------------------------------------ */
/* real native AgentSession                                            */
/* ------------------------------------------------------------------ */

const agentDir = setupTempAgentDir("live-prepared-capture");
const TEST_TIMEOUT = 40_000;

/** Step that drives the real provider onPayload hook like a provider would. */
function preparedStep(text: string): FauxResponseStep {
  return async (context, options, _state, model) => {
    const original = { messages: structuredClone(context.messages) };
    await options?.onPayload?.(original, model);
    return fauxAssistantMessage(text);
  };
}

/** Inline extension factory that replaces the payload after all handlers. */
const replacePayloadAfterHandlers: ExtensionFactory = (pi) => {
  pi.on("before_provider_request", (event) => {
    const original = event.payload as { messages: unknown[] };
    return { ...structuredClone(original), prepared_test_marker: "AFTER-ALL-HANDLERS" };
  });
};

describe("real native AgentSession", () => {
  test(
    "captures the final replacement payload after a late install and reload",
    async () => {
      const harness = await createNativeHarness({
        agentDir,
        factories: [replacePayloadAfterHandlers],
      });
      try {
        // Install after the session already exists and is bound, then reload so the
        // private runtime rebuild re-instruments the running agent.
        expect(installLivePreparedCapture().installed).toBe(true);
        const owner = harness.session.sessionManager.getSessionId();
        if (!owner) throw new Error("expected a session id");
        setLivePreparedCaptureEnabled(owner, true);
        // The already-bound session is not instrumented until the rebuild hook
        // runs. This premise needs a virgin install: the capture wrapper is a
        // process-global patch by design, so an earlier install in this process
        // already wrapped this session's construction and the pre-reload state
        // is not observable.
        const virginInstall = !getLivePreparedCaptureStatus(owner).available;
        if (virginInstall) {
          expect(getLivePreparedCaptureStatus(owner)).toEqual({
            available: false,
            reason: "prepared capture not bound",
          });
        }
        await harness.session.reload();
        expect(getLivePreparedCaptureStatus(owner)).toEqual({ available: true });

        harness.setResponses([preparedStep("main answer")]);
        await harness.session.prompt("remember this run");

        const snapshot = takeLivePreparedPrefix(owner);
        expect(snapshot?.version).toBe(1);
        expect(snapshot?.sourceSessionId).toBe(owner);
        expect(snapshot?.sessionId).toBe(owner);
        expect(snapshot?.model.provider).toBe(harness.faux.getModel().provider);
        expect(snapshot?.payload.prepared_test_marker).toBe("AFTER-ALL-HANDLERS");
        expect(snapshot?.finalAssistant?.role).toBe("assistant");
        // Consumed once.
        expect(takeLivePreparedPrefix(owner)).toBeUndefined();
      } finally {
        await harness.dispose();
      }
    },
    TEST_TIMEOUT
  );

  test(
    "instruments a session constructed after install without a reload",
    async () => {
      expect(installLivePreparedCapture().installed).toBe(true);
      const harness = await createNativeHarness({ agentDir });
      try {
        const owner = harness.session.sessionManager.getSessionId();
        if (!owner) throw new Error("expected a session id");
        setLivePreparedCaptureEnabled(owner, true);
        expect(getLivePreparedCaptureStatus(owner)).toEqual({ available: true });

        harness.setResponses([preparedStep("constructed answer")]);
        await harness.session.prompt("hello");

        const snapshot = takeLivePreparedPrefix(owner);
        expect(snapshot?.sourceSessionId).toBe(owner);
        expect(snapshot?.finalAssistant?.role).toBe("assistant");
      } finally {
        await harness.dispose();
      }
    },
    TEST_TIMEOUT
  );
});
