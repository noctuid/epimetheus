/**
 * Native full-root prepared-body E2E.
 *
 * Composes the real `AgentSessionRuntime` with the live-extraction runtime, a
 * real SDK Responses-API serializer, and a scripted offline transport. A late
 * `before_provider_request` replacement is captured into the private sidecar at
 * settlement, then `processLiveQueue` replays the exact prefix across several
 * memory-tool rounds through the actual serializer, commits the dispatcher
 * result, and keeps the saved sidecar.
 *
 * Scope: the provider boundary is a `createProvider` stream whose request body
 * is built by the SDK's exported `convertResponsesMessages`; the network is
 * never touched and no production transform/filter is reimplemented. It proves
 * wiring and serialization, not cache-hit accounting.
 */

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AssistantMessage,
  AssistantMessageEventStream,
  JsonObject,
  Model,
  ProviderStreams,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import { createProvider } from "@earendil-works/pi-ai";
import { convertResponsesMessages } from "@earendil-works/pi-ai/api/openai-responses-shared";
import type {
  AgentSession,
  AgentSessionRuntime,
  CreateAgentSessionRuntimeFactory,
  ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import {
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { HindsightClientWrapper } from "../../src/client";
import type { HindsightConfig } from "../../src/config";
import { LIVE_EXTRACTION_METHOD } from "../../src/live-extraction/descriptor";
import {
  livePreparedSnapshotPath,
  readLivePreparedSnapshot,
} from "../../src/live-extraction/prepared-snapshots";
import { getActiveLiveRuntime, registerLiveExtraction } from "../../src/live-extraction/runtime";
import {
  loadLiveQueue,
  readLiveDescriptor,
  readLiveSnapshot,
  resolveLiveExtractionId,
} from "../../src/live-extraction/store";
import { markStartupReady, resetRuntimeState } from "../../src/runtime-state";
import { setupTempAgentDir, testConfig } from "../fixtures";

const agentDir = setupTempAgentDir("live-prepared-e2e");
const scratch = mkdtempSync(join(tmpdir(), "live-prepared-e2e-"));

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

beforeEach(() => {
  resetRuntimeState();
  markStartupReady();
});

/* ------------------------------------------------------------------ */
/* offline native provider                                             */
/* ------------------------------------------------------------------ */

const PROVIDER_ID = "epimetheus-e2e";
const MODEL_ID = "epimetheus-e2e-model";

const MODEL: Model<"openai-responses"> = {
  id: MODEL_ID,
  name: "Epimetheus E2E",
  api: "openai-responses",
  provider: PROVIDER_ID,
  baseUrl: "http://localhost:0/v1",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 4096,
  compat: {
    supportsMidConvoSystemMessages: true,
    supportsMidConvoToolAdditions: true,
    supportsAdditionalTools: true,
  } as Model<"openai-responses">["compat"],
};

interface ProviderScript {
  /** Every serialized provider-facing body, in request order. */
  bodies: Array<Record<string, unknown>>;
  /** Scripted assistant replies; the first is the foreground run. */
  responses: AssistantMessage[];
  /** Blocks the first auxiliary request until released, so the sidecar is observable. */
  firstAuxGate?: Promise<void>;
}

function assistantMessage(
  content: AssistantMessage["content"],
  stopReason: AssistantMessage["stopReason"] = "stop"
): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: MODEL.api,
    provider: MODEL.provider,
    model: MODEL.id,
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: Date.now(),
  };
}

function toolCall(id: string, name: string, args: JsonObject) {
  return { type: "toolCall" as const, id, name, arguments: args };
}

/** A `streamSimple` surface that serializes, runs `onPayload`, and scripts a reply. */
function scriptedProvider(script: ProviderScript): ProviderStreams {
  let index = 0;
  return {
    stream: () => {
      throw new Error("stream is not used by this test");
    },
    streamSimple: (model, transcript, options) => {
      let message: AssistantMessage | undefined;
      const source = {
        // biome-ignore lint/correctness/useYield: the scripted stream carries its reply via result()
        async *[Symbol.asyncIterator]() {
          const input = convertResponsesMessages(
            model,
            transcript as TranscriptContext,
            new Set([model.provider]),
            {
              includeSystemPrompt: true,
              supportsMidConvoSystemMessages: true,
              supportsAdditionalTools: true,
              supportsToolSearch: false,
              toolOptions: { supportsStrictMode: false, supportsOpenAIGrammarTools: false },
            }
          );
          const params: Record<string, unknown> = { model: model.id, input, stream: true };
          let merged = params;
          if (typeof options?.onPayload === "function") {
            const result = await options.onPayload(params, model);
            if (result !== undefined && result !== null) merged = result as Record<string, unknown>;
          }
          script.bodies.push(merged);
          if (script.bodies.length === 2 && script.firstAuxGate) await script.firstAuxGate;
          message = script.responses[index];
          index += 1;
          if (!message) throw new Error("no more scripted responses");
        },
        async result() {
          if (!message) throw new Error("stream did not run");
          return message;
        },
      };
      return source as unknown as AssistantMessageEventStream;
    },
  };
}

