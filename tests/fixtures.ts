/**
 * Shared test fixtures and helpers for epimetheus tests.
 *
 * Centralizes config objects, mock factories, and common types
 * to avoid duplication across test files.
 */

import { afterAll, mock } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { HindsightClientWrapper } from "../src/client";
import type { HindsightConfig } from "../src/config";
import { getMessagesPath, getMetaPath } from "../src/parsed-store";
import { clearSessionQueueState, removePendingFlag, type ToolQueueEntry } from "../src/queue";
import { getToolDir, getToolEntryPath, listJsonFiles } from "../src/queue-paths";
import { getSessionStatePath } from "../src/session-state";

// ============================================
// Session cleanup helpers
// ============================================

/**
 * Temp dirs created by {@link createMockContext} (via `mkdtempSync`) that need
 * cleanup. Registered globally and removed in an `afterAll` hook so individual
 * tests / fixtures do not each need to remember to clean up.
 */
const createdMockContextDirs = new Set<string>();

afterAll(() => {
  for (const dir of createdMockContextDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  createdMockContextDirs.clear();
});

/** Clean up queue and pending marker for a session. Safe even if nothing exists. */
export function cleanupSession(sessionId: string): void {
  clearSessionQueueState(sessionId);
  removePendingFlag(sessionId);
}

/** Clean up parsed-session artifact files and live state for a session. Safe even if no artifacts exist. */
export function cleanupParsedArtifacts(sessionId: string): void {
  for (const p of [
    getMessagesPath(sessionId),
    getMetaPath(sessionId),
    getSessionStatePath(sessionId),
  ]) {
    try {
      rmSync(p, { force: true });
    } catch {}
  }
}

// ============================================
// Shared config objects
// ============================================

/** Standard HindsightConfig for most tests. Override specific fields as needed. */
export const testConfig: HindsightConfig = {
  enabled: true,
  apiUrl: "https://test.vectorize.io",
  apiKey: "test-key",
  bankId: "test-bank",
  toolsEnabled: true,
  autoRecallEnabled: true,
  autoRecallBudget: "mid",
  autoRetainEnabled: true,
  hindsightContextPrefix: "pi: ",
  hindsightContextMaxLength: 100,
  maxRecallTokens: null,
  recallTimeoutMs: 10_000,
  recallPromptPreamble: "Test preamble",
  autoRecallShowDateTime: true,
  autoRecallDisplay: false,
  autoRecallPersist: false,
  autoRecallRole: "user",
  recallMaxQueryChars: 800,
  autoRecallTypes: ["observation"],
  autoRecallTags: null,
  autoRecallTagsMatch: "any",
  autoRecallTagGroups: null,
  constantTags: ["test"],
  retainContent: { assistant: ["text"], user: ["text"], toolResult: [] },
  strip: { topLevel: ["type"], message: ["api"] },
  toolFilter: {},
  entities: [],
  observationScopes: [["{session}"]] as string[][],
  statusHealthy: "🧠",
  retainSessionsByDefault: true,
  requireExtraContextBeforeFlush: false,
  extractionPause: false,
  shortenedPrefixFraction: 0.3,
  statusUnhealthy: "🤯",
  debug: false,
  autoFlushSessionOn: ["switch", "fork", "reload"],
  autoFlushPendingOn: ["quit"],
};

/** Config with all retainContent types enabled (assistant: text+thinking+toolCall, user: text, toolResult: text). */
export const fullRetainConfig: HindsightConfig = {
  ...testConfig,
  retainContent: {
    assistant: ["text", "thinking", "toolCall"],
    user: ["text"],
    toolResult: ["text"],
  },
};

/** Config for status tests (with API key). */
export const statusTestConfig: HindsightConfig = {
  ...testConfig,
  apiKey: "test-api-key-12345",
  recallPromptPreamble: "Test preamble",
};

// ============================================
// Mock factories
// ============================================

/** Create a mock HindsightClientWrapper. Each call returns a fresh instance. */
export function createMockClient(
  options: {
    healthCheckResult?: { success: boolean; error?: string };
    getServerVersionResult?: { success: boolean; version?: string; error?: string };
    retainResult?: { success: boolean; error?: string };
    retainBatchResult?: { success: boolean; error?: string };
    recallResult?: {
      success: boolean;
      response?: { results: Array<{ id: string; text: string }> };
      error?: string;
    };
    reflectResult?: { success: boolean; response?: { text: string }; error?: string };
  } = {}
): HindsightClientWrapper {
  return {
    healthCheck: mock(() => Promise.resolve(options.healthCheckResult ?? { success: true })),
    getServerVersion: mock(() =>
      Promise.resolve(options.getServerVersionResult ?? { success: true, version: "0.9.0" })
    ),
    retain: mock(() => Promise.resolve(options.retainResult ?? { success: true })),
    retainBatch: mock(() => Promise.resolve(options.retainBatchResult ?? { success: true })),
    recall: mock(() =>
      Promise.resolve(options.recallResult ?? { success: true, response: { results: [] } })
    ),
    reflect: mock(() =>
      Promise.resolve(options.reflectResult ?? { success: true, response: { text: "" } })
    ),
  } as unknown as HindsightClientWrapper;
}

/** Minimal ExtensionContext with a recording ui.notify. Use when tests need a ctx for functions that require it. */
export function makeNotifyCtx(): ExtensionContext {
  return {
    sessionManager: {
      getSessionId: () => null,
      getEntries: () => [],
      getSessionFile: () => null,
      getHeader: () => null,
      getSessionName: () => undefined,
    },
    ui: {
      notify: mock(() => {}),
      confirm: mock(async () => true),
      select: mock(async () => undefined),
    },
    signal: undefined,
    cwd: "/test",
  } as unknown as ExtensionContext;
}

/** Create a mock ExtensionAPI that captures registered handlers, tools, commands, and renderers. */
export function createMockPi(): ExtensionAPI & CapturedExtension {
  return new MockPiBuilder().build();
}

/** Create a mock ExtensionContext for command/tool handler tests. */
export function createMockContext(overrides: Record<string, unknown> = {}): ExtensionContext {
  const sessionId = (overrides._sessionId as string) ?? "test-session-123";
  const extraContext = (overrides._extraContext as string) ?? undefined;
  const retained = (overrides._retained as boolean) ?? true;
  const sessionDir = mkdtempSync(join(tmpdir(), "epimetheus-ctx-"));
  // Track for afterAll cleanup; createMockContext may be called many times across
  // a test file, and each creates a temp dir that would otherwise leak.
  createdMockContextDirs.add(sessionDir);
  const sessionPath = join(sessionDir, "session.jsonl");
  const metaData: Record<string, unknown> = { retained };
  if (extraContext !== undefined) metaData.extraContext = extraContext;
  writeFileSync(
    sessionPath,
    JSON.stringify({
      type: "session",
      id: sessionId,
      timestamp: "2026-01-01T00:00:00Z",
      cwd: "/test/project",
    }) +
      "\n" +
      JSON.stringify({ type: "custom", customType: "hindsight-meta", data: metaData }) +
      "\n" +
      JSON.stringify({
        type: "message",
        message: { role: "user", content: [{ type: "text", text: "Hello" }] },
      }) +
      "\n",
    "utf8"
  );

  return {
    ui: {
      setStatus: mock(),
      notify: mock(),
      select: mock(() => Promise.resolve(undefined)),
      confirm: mock(() => Promise.resolve(false)),
      input: mock(() => Promise.resolve(undefined)),
      onTerminalInput: mock(() => () => {}),
      setWorkingMessage: mock(),
      setHiddenThinkingLabel: mock(),
      setWidget: mock(),
      setFooter: mock(),
      setHeader: mock(),
      setTitle: mock(),
      custom: mock(() => Promise.resolve(undefined)),
      pasteToEditor: mock(),
      setEditorText: mock(),
      getEditorText: mock(() => ""),
      editor: mock(() => Promise.resolve(undefined)),
      setEditorComponent: mock(),
      theme: {} as unknown,
      getAllThemes: mock(() => []),
      getTheme: mock(() => undefined),
      setTheme: mock(() => ({ success: false })),
      getToolsExpanded: mock(() => false),
      setToolsExpanded: mock(),
    },
    hasUI: true,
    cwd: "/test/project",
    sessionManager: {
      getSessionId: mock(() => sessionId),
      getEntries: mock(() => {
        const data: Record<string, unknown> = { retained };
        if (extraContext !== undefined) data.extraContext = extraContext;
        return [{ type: "custom", customType: "hindsight-meta", data }];
      }),
      getHeader: mock(() => ({
        id: sessionId,
        timestamp: "2026-01-01T00:00:00Z",
        cwd: "/test/project",
        parentSession: undefined,
      })),
      getSessionName: mock(() => undefined),
      getCwd: mock(() => "/test/project"),
      getSessionDir: mock(() => sessionDir),
      getSessionFile: mock(() => sessionPath),
      getLeafId: mock(() => sessionId),
      getLeafEntry: mock(() => null),
      getEntry: mock(() => null),
      getLabel: mock(() => undefined),
      getBranch: mock(() => null),
      getTree: mock(() => []),
    },
    modelRegistry: {} as unknown,
    model: undefined,
    signal: undefined,
    isIdle: mock(() => true),
    abort: mock(),
    hasPendingMessages: mock(() => false),
    ...overrides,
  } as unknown as ExtensionContext;
}

/** Read tool queue entries directly from disk for test inspection.
 *
 * Production code should only read entries after claiming (via readClaimedToolEntries).
 * This helper is intentionally simple and skips malformed files.
 */
export function readToolQueueFromDisk(sessionId: string): ToolQueueEntry[] {
  const toolDir = getToolDir(sessionId);
  const entryIds = listJsonFiles(toolDir);
  const entries: ToolQueueEntry[] = [];
  for (const entryId of entryIds) {
    try {
      const entryPath = getToolEntryPath(sessionId, entryId);
      const parsed = JSON.parse(readFileSync(entryPath, "utf8"));
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        parsed.store_method === "tool" &&
        typeof parsed.content === "string" &&
        typeof parsed.timestamp === "string"
      ) {
        entries.push(parsed as ToolQueueEntry);
      }
    } catch {
      // Skip malformed files
    }
  }
  return entries;
}

