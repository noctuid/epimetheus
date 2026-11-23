/**
 * Behavior tests for the guarded resolved-request-options boundary.
 *
 * The foreground request's resolved generation controls only exist on
 * `Agent.streamFunction`'s arguments, so the capture wraps that one function
 * value per bound agent. These tests drive the real production wrappers against
 * fake host sessions: the wrapper must stay additive, store only allowlisted
 * controls, and degrade to the descriptor-carried settings when the host shape
 * differs (the case a Pi upgrade would produce).
 */

import { describe, expect, test } from "bun:test";
import {
  clearLiveResolvedOptions,
  installLiveResolvedOptionsCapture,
  installLiveResolvedOptionsObserver,
  mergeResolvedControlOptions,
  readLiveResolvedOptions,
  resolvedControlOptions,
  savedResolvedOptions,
} from "../../src/live-extraction/resolved-options";

interface FakeHost {
  streamFunction: (model: unknown, context: unknown, options?: unknown) => unknown;
}

/** Minimal host binding shape shared by the real and simulated Pi versions. */
function hostSession(sessionId: string | undefined, streamFn: unknown): Record<string, unknown> {
  return {
    agent: { streamFunction: streamFn },
    sessionManager: { getSessionId: () => sessionId },
  };
}

/** One resolved foreground request as the agent loop would build it. */
function resolvedOptions(): Record<string, unknown> {
  return {
    temperature: 0.35,
    maxTokens: 1234,
    samplingParams: { top_p: 0.8, top_k: 20 },
    reasoning: "medium",
    thinkingBudgets: { medium: 2048 },
    transport: "sse",
    cacheRetention: "long",
    // Everything below must never survive the guard.
    apiKey: "sk-secret-value",
    headers: { authorization: "Bearer sk-secret-value" },
    env: { OPENAI_API_KEY: "sk-secret-value" },
    signal: new AbortController().signal,
    onPayload: () => undefined,
  };
}