/* ------------------------------------------------------------------ */
/* real runtime composition                                            */
/* ------------------------------------------------------------------ */

const liveFactory: ExtensionFactory = (pi) => {
  resetRuntimeState();
  markStartupReady();
  registerLiveExtraction({
    pi,
    config: {
      ...testConfig,
      defaultExtractionMethod: "main-agent-live",
      retainContent: { assistant: ["text"], user: ["text"], toolResult: [] },
    } satisfies HindsightConfig,
    client: {
      getBankExtractionInputs: async () => ({
        success: true,
        inputs: { retainMission: "Remember durable facts.", entityLabels: [] },
      }),
    } as unknown as HindsightClientWrapper,
    isReady: () => true,
  });
};

/** Injects a marker into the payload after all foreground request hooks run. */
const lateReplacementFactory: ExtensionFactory = (pi) => {
  pi.on("before_provider_request", (event) => {
    const payload = event.payload as Record<string, unknown>;
    return { ...structuredClone(payload), e2e_late_marker: "AFTER-ALL-HANDLERS" };
  });
};

interface E2EHarness {
  runtime: AgentSessionRuntime;
  session: AgentSession;
  manager: SessionManager;
  script: ProviderScript;
  errors: string[];
  dispose(): Promise<void>;
}

async function createE2EHarness(script: ProviderScript): Promise<E2EHarness> {
  const root = mkdtempSync(join(scratch, "run-"));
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
  modelRuntime.registerNativeProvider(
    createProvider({
      id: PROVIDER_ID,
      name: "Epimetheus E2E",
      baseUrl: MODEL.baseUrl,
      auth: {
        apiKey: {
          name: "Epimetheus E2E key",
          resolve: async () => ({ auth: { apiKey: "test-key" }, source: "test" }),
        },
      },
      models: [MODEL],
      api: scriptedProvider(script),
    })
  );

  const settings = SettingsManager.inMemory({
    compaction: { enabled: false, reserveTokens: 16_384, keepRecentTokens: 20_000 },
    retry: { enabled: false },
    cacheWarming: "off",
  });
  const factories: ExtensionFactory[] = [liveFactory, lateReplacementFactory];
  const errors: string[] = [];

  const createRuntime: CreateAgentSessionRuntimeFactory = async ({
    cwd: targetCwd,
    sessionManager,
  }) => {
    const services = await createAgentSessionServices({
      cwd: targetCwd,
      agentDir,
      settingsManager: settings,
      modelRuntime,
      resourceLoaderOptions: {
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        extensionFactories: factories,
      },
    });
    const created = await createAgentSessionFromServices({
      services,
      sessionManager,
      model: MODEL,
      thinkingLevel: "off",
      noTools: "builtin",
    });
    return { ...created, services, diagnostics: services.diagnostics };
  };

  const manager = SessionManager.create(cwd, sessionDir);
  manager.appendCustomEntry("hindsight-meta", {
    retained: true,
    extractionMethod: LIVE_EXTRACTION_METHOD,
  });
  manager.appendMessage({
    role: "user",
    content: [{ type: "text", text: "seed" }],
    timestamp: 1,
  });

  const runtime = await createAgentSessionRuntime(createRuntime, {
    cwd,
    agentDir,
    sessionManager: manager,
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
    runtime,
    get session() {
      return runtime.session;
    },
    manager,
    script,
    errors,
    async dispose() {
      getActiveLiveRuntime()?.dispose();
      await runtime.dispose();
    },
  };
}

function upsertArgs(text: string) {
  return {
    memories: [
      {
        what: text,
        fact_type: "world",
        context: "e2e context",
        source_refs: [{ content_index: 0 }],
        start: null,
        end: null,
        entities: [],
        causal_relations: [],
      },
    ],
  };
}

async function waitForComplete(sessionId: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const block = loadLiveQueue(sessionId).blocks[0];
    if (block?.status === "complete") return;
    if (block?.status === "failed" || block?.status === "blocked") {
      throw new Error(`live block ${block.block_id} ended ${block.status}: ${block.error ?? ""}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timed out waiting for the live block to settle");
}

async function waitForBodyCount(
  script: ProviderScript,
  count: number,
  timeoutMs = 10_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (script.bodies.length >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${count} provider bodies`);
}

function inputItems(body: Record<string, unknown>): Array<Record<string, unknown>> {
  const input = body.input;
  if (!Array.isArray(input)) throw new Error("expected an input array");
  return input as Array<Record<string, unknown>>;
}

describe("native full-root prepared-body E2E", () => {
  test("captures the late-replaced prefix, replays it across memory rounds, commits, and keeps the sidecar", async () => {
    const script: ProviderScript = {
      bodies: [],
      responses: [
        // Foreground run: a plain final answer that becomes the settled leaf.
        // The response labels deliberately differ from the request model; the
        // settlement match is timestamp/content only.
        (() => {
          const message = assistantMessage(
            [{ type: "text", text: "foreground final answer" }],
            "stop"
          );
          message.api = "reported-api";
          message.provider = "reported-provider";
          message.model = "reported-model";
          return message;
        })(),
        // Auxiliary rounds, in order.
        assistantMessage(
          [{ type: "text", text: JSON.stringify({ ops: [{ op: "find", from_run: "last" }] }) }],
          "stop"
        ),
        assistantMessage(
          [
            {
              type: "text",
              text: JSON.stringify({ ops: [{ op: "upsert", ...upsertArgs("E2E memory") }] }),
            },
            toolCall("c3", "read", { path: "/etc/passwd" }),
          ],
          "toolUse"
        ),
        assistantMessage(
          [{ type: "text", text: JSON.stringify({ ops: [{ op: "finalize" }] }) }],
          "stop"
        ),
      ],
    };
    let releaseGate: (() => void) | undefined;
    script.firstAuxGate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const harness = await createE2EHarness(script);
    try {
      await harness.session.prompt("Remember this exact run.");
      const sessionId = harness.manager.getSessionId();
      // The background pass is blocked on the first auxiliary request, so the
      // sidecar written at settlement is still on disk.
      await waitForBodyCount(script, 2);
      expect(harness.errors).toEqual([]);

      // 1. Foreground body carries the late replacement and is the sidecar.
      const main = script.bodies[0] as Record<string, unknown>;
      expect(main.e2e_late_marker).toBe("AFTER-ALL-HANDLERS");
      const descriptor = readLiveDescriptor(
        sessionId,
        loadLiveQueue(sessionId).blocks[0]?.block_id as string
      );
      expect(descriptor.prepared_snapshot).toBe(true);
      const extractionId = resolveLiveExtractionId(sessionId) as string;
      const sidecar = livePreparedSnapshotPath(sessionId, extractionId, descriptor.block_id);
      expect(existsSync(sidecar)).toBe(true);
      const persisted = JSON.parse(readFileSync(sidecar, "utf8")) as Record<string, unknown>;
      expect(persisted.payload).toEqual(main);
      expect(readLivePreparedSnapshot(descriptor).snapshot?.payload).toEqual(main);

      releaseGate?.();
      await waitForComplete(sessionId);

      // 2. The aux rounds were serialized and replayed in order.
      expect(script.bodies.length).toBe(4);
      const mainInput = inputItems(main);
      const firstAux = script.bodies[1] as Record<string, unknown>;
      const firstAuxInput = inputItems(firstAux);
      // Exact captured prefix, then only the appended tail.
      expect(firstAuxInput.slice(0, mainInput.length)).toEqual(mainInput);
      expect(firstAuxInput.length).toBeGreaterThan(mainInput.length);
      expect(firstAux.e2e_late_marker).toBe("AFTER-ALL-HANDLERS");
      const firstAuxJson = JSON.stringify(firstAuxInput);
      expect(firstAuxJson).toContain("hindsight_find_memories");
      expect(firstAuxJson).toContain("hindsight_upsert_memories");
      expect(firstAuxJson).toContain("hindsight_finalize_turn");
      const appended = firstAuxInput.slice(mainInput.length);
      // The tail is the settled final assistant plus the extraction instruction:
      // policy, batch protocol, and schemas as text. No declarations are appended.
      expect(appended.some((item) => item.type === "additional_tools")).toBe(false);
      const appendedJson = JSON.stringify(appended);
      expect(appendedJson).toContain("Reply with ordinary text containing exactly one JSON batch");
      expect(appendedJson).toContain("hindsight_upsert_memories");
      expect(appendedJson).toContain("hindsight_finalize_turn");

      // 3. The stray inherited tool call was ignored, not executed.
      const finalizeRound = JSON.stringify(script.bodies[3]);
      expect(finalizeRound).toContain("1 tool call(s) ignored");
      expect(finalizeRound).toContain("memory operations must be JSON batch ops");

      // 4. Commit used the real dispatcher result and kept the saved sidecar.
      const snapshot = readLiveSnapshot(sessionId);
      expect(snapshot?.memories.map((memory) => memory.what)).toEqual(["E2E memory"]);
      expect(loadLiveQueue(sessionId).blocks[0]?.status).toBe("complete");
      expect(existsSync(sidecar)).toBe(true);
      expect(readLivePreparedSnapshot(descriptor)).toBeDefined();
    } finally {
      releaseGate?.();
      await harness.dispose();
    }
  }, 40_000);
});