// ============================================
// Agent directory isolation for tests
// ============================================

/**
 * Set up a temp directory as PI_CODING_AGENT_DIR so tests don't write to the
 * real user's ~/.pi/agent/ directory. Registers an afterAll hook to clean up.
 *
 * Must be called at module top level (before any test code runs) so that
 * getAgentDir() resolves to the temp directory from the start.
 *
 * Saves and restores any previous PI_CODING_AGENT_DIR value in afterAll,
 * so a developer-set value is not silently clobbered.
 *
 * @param label - Short label to identify the test file in the temp dir name
 * @returns The temp directory path
 */
export function setupTempAgentDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `epimetheus-${label}-`));
  const prevValue = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
    if (prevValue !== undefined) {
      process.env.PI_CODING_AGENT_DIR = prevValue;
    } else {
      delete process.env.PI_CODING_AGENT_DIR;
    }
  });
  return dir;
}

// ============================================
// Temp directory and session file helpers
// ============================================

/**
 * Hindsight-related environment variable keys that affect config loading.
 * Use with {@link saveEnvKeys} in beforeEach/afterEach to isolate tests from
 * the host environment.
 *
 * Includes both the current `EPIMETHEUS_*` (preferred) and legacy
 * `PI_HINDSIGHT_*` fallback names so tests that set either get cleaned up.
 * `HINDSIGHT_API_URL` / `HINDSIGHT_API_KEY` are official Hindsight service vars.
 * Removed project-name env vars are still listed so tests can verify they are ignored.
 */
