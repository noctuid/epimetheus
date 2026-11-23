/* oxlint-disable eslint/max-lines, eslint/max-lines-per-function -- one cohesive native-loader suite */
/**
 * Native loader and coexistence regressions for prepared capture.
 *
 * Builds a real `AgentSessionRuntime` with the production SDK. The late-disk
 * regression writes the capture extension to disk and adds it only after the
 * session is already created and bound, then calls `session.reload()`. That is
 * the ordering a CLI/jiti late load produces: the extension installs during
 * `_resourceLoader.reload()`, and only the private `_buildRuntime` hook can
 * re-instrument the running agent. Preloaded inline factories would hide the gap
 * because `bindExtensions` would already be patched at creation.
 *
 * The generic pass-through test is only a harness: a thin third-party wrapper
 * that calls the callback exactly once with the same receiver. It proves
 * Hindsight composes with an independent stream wrapper and keeps working
 * offline; no external extension checkout is involved.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type FauxResponseStep, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import type {
  AgentSessionRuntime,
  CreateAgentSessionRuntimeFactory,
  ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import {
  AgentSession,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
  getLivePreparedCaptureStatus,
  installLivePreparedCapture,
  setLivePreparedCaptureEnabled,
  takeLivePreparedPrefix,
} from "../../src/live-extraction/prepared-capture";
import { setupTempAgentDir } from "../fixtures";

const agentDir = setupTempAgentDir("live-prepared-capture-loader");
const scratch = mkdtempSync(join(tmpdir(), "live-prepared-loader-ext-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const TEST_TIMEOUT = 40_000;
const CAPTURE_MODULE = fileURLToPath(
  new URL("../../src/live-extraction/prepared-capture.ts", import.meta.url)
);

/** Step that drives the real provider onPayload hook like a provider would. */
function preparedStep(text: string): FauxResponseStep {
  return async (context, options, _state, model) => {
    const original = { messages: structuredClone(context.messages) };
    await options?.onPayload?.(original, model);
    return fauxAssistantMessage(text);
  };
}

/** Disk extension: installs capture on load and marks the final payload. */
function writeCaptureExtension(): string {
  const path = join(scratch, "late-capture-extension.ts");
  writeFileSync(
    path,
    [
      `import { installLivePreparedCapture } from ${JSON.stringify(CAPTURE_MODULE)};`,
      "export default function (pi) {",
      "  installLivePreparedCapture();",
      '  pi.on("before_provider_request", (event) => {',
      "    const original = event.payload;",
      '    return { ...structuredClone(original), loader_test_marker: "DISK-LOADED" };',
      "  });",
      "}",
      "",
    ].join("\n"),
    "utf8"
  );
  return path;
}

interface LoaderHarness {
  readonly session: AgentSession;
  readonly extensionPaths: string[];
  readonly errors: string[];
  setResponses(steps: FauxResponseStep[]): void;
  dispose(): Promise<void>;
}

