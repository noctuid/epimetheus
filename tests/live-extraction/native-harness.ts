/**
 * Minimal native-SDK harness for the live-extraction automatic-repaint proof.
 *
 * Builds a real `AgentSessionRuntime` (real lifecycle, session file, extension
 * loading) around the production Epimetheus extension. Model access is an
 * offline synthetic `fauxProvider`; no network, auth, or user settings are
 * used. Test-only: it lives under `tests/` and is not shipped.
 */

import { afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FauxProviderHandle, FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxProvider } from "@earendil-works/pi-ai";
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

export interface NativeHarnessOptions {
  /** Shared isolated agent directory. */
  agentDir: string;
  /** Inline extension factories loaded next to the production extension. */
  factories?: ExtensionFactory[];
  /** Session manager to open instead of a fresh in-memory session. */
  sessionManager?: SessionManager;
  providerId?: string;
  contextWindow?: number;
}

export interface NativeHarness {
  readonly runtime: AgentSessionRuntime;
  readonly session: AgentSession;
  readonly faux: FauxProviderHandle;
  readonly agentDir: string;
  readonly cwd: string;
  readonly sessionDir: string;
  readonly errors: string[];
  setResponses(steps: FauxResponseStep[]): void;
  appendResponses(steps: FauxResponseStep[]): void;
  dispose(): Promise<void>;
}

let providerSeq = 0;

/** Harness roots, removed when the importing test file finishes. */
const roots = new Set<string>();

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  roots.clear();
});

export async function createNativeHarness(options: NativeHarnessOptions): Promise<NativeHarness> {
  const agentDir = options.agentDir;
  const root = mkdtempSync(join(tmpdir(), "live-native-"));
  roots.add(root);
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

  const providerId = options.providerId ?? `live-native-${providerSeq + 1}`;
  providerSeq += 1;
  const faux = fauxProvider({
    provider: providerId,
    models: [
      {
        id: `${providerId}-model`,
        contextWindow: options.contextWindow ?? 100_000,
        maxTokens: 8192,
      },
    ],
  });
  modelRuntime.registerNativeProvider(faux.provider);

  const settings = SettingsManager.inMemory({
    compaction: { enabled: false, reserveTokens: 16_384, keepRecentTokens: 20_000 },
    retry: { enabled: false },
    cacheWarming: "off",
  });

  const factories: ExtensionFactory[] = [...(options.factories ?? [])];
  const loadServices = async (targetCwd: string) => {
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
    const loadErrors = services.resourceLoader.getExtensions().errors;
    if (loadErrors.length > 0) {
      throw new Error(`inline extension load errors: ${JSON.stringify(loadErrors)}`);
    }
    return services;
  };

  const errors: string[] = [];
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

  const initialManager = options.sessionManager ?? SessionManager.create(cwd, sessionDir);
  const runtime = await createAgentSessionRuntime(createRuntime, {
    cwd,
    agentDir,
    sessionManager: initialManager,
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
        if (error instanceof Error) errors.push(error.message);
        else errors.push(String(error));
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
    faux,
    agentDir,
    cwd,
    sessionDir,
    errors,
    setResponses: (steps) => faux.setResponses(steps),
    appendResponses: (steps) => faux.appendResponses(steps),
    async dispose() {
      await runtime.dispose();
      rmSync(root, { recursive: true, force: true });
      roots.delete(root);
    },
  };
}

/** Minimal PTY double: captures every automatic frame without real stdio. */
export class FakeTerminal {
  columns = 120;
  rows = 40;
  kittyProtocolActive = false;
  output = "";
  start(_onInput: (data: string) => void, _onResize: () => void): void {}
  stop(): void {}
  async drainInput(): Promise<void> {}
  write(data: string): void {
    this.output += data;
  }
  moveBy(_lines: number): void {}
  hideCursor(): void {}
  showCursor(): void {}
  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(_title: string): void {}
  setProgress(_active: boolean): void {}
  setProgramStatus(): void {}
}