describe("resolved request options", () => {
  test("observes the resolved generation controls on the foreground request", () => {
    const owner = "resolved-owner-basic";
    const original = (_model: unknown, _context: unknown, options?: unknown) => ({ options });
    const session = hostSession(owner, original);

    expect(installLiveResolvedOptionsObserver(session)).toEqual({ installed: true });
    const out = (session.agent as FakeHost).streamFunction({}, {}, resolvedOptions()) as {
      options: Record<string, unknown>;
    };

    expect(out.options.temperature).toBe(0.35);
    const observed = readLiveResolvedOptions(owner);
    expect(observed?.temperature).toBe(0.35);
    expect(observed?.maxTokens).toBe(1234);
    expect(observed?.samplingParams).toEqual({ top_p: 0.8, top_k: 20 });
    expect(observed?.reasoning).toBe("medium");
    expect(observed?.thinkingBudgets).toEqual({ medium: 2048 });
    expect(observed?.transport).toBe("sse");
    expect(observed?.cacheRetention).toBe("long");
    clearLiveResolvedOptions(owner);
  });

  test("passes the original request through unchanged", () => {
    const owner = "resolved-owner-additive";
    const original = (_model: unknown, _context: unknown, options?: unknown) => ({ options });
    const session = hostSession(owner, original);
    installLiveResolvedOptionsObserver(session);

    // The wrapper is applied to the reference the host already holds, so the
    // agent keeps calling the same function it called before.
    expect((session.agent as FakeHost).streamFunction).not.toBe(original);
    const options = resolvedOptions();
    const out = (session.agent as FakeHost).streamFunction(
      { id: "m" },
      { messages: [] },
      options
    ) as {
      options: Record<string, unknown>;
    };
    // Same object, same values, no added keys, no removed keys.
    expect(out.options).toBe(options);
    expect(Object.keys(out.options).sort()).toEqual(Object.keys(options).sort());
    expect(Object.getOwnPropertySymbols(out.options)).toHaveLength(0);
    clearLiveResolvedOptions(owner);
  });

  test("keeps the observed request shape when the options are mutated later", () => {
    const owner = "resolved-owner-snapshot";
    const session = hostSession(owner, () => undefined);
    installLiveResolvedOptionsObserver(session);

    const options = {
      samplingParams: { top_p: 0.8, stop: ["a"] },
      thinkingBudgets: { medium: 2000 },
    };
    (session.agent as FakeHost).streamFunction({}, {}, options);
    // The foreground may reuse its resolved object for the next request; the
    // saved observation is a snapshot of what this request carried.
    options.samplingParams.top_p = 0.1;
    options.samplingParams.stop.push("b");
    options.thinkingBudgets.medium = 1;

    expect(readLiveResolvedOptions(owner)?.samplingParams).toEqual({ top_p: 0.8, stop: ["a"] });
    expect(readLiveResolvedOptions(owner)?.thinkingBudgets).toEqual({ medium: 2000 });
    clearLiveResolvedOptions(owner);
  });

  test("returns an observation copy that cannot change the stored snapshot", () => {
    const owner = "resolved-owner-copy";
    const session = hostSession(owner, () => undefined);
    installLiveResolvedOptionsObserver(session);

    (session.agent as FakeHost).streamFunction(
      {},
      {},
      {
        samplingParams: { top_p: 0.8 },
        thinkingBudgets: { medium: 2000 },
      }
    );
    const observed = readLiveResolvedOptions(owner) as {
      samplingParams: { top_p: number };
      thinkingBudgets: { medium: number };
      maxTokens?: number;
    };
    observed.samplingParams.top_p = 0.1;
    observed.thinkingBudgets.medium = 1;
    observed.maxTokens = 1;

    const reread = readLiveResolvedOptions(owner);
    expect(reread?.samplingParams).toEqual({ top_p: 0.8 });
    expect(reread?.thinkingBudgets).toEqual({ medium: 2000 });
    expect(reread?.maxTokens).toBeUndefined();
    clearLiveResolvedOptions(owner);
  });

  test("stores no credentials in the observation", () => {
    const owner = "resolved-owner-secrets";
    const session = hostSession(owner, () => undefined);
    installLiveResolvedOptionsObserver(session);

    (session.agent as FakeHost).streamFunction({}, {}, resolvedOptions());
    const observed = readLiveResolvedOptions(owner) ?? {};
    expect(Object.keys(observed)).not.toContain("apiKey");
    expect(Object.keys(observed)).not.toContain("headers");
    expect(Object.keys(observed)).not.toContain("env");
    expect(JSON.stringify(observed)).not.toContain("secret");
    clearLiveResolvedOptions(owner);
  });

  test("keeps the descriptor settings when the boundary is never observed", () => {
    // The Pi-upgrade case: no writable stream function to wrap.
    const owner = "resolved-owner-fallback";
    const session = hostSession(owner, undefined);
    expect(installLiveResolvedOptionsObserver(session)).toMatchObject({
      installed: false,
      reason: "agent stream function unavailable",
    });
    expect(readLiveResolvedOptions(owner)).toBeUndefined();

    const carried = resolvedControlOptions({
      temperature: 0.1,
      maxTokens: 512,
      apiKey: "sk-secret-value",
    });
    expect(carried).toEqual({ temperature: 0.1, maxTokens: 512 });
    expect(mergeResolvedControlOptions(carried, undefined)).toEqual(carried);
  });

  test("reports a missing binding hook without throwing", () => {
    // A host whose session class lost `bindExtensions` must not break install.
    class NoBindingHost {}
    expect(installLiveResolvedOptionsCapture(NoBindingHost)).toMatchObject({
      installed: false,
      reason: "AgentSession.prototype.bindExtensions unavailable",
    });
    // A host with no prototype at all (an import shape change) also degrades.
    expect(installLiveResolvedOptionsCapture({ prototype: null })).toMatchObject({
      installed: false,
      reason: "host AgentSession prototype unavailable",
    });
  });

  test("binds through the host binding hook and re-binds after a rebuild", async () => {
    const owner = "resolved-owner-bind";
    let streamFn: unknown = (_model: unknown, _context: unknown, options?: unknown) => ({
      options,
    });
    const boundRequests: unknown[] = [];
    class FakeSession {
      agent = {
        get streamFunction() {
          return streamFn;
        },
        set streamFunction(value: unknown) {
          streamFn = value;
        },
      };
      sessionManager = { getSessionId: () => owner };
      async bindExtensions(): Promise<string> {
        boundRequests.push("bound");
        return "bound";
      }
      _buildRuntime(): string {
        // A rebuild replaces the stream function, as the SDK does on reload.
        streamFn = (_model: unknown, _context: unknown, options?: unknown) => ({ options });
        return "rebuilt";
      }
    }
    expect(installLiveResolvedOptionsCapture(FakeSession)).toEqual({ installed: true });

    const bound = new FakeSession();
    await bound.bindExtensions();
    expect(boundRequests).toHaveLength(1);
    (bound.agent.streamFunction as (...args: unknown[]) => unknown)({}, {}, { temperature: 0.2 });
    expect(readLiveResolvedOptions(owner)?.temperature).toBe(0.2);

    bound._buildRuntime();
    (bound.agent.streamFunction as (...args: unknown[]) => unknown)({}, {}, { temperature: 0.6 });
    expect(readLiveResolvedOptions(owner)?.temperature).toBe(0.6);
    clearLiveResolvedOptions(owner);
  });
});

