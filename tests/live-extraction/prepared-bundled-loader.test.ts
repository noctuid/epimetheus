/* oxlint-disable eslint/max-lines, eslint/max-lines-per-function -- one cohesive bundled-loader suite */
/**
 * Production bundled-SDK loader proof for prepared capture.
 *
 * The installed CLI (`/usr/bin/pi`) runs the *bundled* SDK
 * (`dist/bundle/index.js`), whose `AgentSession` is a different class from the
 * unbundled `dist/index.js` one. The bundled extension loader maps extension
 * imports through embedded `VIRTUAL_MODULES` rather than filesystem aliases, so
 * only an extension loaded by the bundled loader patches the bundled
 * `AgentSession.prototype`. This file imports every host session/service/model
 * value from the absolute bundle path and loads actual disk extensions through
 * the bundled loader after the session is already bound, then reloads.
 *
 * It covers, in order of strength: a Hindsight capture probe; two late disk
 * capture probes; and finally this repo's `src/index.ts` paired with an inline
 * marker probe in both load orders, with a local `Bun.serve` stub for Hindsight
 * health/version/bank-config reads. The root test never calls
 * `installLivePreparedCapture` itself, so it fails if the root does not register
 * capture, and it asserts Hindsight's durable `prepared_snapshot` sidecar carries
 * the post-handler marker. Every fixture is constructed here.
 *
 * Gated by `RUN_BUNDLED_LOADER=1`: the installed bundle lives outside this
 * repository, so this is an optional local proof, never a CI dependency.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  getLivePreparedCaptureStatus,
  setLivePreparedCaptureEnabled,
  takeLivePreparedPrefix,
} from "../../src/live-extraction/prepared-capture";
import { readLivePreparedSnapshot } from "../../src/live-extraction/prepared-snapshots";
import { loadLiveQueue, readLiveDescriptor } from "../../src/live-extraction/store";
import { setupTempAgentDir } from "../fixtures";

const BUNDLE = "/usr/lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/index.js";
const HINDSIGHT_INDEX = fileURLToPath(new URL("../../src/index.ts", import.meta.url));
const HINDSIGHT_CAPTURE = fileURLToPath(
  new URL("../../src/live-extraction/prepared-capture.ts", import.meta.url)
);

const agentDir = setupTempAgentDir("live-prepared-bundled-loader");
const scratch = mkdtempSync(join(tmpdir(), "live-prepared-bundled-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const AVAILABLE = process.env.RUN_BUNDLED_LOADER === "1" && existsSync(BUNDLE);
const TEST_TIMEOUT = 60_000;

/* eslint-disable @typescript-eslint/no-explicit-any -- bundled module is untyped here */

interface BundledHarness {
  readonly runtime: any;
  readonly faux: any;
  readonly errors: string[];
  dispose(): Promise<void>;
}

async function loadBundle(): Promise<any> {
  return await import(BUNDLE);
}

/** The bundled loader's virtual pi-ai entry, so provider values match the host. */
async function bundledPiAi(): Promise<any> {
  const chunksDir = join(dirname(BUNDLE), "chunks");
  const file = readdirSync(chunksDir).find(
    (name) => name.startsWith("virtual-modules-") && name.endsWith(".js")
  );
  if (!file) throw new Error("bundled virtual-modules chunk missing");
  const virtual = await import(join(chunksDir, file));
  return virtual.VIRTUAL_MODULES["@earendil-works/pi-ai"];
}

/** Disk probe: installs Hindsight capture and marks the final payload. */
function writeCaptureProbe(
  marker = "BUNDLED-AFTER-HANDLERS",
  name = "bundled-hindsight-probe"
): string {
  const path = join(scratch, `${name}.ts`);
  writeFileSync(
    path,
    [
      `import { installLivePreparedCapture } from ${JSON.stringify(HINDSIGHT_CAPTURE)};`,
      "export default function (pi) {",
      "  installLivePreparedCapture();",
      '  pi.on("before_provider_request", (event) => {',
      "    globalThis.__bundledHandlerCalls = (globalThis.__bundledHandlerCalls ?? 0) + 1;",
      "    const original = event.payload;",
      `    return { ...structuredClone(original), bundled_marker: ${JSON.stringify(marker)} };`,
      "  });",
      "}",
      "",
    ].join("\n"),
    "utf8"
  );
  return path;
}