export const HINDSIGHT_ENV_KEYS = [
  "EPIMETHEUS_DEFAULT_EXTRACTION_METHOD",
  "PI_HINDSIGHT_DEFAULT_EXTRACTION_METHOD",
  "EPIMETHEUS_ENABLED",
  "PI_HINDSIGHT_ENABLED",
  "HINDSIGHT_API_URL",
  "HINDSIGHT_API_KEY",
  "EPIMETHEUS_BANK_ID",
  "PI_HINDSIGHT_BANK_ID",
  "EPIMETHEUS_TOOLS_ENABLED",
  "PI_HINDSIGHT_TOOLS_ENABLED",
  "EPIMETHEUS_AUTO_RECALL_ENABLED",
  "PI_HINDSIGHT_AUTO_RECALL_ENABLED",
  "EPIMETHEUS_AUTO_RECALL_BUDGET",
  "PI_HINDSIGHT_AUTO_RECALL_BUDGET",
  "EPIMETHEUS_AUTO_RETAIN_ENABLED",
  "PI_HINDSIGHT_AUTO_RETAIN_ENABLED",
  "EPIMETHEUS_CONTEXT_PREFIX",
  "PI_HINDSIGHT_CONTEXT_PREFIX",
  "EPIMETHEUS_CONTEXT_MAX_LENGTH",
  "PI_HINDSIGHT_CONTEXT_MAX_LENGTH",
  "EPIMETHEUS_MAX_RECALL_TOKENS",
  "PI_HINDSIGHT_MAX_RECALL_TOKENS",
  "EPIMETHEUS_RECALL_TIMEOUT_MS",
  "PI_HINDSIGHT_RECALL_TIMEOUT_MS",
  "EPIMETHEUS_RECALL_PROMPT_PREAMBLE",
  "PI_HINDSIGHT_RECALL_PROMPT_PREAMBLE",
  "EPIMETHEUS_AUTO_RECALL_SHOW_DATETIME",
  "PI_HINDSIGHT_AUTO_RECALL_SHOW_DATETIME",
  "PI_HINDSIGHT_RECALL_SHOW_DATETIME",
  "EPIMETHEUS_AUTO_RECALL_DISPLAY",
  "PI_HINDSIGHT_AUTO_RECALL_DISPLAY",
  "EPIMETHEUS_AUTO_RECALL_PERSIST",
  "PI_HINDSIGHT_AUTO_RECALL_PERSIST",
  "EPIMETHEUS_AUTO_RECALL_ROLE",
  "PI_HINDSIGHT_AUTO_RECALL_ROLE",
  "EPIMETHEUS_RECALL_MAX_QUERY_CHARS",
  "PI_HINDSIGHT_RECALL_MAX_QUERY_CHARS",
  "EPIMETHEUS_AUTO_RECALL_TYPES",
  "PI_HINDSIGHT_AUTO_RECALL_TYPES",
  "PI_HINDSIGHT_RECALL_TYPES",
  "EPIMETHEUS_AUTO_RECALL_TAGS",
  "PI_HINDSIGHT_AUTO_RECALL_TAGS",
  "EPIMETHEUS_AUTO_RECALL_TAGS_MATCH",
  "PI_HINDSIGHT_AUTO_RECALL_TAGS_MATCH",
  "EPIMETHEUS_AUTO_RECALL_TAG_GROUPS",
  "PI_HINDSIGHT_AUTO_RECALL_TAG_GROUPS",
  "EPIMETHEUS_CONSTANT_TAGS",
  "PI_HINDSIGHT_CONSTANT_TAGS",
  "EPIMETHEUS_AUTO_FLUSH_SESSION_ON",
  "PI_HINDSIGHT_AUTO_FLUSH_SESSION_ON",
  "EPIMETHEUS_AUTO_FLUSH_PENDING_ON",
  "PI_HINDSIGHT_AUTO_FLUSH_PENDING_ON",
  "EPIMETHEUS_RETAIN_CONTENT",
  "PI_HINDSIGHT_RETAIN_CONTENT",
  "EPIMETHEUS_STRIP",
  "PI_HINDSIGHT_STRIP",
  "EPIMETHEUS_TOOL_FILTER",
  "PI_HINDSIGHT_TOOL_FILTER",
  "EPIMETHEUS_ENTITIES",
  "PI_HINDSIGHT_ENTITIES",
  "EPIMETHEUS_STATUS_HEALTHY",
  "PI_HINDSIGHT_STATUS_HEALTHY",
  "EPIMETHEUS_STATUS_UNHEALTHY",
  "PI_HINDSIGHT_STATUS_UNHEALTHY",
  "EPIMETHEUS_OBSERVATION_SCOPES",
  "PI_HINDSIGHT_OBSERVATION_SCOPES",
  "EPIMETHEUS_RETAIN_SESSIONS_BY_DEFAULT",
  "PI_HINDSIGHT_RETAIN_SESSIONS_BY_DEFAULT",
  "EPIMETHEUS_REQUIRE_EXTRA_CONTEXT_BEFORE_FLUSH",
  "PI_HINDSIGHT_REQUIRE_EXTRA_CONTEXT_BEFORE_FLUSH",
  "EPIMETHEUS_EXTRACTION_PAUSE",
  "PI_HINDSIGHT_EXTRACTION_PAUSE",
  "EPIMETHEUS_DEBUG",
  "PI_HINDSIGHT_DEBUG",
  "EPIMETHEUS_PROJECT_NAME",
  "PI_HINDSIGHT_PROJECT_NAME",
];