/** Minimal native harness that supports mutating disk extension paths. */
async function createLoaderHarness(
  extensionPaths: string[],
  factories: ExtensionFactory[] = []
): Promise<LoaderHarness> {
  const root = mkdtempSync(join(tmpdir(), "live-prepared-loader-"));
  const cwd = join(root, "cwd");
  const sessionDir = join(root, "sessions");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(sessionDir, { recursive: true });

  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
    allowModelNetwork: false,
  });
  const providerId = `live-prepared-loader-${Date.now()}`;
  const faux = fauxProvider({
    provider: providerId,
    models: [{ id: `${providerId}-model`, contextWindow: 100_000, maxTokens: 8192 }],
  });
  modelRuntime.registerNativeProvider(faux.provider);

  const settings = SettingsManager.inMemory({
    compaction: { enabled: false, reserveTokens: 16_384, keepRecentTokens: 20_000 },
    retry: { enabled: false },
    cacheWarming: "off",
  });

  const errors: string[] = [];
  const loadServices = async (targetCwd: string) => {
    const services = await createAgentSessionServices({
      cwd: targetCwd,
      agentDir,
      settingsManager: settings,
      modelRuntime,
      resourceLoaderOptions: {
        noExtensions: true,
        // Same array reference: a push before reload is picked up by the loader.
        additionalExtensionPaths: extensionPaths,
        extensionFactories: factories,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
      },
    });
    const loadErrors = services.resourceLoader.getExtensions().errors;
    if (loadErrors.length > 0) {
      throw new Error(`late extension load errors: ${JSON.stringify(loadErrors)}`);
    }
    return services;
  };

  const createRuntime: CreateAgentSessionRuntimeFactory = async ({
    cwd: targetCwd,
    sessionManager,
  }) => {
    const services = await loadServices(targetCwd);
    const created = await createAgentSessionFromServices({
      services,
      sessionManager,
      model: faux.getModel(),
      thinkingLevel: "off",
      noTools: "builtin",
    });
    return { ...created, services, diagnostics: services.diagnostics };
  };

  const runtime: AgentSessionRuntime = await createAgentSessionRuntime(createRuntime, {
    cwd,
    agentDir,
    sessionManager: SessionManager.create(cwd, sessionDir),
    sessionStartEvent: { type: "session_start", reason: "startup" },
  });

  const bind = async (session: AgentSession): Promise<void> => {
    await session.bindExtensions({
      mode: "print",
      commandContextActions: {
        waitForIdle: () => session.waitForIdle(),
        newSession: (opts) => runtime.newSession(opts),
        fork: (entryId, opts) => runtime.fork(entryId, { ...opts }),
        navigateTree: async () => ({ cancelled: false }),
        switchSession: (sessionPath, opts) => runtime.switchSession(sessionPath, opts),
        reload: async () => {},
      },
      onError: (error) => {
        errors.push(error instanceof Error ? error.message : String(error));
      },
    });
  };
  await bind(runtime.session);
  runtime.setRebindSession(bind);

  return {
    get session() {
      return runtime.session;
    },
    extensionPaths,
    errors,
    setResponses: (steps) => faux.setResponses(steps),
    async dispose() {
      await runtime.dispose();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

describe("native late disk loader", () => {
  test(
    "a late-loaded extension instruments the running session via reload",
    async () => {
      const extensionPaths: string[] = [];
      const harness = await createLoaderHarness(extensionPaths);
      try {
        const owner = harness.session.sessionManager.getSessionId();
        if (!owner) throw new Error("expected a session id");
        setLivePreparedCaptureEnabled(owner, true);
        // No capture extension has been loaded yet, so the session is not bound.
        expect(getLivePreparedCaptureStatus(owner)).toEqual({
          available: false,
          reason: "prepared capture not bound",
        });

        extensionPaths.push(writeCaptureExtension());
        await harness.session.reload();
        expect(harness.errors).toEqual([]);
        expect(getLivePreparedCaptureStatus(owner)).toEqual({ available: true });

        harness.setResponses([preparedStep("late loaded answer")]);
        await harness.session.prompt("remember this late-loaded run");

        const snapshot = takeLivePreparedPrefix(owner);
        expect(snapshot?.sourceSessionId).toBe(owner);
        expect(snapshot?.sessionId).toBe(owner);
        expect(snapshot?.payload.loader_test_marker).toBe("DISK-LOADED");
        expect(snapshot?.finalAssistant?.role).toBe("assistant");
        expect(takeLivePreparedPrefix(owner)).toBeUndefined();
      } finally {
        await harness.dispose();
      }
    },
    TEST_TIMEOUT
  );
});

/* ------------------------------------------------------------------ */
/* generic pass-through third-party wrapper (harness only)             */
/* ------------------------------------------------------------------ */

type PassOnPayload = (this: unknown, payload: unknown, model: unknown) => unknown;

interface PassSession {
  agent?: {
    streamFunction?: (
      this: unknown,
      model: unknown,
      context: unknown,
      options?: { onPayload?: PassOnPayload; [key: string]: unknown }
    ) => unknown;
  };
  bindExtensions?: (this: PassSession, ...args: unknown[]) => Promise<unknown>;
}

interface PassBrokerState {
  patched: WeakSet<object>;
  calls: number;
  receivers: unknown[];
  lastOptions?: unknown;
}

const PASS_BROKER_KEY = Symbol.for("test:generic-pass-through:broker");

function passBroker(): PassBrokerState {
  const store = globalThis as Record<PropertyKey, unknown>;
  const existing = store[PASS_BROKER_KEY] as PassBrokerState | undefined;
  if (existing) return existing;
  const created: PassBrokerState = { patched: new WeakSet(), calls: 0, receivers: [] };
  store[PASS_BROKER_KEY] = created;
  return created;
}

/**
 * Thin third-party harness: wraps the stream callback once, preserves the
 * receiver, and returns the original result unchanged. It implements no capture,
 * filtering, or warming behavior.
 */
function installGenericPassThrough(hostCtor: unknown): void {
  const broker = passBroker();
  const prototype = (hostCtor as { prototype?: PassSession } | undefined)?.prototype;
  if (!prototype || broker.patched.has(prototype)) return;
  const originalBind = prototype.bindExtensions;
  if (typeof originalBind !== "function") return;
  prototype.bindExtensions = async function (this: PassSession, ...args: unknown[]): Promise<void> {
    const agent = this.agent;
    const streamFn = agent?.streamFunction;
    if (agent && typeof streamFn === "function") {
      agent.streamFunction = (model, context, options) => {
        const onPayload = options?.onPayload;
        if (typeof onPayload !== "function") {
          return streamFn.call(agent, model, context, options);
        }
        const wrapped: PassOnPayload = async function (this: unknown, payload, payloadModel) {
          broker.calls += 1;
          broker.receivers.push(this);
          return onPayload.call(this, payload, payloadModel);
        };
        const next = { ...options, onPayload: wrapped };
        broker.lastOptions = next;
        return streamFn.call(agent, model, context, next);
      };
    }
    await (originalBind as (...a: unknown[]) => Promise<unknown>).apply(this, args);
  };
  broker.patched.add(prototype);
}

describe("generic third-party stream wrapper", () => {
  test(
    "Hindsight composes with a pass-through wrapper that calls the callback once",
    async () => {
      installGenericPassThrough(AgentSession);
      installLivePreparedCapture(AgentSession);

      const harness = await createLoaderHarness([]);
      try {
        const owner = harness.session.sessionManager.getSessionId();
        if (!owner) throw new Error("expected a session id");
        setLivePreparedCaptureEnabled(owner, true);

        harness.setResponses([preparedStep("composed answer")]);
        await harness.session.prompt("remember this composed run");

        const snapshot = takeLivePreparedPrefix(owner);
        expect(snapshot?.finalAssistant?.role).toBe("assistant");
        expect(passBroker().calls).toBe(1);
        // The pass-through called the original with the options receiver it forwarded.
        expect(passBroker().receivers[0]).toBe(passBroker().lastOptions);
      } finally {
        await harness.dispose();
      }
    },
    TEST_TIMEOUT
  );
});

/* ------------------------------------------------------------------ */
/* bind-failure attribution                                            */
/* ------------------------------------------------------------------ */

describe("binding failure attribution", () => {
  test("a throwing agent getter degrades the physical owner, not the install", async () => {
    // A fake host seam exercising the production Hindsight wrapper. The agent
    // getter throws during instrumentation, so the patched bindExtensions must
    // attribute a content-free reason to this owner.
    class ThrowOnAgent {
      sessionManager = { getSessionId: () => "throw-owner" };
      get agent(): never {
        throw new TypeError("secret payload detail");
      }
      async bindExtensions(): Promise<void> {}
    }
    const installed = installLivePreparedCapture(ThrowOnAgent);
    expect(installed.installed).toBe(true);
    const session = new ThrowOnAgent();
    setLivePreparedCaptureEnabled("throw-owner", true);
    await session.bindExtensions();
    expect(getLivePreparedCaptureStatus("throw-owner")).toEqual({
      available: false,
      reason: "TypeError",
    });
  });
});