function resetHandlerCalls(): void {
  (globalThis as any).__bundledHandlerCalls = 0;
}

function handlerCalls(): number {
  return (globalThis as any).__bundledHandlerCalls ?? 0;
}

/** Marker-only disk probe: never installs capture, so a root registration failure shows. */
function writeMarkerProbe(): string {
  const path = join(scratch, "bundled-marker-probe.ts");
  writeFileSync(
    path,
    [
      "export default function (pi) {",
      '  pi.on("before_provider_request", (event) => {',
      "    globalThis.__bundledHandlerCalls = (globalThis.__bundledHandlerCalls ?? 0) + 1;",
      "    const original = event.payload;",
      '    return { ...structuredClone(original), bundled_marker: "BUNDLED-AFTER-HANDLERS" };',
      "  });",
      "}",
      "",
    ].join("\n"),
    "utf8"
  );
  return path;
}

interface HindsightMock {
  url: string;
  requests: { method: string; path: string }[];
  stop(): void;
}

/** Local HTTP stub for Hindsight health/version/bank-config reads. No external network. */
function startHindsightMock(): HindsightMock {
  const requests: { method: string; path: string }[] = [];
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      requests.push({ method: request.method, path: url.pathname });
      if (url.pathname === "/health") return Response.json({ status: "ok" });
      if (url.pathname === "/version") return Response.json({ api_version: "0.9.0" });
      if (url.pathname.includes("/banks/") && url.pathname.endsWith("/config")) {
        return Response.json({
          bank_id: "test-bank",
          config: {
            retain_mission: "Remember durable facts.",
            entity_labels: [{ key: "topic", type: "text" }],
          },
          overrides: {},
        });
      }
      // Any other endpoint (retain/consolidate/etc.) is accepted without mutation.
      return Response.json({});
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, requests, stop: () => server.stop(true) };
}

function writeHindsightConfig(apiUrl: string): void {
  const dir = join(agentDir, "epimetheus");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "config.jsonc"),
    `${JSON.stringify({
      enabled: true,
      apiUrl,
      apiKey: "test-key",
      bankId: "test-bank",
      defaultExtractionMethod: "main-agent-live",
      autoRecallEnabled: false,
      autoRetainEnabled: false,
      autoFlushPendingOn: [],
      autoFlushSessionOn: [],
      observationScopes: [["{session}"]],
    })}\n`,
    "utf8"
  );
}

/** Pre-seed a live-eligible session so the full root enables capture on reload. */
function seedLiveSession(bundle: any): any {
  const root = mkdtempSync(join(tmpdir(), "bundled-seed-"));
  const cwd = join(root, "cwd");
  const sessionDir = join(root, "sessions");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(sessionDir, { recursive: true });
  const manager = bundle.SessionManager.create(cwd, sessionDir);
  manager.appendCustomEntry("hindsight-meta", {
    retained: true,
    extractionMethod: "main-agent-live",
  });
  return manager;
}