/**
 * Save and clear the given env vars, returning a restore function.
 * Call the restore function in afterEach to put the original values back.
 *
 * ```ts
 * let restoreEnv: () => void;
 * beforeEach(() => { restoreEnv = saveEnvKeys(HINDSIGHT_ENV_KEYS); });
 * afterEach(() => { restoreEnv(); });
 * ```
 */
export function saveEnvKeys(keys: readonly string[]): () => void {
  const saved: Record<string, string | undefined> = {};
  for (const key of keys) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  return () => {
    for (const key of keys) {
      if (saved[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = saved[key];
      }
    }
  };
}

/**
 * Create a temporary directory and clean it up after the callback completes.
 * Useful for tests that need to write session files without polluting /tmp.
 */
export async function withTempDir<T>(fn: (tmpDir: string) => Promise<T>): Promise<T> {
  const tmpDir = mkdtempSync(join(tmpdir(), "hindsight-test-"));
  try {
    return await fn(tmpDir);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Write a pi session JSONL file and return its path.
 *
 * @param dir - Directory to write the file in
 * @param sessionId - Session ID (used as filename and in the header)
 * @param options.parentSession - Optional parent session path (for forked sessions)
 * @param options.messages - Messages to include. Defaults to a single user message.
 *   Pass an empty array to write a header-only file (e.g. for fork-without-messages tests).
 * @param options.cwd - Optional cwd to record in the session header (defaults to
 *   "/test" for backward compat with existing tests).
 * @param options.retained - Defaults to true; sets the hindsight-meta retained flag.
 * @param options.extraContext - Optional hindsight-meta extraContext string.
 * @param options.usesProjectConfig - Optional hindsight-meta flag marking
 *   the session as requiring a cwd-local project config.
 */
export function writeSessionFile(
  dir: string,
  sessionId: string,
  options: {
    parentSession?: string;
    messages?: Array<{ role: string; content: unknown }>;
    cwd?: string;
    retained?: boolean;
    extraContext?: string;
    usesProjectConfig?: boolean;
  } = {}
): string {
  const sessionPath = join(dir, `${sessionId}.jsonl`);
  const header: Record<string, unknown> = {
    type: "session",
    id: sessionId,
    timestamp: new Date().toISOString(),
    cwd: options.cwd ?? "/test",
  };
  if (options.parentSession) {
    header.parentSession = options.parentSession;
  }
  const messages = options.messages ?? [{ role: "user", content: "Hello world" }];
  const lines = [JSON.stringify(header)];
  // Add hindsight-meta entry so parseCurrentSession sees the session's retention state
  // Default to true since most tests need retained sessions
  const retained = options.retained ?? true;
  const metaData: Record<string, unknown> = { retained };
  if (options.extraContext !== undefined) {
    metaData.extraContext = options.extraContext;
  }
  if (options.usesProjectConfig !== undefined) {
    metaData.usesProjectConfig = options.usesProjectConfig;
  }
  lines.push(
    JSON.stringify({
      type: "custom",
      customType: "hindsight-meta",
      data: metaData,
      id: `${sessionId}-meta`,
      parentId: null,
      timestamp: new Date().toISOString(),
    })
  );
  for (const msg of messages) {
    lines.push(
      JSON.stringify({
        type: "message",
        message: msg,
        id: `${sessionId}-msg-${lines.length}`,
        parentId: null,
        timestamp: new Date().toISOString(),
      })
    );
  }
  writeFileSync(sessionPath, `${lines.join("\n")}\n`, "utf8");
  return sessionPath;
}

// ============================================
// Types
// ===========================================

/** Captured state from a mock ExtensionAPI. */
export interface CapturedExtension {
  handlers: Map<string, (...args: unknown[]) => unknown>;
  tools: Array<{ name: string; execute: (...args: unknown[]) => unknown; parameters: unknown }>;
  commands: Map<string, unknown>;
  renderers: Map<string, unknown>;
  entryRenderers: Map<string, unknown>;
  appendedEntries: { customType: string; data?: unknown }[];
  /** Current active tool names, or null if all tools are active (default). */
  activeToolNames: string[] | null;
  /** History of all setActiveTools calls for assertions. */
  setActiveToolsCalls: string[][];
}

/** Builder for mock ExtensionAPI instances with fluent configuration. */
export class MockPiBuilder {
  private handlers = new Map<string, (...args: unknown[]) => unknown>();
  private tools: Array<{
    name: string;
    execute: (...args: unknown[]) => unknown;
    parameters: unknown;
  }> = [];
  private commands = new Map<string, unknown>();
  private renderers = new Map<string, unknown>();
  private entryRenderers = new Map<string, unknown>();
  private appendedEntries: { customType: string; data?: unknown }[] = [];
  // Whether the mock exposes registerEntryRenderer(). Newer Pi versions
  // (>= 0.80.5) support entry renderers; older Pi does not. Defaults to true
  // so the suite exercises the modern display-only custom-entry path; use
  // withoutEntryRenderer() to simulate legacy Pi and test the unsupported-Pi
  // safety/legacy behavior (and confirm no custom_message fallback).
  private hasEntryRenderer = true;

  /** Omit registerEntryRenderer() to simulate older Pi (unsupported-Pi mode). */
  withoutEntryRenderer(): this {
    this.hasEntryRenderer = false;
    return this;
  }

  private state = {
    activeToolNames: null as string[] | null,
    setActiveToolsCalls: [] as string[][],
  };

  build(): ExtensionAPI & CapturedExtension {
    const state = this.state;
    return {
      handlers: this.handlers,
      tools: this.tools,
      commands: this.commands,
      renderers: this.renderers,
      entryRenderers: this.entryRenderers,
      appendedEntries: this.appendedEntries,
      get activeToolNames() {
        return state.activeToolNames;
      },
      set activeToolNames(value: string[] | null) {
        state.activeToolNames = value;
      },
      setActiveToolsCalls: state.setActiveToolsCalls,
      on: mock((event: string, handler: (...args: unknown[]) => unknown) => {
        const previous = this.handlers.get(event);
        if (!previous) {
          this.handlers.set(event, handler);
          return;
        }
        // Pi retains every handler; observers must not replace startup or UI hooks.
        this.handlers.set(event, async (...args: unknown[]) => {
          const previousResult = await previous(...args);
          let nextArgs = args;
          if (
            (event === "context" || event === "context_with_system") &&
            args[0] !== null &&
            typeof args[0] === "object" &&
            previousResult !== null &&
            typeof previousResult === "object" &&
            "messages" in previousResult
          ) {
            nextArgs = [{ ...args[0], messages: previousResult.messages }, ...args.slice(1)];
          }
          const nextResult = await handler(...nextArgs);
          return nextResult === undefined ? previousResult : nextResult;
        });
      }),
      registerTool: mock((tool: unknown) => {
        this.tools.push(
          tool as { name: string; execute: (...args: unknown[]) => unknown; parameters: unknown }
        );
      }),
      registerCommand: mock((name: string, opts: unknown) => {
        this.commands.set(name, opts);
      }),
      registerMessageRenderer: mock((type: string, renderer: unknown) => {
        this.renderers.set(type, renderer);
      }),
      ...(this.hasEntryRenderer
        ? {
            registerEntryRenderer: mock((type: string, renderer: unknown) => {
              this.entryRenderers.set(type, renderer);
            }),
          }
        : {}),
      appendEntry: mock((customType: string, data?: unknown) => {
        this.appendedEntries.push({ customType, data });
      }),
      getActiveTools: mock(() => {
        if (state.activeToolNames === null) {
          return this.tools.map((t) => t.name);
        }
        return this.tools.filter((t) => state.activeToolNames!.includes(t.name)).map((t) => t.name);
      }),
      getAllTools: mock(() => this.tools.map((t) => ({ name: t.name }))),
      setActiveTools: mock((names: string[]) => {
        state.activeToolNames = names;
        state.setActiveToolsCalls.push(names);
      }),
    } as unknown as ExtensionAPI & CapturedExtension;
  }
}