describe("cold restore of resolved options", () => {
  test("layers saved resolved controls over the descriptor-carried set", () => {
    const restored = savedResolvedOptions({
      stream_options: { cacheRetention: "long", maxTokens: 256, temperature: 0.1 },
      resolved_stream_options: { temperature: 0.9, samplingParams: { top_p: 0.5 } },
    });
    expect(restored).toEqual({
      cacheRetention: "long",
      maxTokens: 256,
      temperature: 0.9,
      samplingParams: { top_p: 0.5 },
    });
  });

  test("restores today's descriptor settings from a legacy descriptor", () => {
    // No resolved block: the cold path keeps exactly what it restored before.
    expect(savedResolvedOptions({ stream_options: { maxTokens: 512 } })).toEqual({
      maxTokens: 512,
    });
    expect(savedResolvedOptions({})).toBeUndefined();
    expect(savedResolvedOptions(undefined)).toBeUndefined();
  });

  test("drops non-JSON-safe and unknown saved values", () => {
    const restored = savedResolvedOptions({
      resolved_stream_options: {
        temperature: Number.NaN,
        maxTokens: 256,
        apiKey: "sk-secret-value",
      },
    });
    expect(restored).toEqual({ maxTokens: 256 });
  });
});

describe("native host boundary", () => {
  test("observes a real AgentSession binding without touching the request", async () => {
    // The production seam: `installLiveResolvedOptionsCapture()` patches the
    // real `AgentSession` prototype, and the patched method then observes a
    // bound agent's resolved options while the request passes through unchanged.
    const { AgentSession } = await import("@earendil-works/pi-coding-agent");
    const owner = `resolved-owner-native-${Date.now()}`;
    const original = (_model: unknown, _context: unknown, options?: unknown) => ({ options });
    const agent: { streamFunction: unknown } = { streamFunction: original };
    const session = { agent, sessionManager: { getSessionId: () => owner } };
    const prototype = AgentSession.prototype as unknown as {
      bindExtensions: (this: unknown, options: unknown) => Promise<unknown>;
    };

    expect(installLiveResolvedOptionsCapture(AgentSession)).toEqual({ installed: true });
    try {
      await prototype.bindExtensions.call(session, { mode: "print" });
    } catch {
      // The fake session has no real runtime; the wrapper runs before it fails.
    }

    expect(agent.streamFunction).not.toBe(original);
    const options = { temperature: 0.42, maxTokens: 777, apiKey: "sk-secret-value" };
    const out = (agent.streamFunction as (...args: unknown[]) => { options: unknown })(
      {},
      {},
      options
    );
    expect(out.options).toBe(options);
    expect(readLiveResolvedOptions(owner)).toEqual({ temperature: 0.42, maxTokens: 777 });
    clearLiveResolvedOptions(owner);
  });
});