async function createBundledHarness(
  bundle: any,
  piAi: any,
  extensionPaths: string[],
  factories: any[] = [],
  sessionManager?: any
): Promise<BundledHarness> {
  const root = mkdtempSync(join(tmpdir(), "live-prepared-bundled-root-"));
  const cwd = join(root, "cwd");
  const sessionDir = join(root, "sessions");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(sessionDir, { recursive: true });

  const modelRuntime = await bundle.ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
    allowModelNetwork: false,
  });
  const providerId = `bundled-probe-${Date.now()}`;
  const faux = piAi.fauxProvider({
    provider: providerId,
    models: [{ id: `${providerId}-model`, contextWindow: 100_000, maxTokens: 8192 }],
  });
  modelRuntime.registerNativeProvider(faux.provider);

  const settings = bundle.SettingsManager.inMemory({
    compaction: { enabled: false, reserveTokens: 16_384, keepRecentTokens: 20_000 },
    retry: { enabled: false },
    cacheWarming: "off",
  });

  const errors: string[] = [];
  const createRuntime = async ({ cwd: targetCwd, sessionManager }: any) => {
    const services = await bundle.createAgentSessionServices({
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
    const created = await bundle.createAgentSessionFromServices({
      services,
      sessionManager,
      model: faux.getModel(),
      thinkingLevel: "off",
      noTools: "builtin",
    });
    return { ...created, services, diagnostics: services.diagnostics };
  };

  const runtime = await bundle.createAgentSessionRuntime(createRuntime, {
    cwd,
    agentDir,
    sessionManager: sessionManager ?? bundle.SessionManager.create(cwd, sessionDir),
    sessionStartEvent: { type: "session_start", reason: "startup" },
  });

  const bind = async (session: any): Promise<void> => {
    await session.bindExtensions({
      mode: "print",
      commandContextActions: {
        waitForIdle: () => session.waitForIdle(),
        newSession: (opts: any) => runtime.newSession(opts),
        fork: (entryId: any, opts: any) => runtime.fork(entryId, { ...opts }),
        navigateTree: async () => ({ cancelled: false }),
        switchSession: (sessionPath: any, opts: any) => runtime.switchSession(sessionPath, opts),
        reload: async () => {},
      },
      onError: (error: any) => {
        errors.push(error instanceof Error ? error.message : String(error));
      },
    });
  };
  await bind(runtime.session);
  runtime.setRebindSession(bind);

  return {
    runtime,
    faux,
    errors,
    async dispose() {
      await runtime.dispose();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/** Drive the real provider payload hook the way a provider does. */
function preparedStep(piAi: any, text: string): any {
  return async (context: any, options: any, _state: any, model: any) => {
    const original = { messages: structuredClone(context.messages) };
    await options?.onPayload?.(original, model);
    return piAi.fauxAssistantMessage(text);
  };
}

describe.skipIf(!AVAILABLE)("bundled SDK loader (manual, not CI)", () => {
  test(
    "a late disk extension loaded by the bundled loader instruments the running session",
    async () => {
      const bundle = await loadBundle();
      const piAi = await bundledPiAi();
      const paths: string[] = [];
      const harness = await createBundledHarness(bundle, piAi, paths);
      try {
        const owner = harness.runtime.session.sessionManager.getSessionId();
        if (!owner) throw new Error("expected a session id");
        setLivePreparedCaptureEnabled(owner, true);
        // The bundled AgentSession is not instrumented until the probe loads.
        expect(getLivePreparedCaptureStatus(owner)).toEqual({
          available: false,
          reason: "prepared capture not bound",
        });

        paths.push(writeCaptureProbe());
        await harness.runtime.session.reload();
        expect(harness.errors).toEqual([]);
        expect(getLivePreparedCaptureStatus(owner)).toEqual({ available: true });

        resetHandlerCalls();
        harness.faux.setResponses([preparedStep(piAi, "bundled answer")]);
        await harness.runtime.session.prompt("remember this bundled run");

        const snapshot = takeLivePreparedPrefix(owner);
        expect(snapshot?.sourceSessionId).toBe(owner);
        expect(snapshot?.payload.bundled_marker).toBe("BUNDLED-AFTER-HANDLERS");
        expect(snapshot?.finalAssistant?.role).toBe("assistant");
        expect(handlerCalls()).toBe(1);
        expect(takeLivePreparedPrefix(owner)).toBeUndefined();
      } finally {
        await harness.dispose();
      }
    },
    TEST_TIMEOUT
  );

  for (const first of ["a", "b"] as const) {
    test(
      `two late disk capture probes both instrument the running session (${first} first)`,
      async () => {
        const bundle = await loadBundle();
        const piAi = await bundledPiAi();
        const paths: string[] = [];
        const harness = await createBundledHarness(bundle, piAi, paths);
        try {
          const owner = harness.runtime.session.sessionManager.getSessionId();
          if (!owner) throw new Error("expected a session id");
          setLivePreparedCaptureEnabled(owner, true);

          const probeA = writeCaptureProbe("BUNDLED-PROBE-A", "bundled-probe-a");
          const probeB = writeCaptureProbe("BUNDLED-PROBE-B", "bundled-probe-b");
          paths.push(first === "a" ? probeA : probeB);
          paths.push(first === "a" ? probeB : probeA);
          await harness.runtime.session.reload();
          expect(harness.errors).toEqual([]);
          expect(getLivePreparedCaptureStatus(owner)).toEqual({ available: true });

          resetHandlerCalls();
          harness.faux.setResponses([preparedStep(piAi, "bundled probe answer")]);
          await harness.runtime.session.prompt("remember this bundled probe run");

          const snapshot = takeLivePreparedPrefix(owner);
          expect(snapshot?.sourceSessionId).toBe(owner);
          // The probe loaded last owns the final payload marker; both ran.
          expect(snapshot?.payload.bundled_marker).toBe(
            first === "a" ? "BUNDLED-PROBE-B" : "BUNDLED-PROBE-A"
          );
          expect(handlerCalls()).toBe(2);
          expect(takeLivePreparedPrefix(owner)).toBeUndefined();
        } finally {
          await harness.dispose();
        }
      },
      TEST_TIMEOUT
    );
  }

  for (const first of ["root", "probe"] as const) {
    test(
      `Hindsight root index and an inline probe through the bundled loader (${first} first)`,
      async () => {
        const bundle = await loadBundle();
        const piAi = await bundledPiAi();
        const mock = startHindsightMock();
        // The sandbox sets EPIMETHEUS_ENABLED=false and a real HINDSIGHT_API_URL;
        // override both for this isolated temp agent dir, then restore.
        const savedEnv = {
          EPIMETHEUS_ENABLED: process.env.EPIMETHEUS_ENABLED,
          HINDSIGHT_API_URL: process.env.HINDSIGHT_API_URL,
          HINDSIGHT_API_KEY: process.env.HINDSIGHT_API_KEY,
        };
        process.env.EPIMETHEUS_ENABLED = "true";
        process.env.HINDSIGHT_API_URL = mock.url;
        process.env.HINDSIGHT_API_KEY = "test-key";
        try {
          writeHindsightConfig(mock.url);
          const seeded = seedLiveSession(bundle);
          const owner = seeded.getSessionId();
          if (!owner) throw new Error("expected a session id");

          const paths: string[] = [];
          const harness = await createBundledHarness(bundle, piAi, paths, [], seeded);
          try {
            // Load the root index and an inline probe through the bundled loader.
            const probePath = writeMarkerProbe();
            const order =
              first === "root" ? [HINDSIGHT_INDEX, probePath] : [probePath, HINDSIGHT_INDEX];
            paths.push(...order);
            await harness.runtime.session.reload();
            expect(harness.errors).toEqual([]);
            // The full Hindsight root registered the live runtime and enabled
            // capture; a manual seam is never called in this test.
            expect(getLivePreparedCaptureStatus(owner).available).toBe(true);

            resetHandlerCalls();
            harness.faux.setResponses([preparedStep(piAi, "full index answer")]);
            await harness.runtime.session.prompt("remember this full index run");

            expect(handlerCalls()).toBe(1);

            // The root runtime wrote Hindsight's durable prepared-body sidecar.
            const queue = loadLiveQueue(owner);
            expect(queue.blocks.length).toBeGreaterThanOrEqual(1);
            const blockId = queue.blocks[queue.blocks.length - 1]?.block_id as string;
            const descriptor = readLiveDescriptor(owner, blockId);
            expect(descriptor.prepared_snapshot).toBe(true);
            const sidecar = readLivePreparedSnapshot(descriptor);
            expect(sidecar.snapshot?.payload.bundled_marker).toBe("BUNDLED-AFTER-HANDLERS");

            // Every contacted endpoint was the local mock.
            for (const request of mock.requests) {
              expect(request.method).toMatch(/^(GET|POST|PATCH|PUT|DELETE)$/);
            }
          } finally {
            await harness.dispose();
          }
        } finally {
          for (const [key, value] of Object.entries(savedEnv)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
          }
          mock.stop();
        }
      },
      TEST_TIMEOUT
    );
  }
});
