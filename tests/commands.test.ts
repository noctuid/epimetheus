/**
 * Unit tests for slash commands.
 */

import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { HindsightClientWrapper } from "../src/client";
import { registerCommands } from "../src/commands";
import { getDataDir } from "../src/data-dir";
import { parseSessionFile } from "../src/document";
import { getActiveClaimPath, getSessionExtractionDir } from "../src/extraction/store";
import type { RecallMessageDetails } from "../src/index";
import { LIVE_EXTRACTION_METHOD } from "../src/live-extraction/descriptor";
import { readExtractionPauseFlag } from "../src/live-extraction/pause";
import { getActiveLiveRuntime, registerLiveExtraction } from "../src/live-extraction/runtime";
import { prepareLiveSourceChunk } from "../src/live-extraction/source";
import {
  commitLiveBlock,
  enqueueLiveBlock,
  loadLiveQueue,
  markLiveBlockFailed,
  markLiveBlockRunning,
} from "../src/live-extraction/store";
import {
  markStartupReady,
  resetRegisteredHindsightTools,
  resetStartupReady,
  setRegisteredHindsightTools,
} from "../src/runtime-state";
import {
  createMockClient,
  createMockPi,
  readToolQueueFromDisk,
  setupTempAgentDir,
  statusTestConfig,
  withTempDir,
  writeSessionFile,
} from "./fixtures";

// Redirect agent-dir filesystem operations to a temp directory instead of
// the real user's ~/.pi/agent/ directory.
setupTempAgentDir("commands");

afterEach(() => {
  // Clean up parsed-session artifacts and live state to prevent leaks between tests
  // using the same session ID (test-session-123).
  try {
    const { getMetaPath, getMessagesPath } =
      require("../src/parsed-store") as typeof import("../src/parsed-store");
    const { getSessionStatePath } =
      require("../src/session-state") as typeof import("../src/session-state");
    const { getLiveMethodDir } =
      require("../src/live-extraction/store") as typeof import("../src/live-extraction/store");
    const { existsSync } = require("node:fs");
    const { rmSync } = require("node:fs");
    for (const p of [
      getMetaPath("test-session-123"),
      getMessagesPath("test-session-123"),
      getSessionStatePath("test-session-123"),
    ]) {
      if (existsSync(p)) rmSync(p, { force: true });
    }
    rmSync(getLiveMethodDir("test-session-123"), { recursive: true, force: true });
  } catch {
    // best-effort
  }
  // Reset runtime-state so tests start/leave operational state clean (these
  // tests call registerCommands directly, without a session_start).
  resetStartupReady();
  resetRegisteredHindsightTools();
});

interface RegisteredCmd {
  description: string;
  handler: (args: string, ctx: ExtensionContext) => Promise<void>;
  getArgumentCompletions?: (
    argumentPrefix: string
  ) => Promise<Array<{ label: string; value: string; description?: string }> | null>;
}

describe("registerCommands", () => {
  let registeredCommands: Map<string, RegisteredCmd>;
  let mockActiveTools: string[];
  type MockToolInfo = {
    name: string;
    description: string;
    parameters: unknown;
    sourceInfo: { path: string; source: string; scope: string; origin: string; baseDir?: string };
  };
  let mockAllTools: MockToolInfo[];
  let mockPi: {
    registerCommand: ReturnType<typeof mock>;
    appendEntry: ReturnType<typeof mock>;
    getActiveTools: ReturnType<typeof mock>;
    getAllTools: ReturnType<typeof mock>;
    setActiveTools: ReturnType<typeof mock>;
  };
  let mockClient: HindsightClientWrapper | null;
  let recallDetails: RecallMessageDetails | null;
  let autoRecallDisplayOverride: boolean | null;
  let lastNotification: { message: string; type: string } | null;
  let appendedEntries: { customType: string; data?: unknown }[];
  let sessionEntries: unknown[];
  let confirmResult: boolean;

  beforeEach(() => {
    // Fresh state for every test — prevents mockClient mutation from leaking
    registeredCommands = new Map();
    recallDetails = null;
    autoRecallDisplayOverride = null;
    lastNotification = null;
    appendedEntries = [];
    sessionEntries = [];
    confirmResult = true;
    mockClient = createMockClient();

    // Mutable active tool state so getActiveTools reflects setActiveTools calls
    mockActiveTools = [
      "read",
      "bash",
      "edit",
      "write",
      "grep",
      "find",
      "ls",
      "hindsight_retain",
      "hindsight_recall",
      "hindsight_reflect",
    ];
    // By default, pretend all five Hindsight tools plus the built-ins are
    // registered in Pi. Tests can overwrite `mockAllTools` to simulate
    // not-registered / lazy-registration scenarios.
    const sourceInfo = (name: string) => ({
      path: `<extension>:${name}`,
      source: "extension",
      scope: "project",
      origin: "top-level",
    });
    mockAllTools = [
      { name: "read", description: "read", parameters: {}, sourceInfo: sourceInfo("read") },
      { name: "bash", description: "bash", parameters: {}, sourceInfo: sourceInfo("bash") },
      { name: "edit", description: "edit", parameters: {}, sourceInfo: sourceInfo("edit") },
      { name: "write", description: "write", parameters: {}, sourceInfo: sourceInfo("write") },
      { name: "grep", description: "grep", parameters: {}, sourceInfo: sourceInfo("grep") },
      { name: "find", description: "find", parameters: {}, sourceInfo: sourceInfo("find") },
      { name: "ls", description: "ls", parameters: {}, sourceInfo: sourceInfo("ls") },
      {
        name: "hindsight_retain",
        description: "retain",
        parameters: {},
        sourceInfo: sourceInfo("hindsight_retain"),
      },
      {
        name: "hindsight_recall",
        description: "recall",
        parameters: {},
        sourceInfo: sourceInfo("hindsight_recall"),
      },
      {
        name: "hindsight_reflect",
        description: "reflect",
        parameters: {},
        sourceInfo: sourceInfo("hindsight_reflect"),
      },
      {
        name: "hindsight_set_extra_context",
        description: "set",
        parameters: {},
        sourceInfo: sourceInfo("hindsight_set_extra_context"),
      },
      {
        name: "hindsight_get_extra_context",
        description: "get",
        parameters: {},
        sourceInfo: sourceInfo("hindsight_get_extra_context"),
      },
    ];

    mockPi = {
      registerCommand: mock((name: string, options: RegisteredCmd) => {
        registeredCommands.set(name, options);
      }),
      appendEntry: mock((customType: string, data?: unknown) => {
        appendedEntries.push({ customType, data });
      }),
      getActiveTools: mock(() => [...mockActiveTools]),
      getAllTools: mock(() => [...mockAllTools]),
      setActiveTools: mock((names: string[]) => {
        mockActiveTools.length = 0;
        mockActiveTools.push(...names);
      }),
    } as unknown as typeof mockPi;
  });

  function register(config = statusTestConfig, client = mockClient) {
    registerWithReady(config, client, () => true);
  }

  function registerWithReady(
    config = statusTestConfig,
    client = mockClient,
    isReady: () => boolean = () => true
  ) {
    registerCommands(
      mockPi as unknown as import("@earendil-works/pi-coding-agent").ExtensionAPI,
      config,
      client,
      () => recallDetails,
      () => autoRecallDisplayOverride,
      () => {
        autoRecallDisplayOverride = !autoRecallDisplayOverride;
      },
      isReady,
      { configPath: undefined, envVars: [], warning: undefined, validationWarnings: [] }
    );
  }

  function registerWithMeta(meta: {
    configPath?: string;
    envVars: string[];
    warning?: string;
    validationWarnings: string[];
  }) {
    registerCommands(
      mockPi as unknown as import("@earendil-works/pi-coding-agent").ExtensionAPI,
      statusTestConfig,
      mockClient,
      () => recallDetails,
      () => autoRecallDisplayOverride,
      () => {
        autoRecallDisplayOverride = !autoRecallDisplayOverride;
      },
      () => true,
      meta
    );
  }

  function makeCtx(sessionId: string | null = "test-session-123") {
    return {
      sessionManager: {
        getSessionId: () => sessionId,
        getEntries: () => sessionEntries,
        getSessionFile: () => null,
        getHeader: () => null,
        getSessionName: () => undefined,
      },
      ui: {
        notify: mock((message: string, type: string) => {
          lastNotification = { message, type };
        }),
        confirm: mock(async () => confirmResult),
        select: mock(async () => undefined),
      },
      signal: undefined,
      cwd: "/test",
    } as unknown as ExtensionContext;
  }

  function makeConfigCtx() {
    return {
      ui: {
        notify: mock((message: string, type: string) => {
          lastNotification = { message, type };
        }),
      },
      signal: undefined,
    } as unknown as ExtensionContext;
  }

  function getHandler() {
    return registeredCommands.get("hindsight")!.handler;
  }

  function getCompletions() {
    return registeredCommands.get("hindsight")!.getArgumentCompletions!;
  }

  it("registers a single /hindsight command", () => {
    register();
    expect(registeredCommands.has("hindsight")).toBe(true);
    expect(registeredCommands.size).toBe(1);
  });

  it("falls back to status when called with no subcommand", async () => {
    register();
    await getHandler()("", makeCtx());
    expect(lastNotification?.message).toContain("Server: https://test.vectorize.io (reachable)");
  });

  it("shows error for unknown subcommand", async () => {
    register();
    await getHandler()("unknown-sub", makeCtx());
    expect(lastNotification?.message).toContain("Unknown subcommand: unknown-sub");
  });

  it("treats the removed upsert-all-parsed subcommand as unknown", async () => {
    register();
    await getHandler()("upsert-all-parsed", makeCtx());
    expect(lastNotification?.message).toContain("Unknown subcommand: upsert-all-parsed");
  });

  describe("status subcommand", () => {
    it("shows connection status when server is reachable", async () => {
      register();
      await getHandler()("status", makeCtx());
      expect(lastNotification?.message).toContain("Server: https://test.vectorize.io (reachable)");
      expect(lastNotification?.message).toContain("Bank ID: test-bank");
      expect(lastNotification?.message).toContain("Session ID: test-session-123");
      expect(lastNotification?.message).toContain("Auto-recall: enabled");
      expect(lastNotification?.message).toContain("Auto-retain: enabled");
    });

    it("shows connection status when server is unreachable", async () => {
      mockClient = createMockClient({
        healthCheckResult: { success: false, error: "Connection refused" },
      });
      register();
      await getHandler()("status", makeCtx());
      expect(lastNotification?.message).toContain(
        "Server: https://test.vectorize.io (unreachable: Connection refused)"
      );
    });

    it("shows config-invalid status when client is null but apiUrl is set", async () => {
      register(statusTestConfig, null);
      await getHandler()("status", makeCtx());
      expect(lastNotification?.message).toContain(
        "Server: https://test.vectorize.io (not checked: config invalid)"
      );
    });

    it("shows 'Session ID: none' when getSessionId() returns null", async () => {
      register();
      await getHandler()("status", makeCtx(null));
      expect(lastNotification?.message).toContain("Session ID: none");
    });

    it("shows 'Types: all' when autoRecallTypes is null", async () => {
      register({ ...statusTestConfig, autoRecallTypes: null });
      await getHandler()("status", makeCtx());
      expect(lastNotification?.message).toContain("Types: all");
    });

    it("shows last recall details when available", async () => {
      recallDetails = {
        count: 3,
        snippet: "Test memory snippet that is quite long",
        memories: "Memory 1\nMemory 2\nMemory 3",
      };
      register();
      await getHandler()("status", makeCtx());
      expect(lastNotification?.message).toContain("Memories: 3");
      expect(lastNotification?.message).toContain("Snippet:");
    });

    it("shows no recall message when no recall has happened", async () => {
      register();
      await getHandler()("status", makeCtx());
      expect(lastNotification?.message).toContain("No recall this session");
    });

    it("shows disabled features when auto-recall/retain are disabled", async () => {
      register({ ...statusTestConfig, autoRecallEnabled: false, autoRetainEnabled: false });
      await getHandler()("status", makeCtx());
      expect(lastNotification?.message).toContain("Auto-recall: disabled");
      expect(lastNotification?.message).toContain("Auto-retain: disabled");
    });

    it("does not append '...' when snippet is exactly 60 chars", async () => {
      recallDetails = { count: 1, snippet: "a".repeat(60), memories: "Memory 1" };
      register();
      await getHandler()("status", makeCtx("test-session"));
      const snippetLine = lastNotification?.message
        .split("\n")
        .find((l: string) => l.includes("Snippet:"));
      expect(snippetLine).toBeDefined();
      expect(snippetLine?.endsWith("...")).toBe(false);
    });

    it("appends '...' when snippet is 61 chars", async () => {
      recallDetails = { count: 1, snippet: "a".repeat(61), memories: "Memory 1" };
      register();
      await getHandler()("status", makeCtx("test-session"));
      const snippetLine = lastNotification?.message
        .split("\n")
        .find((l: string) => l.includes("Snippet:"));
      expect(snippetLine).toBeDefined();
      expect(snippetLine?.endsWith("...")).toBe(true);
    });

    it("does not append '...' when snippet is 59 chars", async () => {
      recallDetails = { count: 1, snippet: "a".repeat(59), memories: "Memory 1" };
      register();
      await getHandler()("status", makeCtx("test-session"));
      const snippetLine = lastNotification?.message
        .split("\n")
        .find((l: string) => l.includes("Snippet:"));
      expect(snippetLine).toBeDefined();
      expect(snippetLine?.endsWith("...")).toBe(false);
    });

    it("shows 'Snippet: ' with no trailing content for empty snippet", async () => {
      recallDetails = { count: 1, snippet: "", memories: "Memory 1" };
      register();
      await getHandler()("status", makeCtx("test-session"));
      const snippetLine = lastNotification?.message
        .split("\n")
        .find((l: string) => l.includes("Snippet:"));
      expect(snippetLine).toBeDefined();
      expect(snippetLine?.endsWith("...")).toBe(false);
      expect(snippetLine).toBe("  Snippet: ");
    });

    it("shows server version and compatibility when reachable", async () => {
      register();
      await getHandler()("status", makeCtx());
      expect(lastNotification?.message).toContain("Server: https://test.vectorize.io (reachable)");
      expect(lastNotification?.message).toContain("Version: 0.9.0 (>=0.8.3, compatible)");
    });

    it("shows incompatible server version when server is too old", async () => {
      mockClient = createMockClient({
        getServerVersionResult: { success: true, version: "0.7.0" },
      });
      register(statusTestConfig, mockClient);
      await getHandler()("status", makeCtx());
      expect(lastNotification?.message).toContain("Server: https://test.vectorize.io (reachable)");
      expect(lastNotification?.message).toContain("Version: 0.7.0 (<0.8.3, incompatible)");
    });

    it("shows unavailable version when version query fails", async () => {
      mockClient = createMockClient({
        getServerVersionResult: { success: false, error: "HTTP 500" },
      });
      register(statusTestConfig, mockClient);
      await getHandler()("status", makeCtx());
      expect(lastNotification?.message).toContain("Server: https://test.vectorize.io (reachable)");
      expect(lastNotification?.message).toContain("Version: unavailable (HTTP 500)");
    });
  });

  describe("config subcommand", () => {
    it("shows config file path and env vars", async () => {
      registerWithMeta({
        configPath: "/path/to/config.json",
        envVars: ["HINDSIGHT_API_URL", "HINDSIGHT_API_KEY"],
        warning: undefined,
        validationWarnings: [],
      });
      await getHandler()("config", makeConfigCtx());
      expect(lastNotification?.message).toContain("File: /path/to/config.json");
      expect(lastNotification?.message).toContain("HINDSIGHT_API_URL, HINDSIGHT_API_KEY");
    });

    it("shows 'none (using defaults)' when no config file", async () => {
      register();
      await getHandler()("config", makeConfigCtx());
      expect(lastNotification?.message).toContain("File: none (using defaults)");
      expect(lastNotification?.message).toContain("None set");
    });

    it("masks API key showing only last 4 characters", async () => {
      register();
      await getHandler()("config", makeConfigCtx());
      expect(lastNotification?.message).toContain("****2345");
      expect(lastNotification?.message).not.toContain("test-api-key-12345");
    });

    it("masks short API key with **** only", async () => {
      register({ ...statusTestConfig, apiKey: "ab" });
      await getHandler()("config", makeConfigCtx());
      expect(lastNotification?.message).toContain("****");
      const apiKeyMatch = lastNotification?.message.match(/"apiKey":\s*"([^"]+)"/);
      expect(apiKeyMatch).not.toBeNull();
      expect(apiKeyMatch?.[1]).toBe("****");
    });

    it("shows (not set) when API key is empty", async () => {
      register({ ...statusTestConfig, apiKey: "" });
      await getHandler()("config", makeConfigCtx());
      expect(lastNotification?.message).toContain("(not set)");
    });

    it("shows config warnings", async () => {
      registerWithMeta({
        configPath: undefined,
        envVars: [],
        warning: "Test warning from config loading",
        validationWarnings: ["Validation warning 1", "Validation warning 2"],
      });
      await getHandler()("config", makeConfigCtx());
      expect(lastNotification?.message).toContain("Test warning from config loading");
      expect(lastNotification?.message).toContain("Validation warning 1");
      expect(lastNotification?.message).toContain("Validation warning 2");
    });

    it("shows 'None' when no warnings", async () => {
      register();
      await getHandler()("config", makeConfigCtx());
      const warningsMatch = lastNotification?.message.match(/== Warnings ==[\s\S]*?None/);
      expect(warningsMatch).not.toBeNull();
    });
  });

  describe("parse-and-upsert-session subcommand", () => {
    it("errors when Hindsight not configured", async () => {
      register(statusTestConfig, null);
      await getHandler()("parse-and-upsert-session", makeCtx());
      expect(lastNotification?.message).toContain("Hindsight not configured");
    });

    it("notifies when no session file", async () => {
      register();
      await getHandler()("parse-and-upsert-session", makeCtx());
      expect(lastNotification?.message).toContain("No session file found");
      expect(lastNotification?.type).toBe("error");
    });

    it("deletes queued messages after upsert to prevent duplication", async () => {
      const sessionId = "test-session-123";
      const { removePendingFlag, clearSessionQueueState, hasPendingFlag, touchPendingFlag } =
        await import("../src/queue");

      await withTempDir(async (tmpDir) => {
        const sessionPath = writeSessionFile(tmpDir, sessionId);

        try {
          await touchPendingFlag(sessionId);
          expect(hasPendingFlag(sessionId)).toBe(true);

          let retainCalled = false;
          mockClient = createMockClient({
            retainResult: { success: true },
          });
          // Override retain to track calls
          (mockClient!.retain as ReturnType<typeof mock>).mockImplementation(async () => {
            retainCalled = true;
            return { success: true };
          });

          register();

          const ctx = {
            ...makeCtx(),
            sessionManager: {
              ...makeCtx().sessionManager,
              getSessionFile: () => sessionPath,
            },
          } as unknown as ExtensionContext;

          await getHandler()("parse-and-upsert-session", ctx);

          expect(hasPendingFlag(sessionId)).toBe(false);
          expect(retainCalled).toBe(true);
          expect(lastNotification?.message).toContain("Parsed and upserted");
        } finally {
          removePendingFlag(sessionId);
          clearSessionQueueState(sessionId);
        }
      });
    });

    it("does not error when no queue files exist", async () => {
      const sessionId = "test-session-123";
      const { removePendingFlag, clearSessionQueueState } = await import("../src/queue");

      await withTempDir(async (tmpDir) => {
        const sessionPath = writeSessionFile(tmpDir, sessionId);

        try {
          let retainCalled = false;
          mockClient = createMockClient();
          (mockClient!.retain as ReturnType<typeof mock>).mockImplementation(async () => {
            retainCalled = true;
            return { success: true };
          });

          register();

          const ctx = {
            ...makeCtx(),
            sessionManager: {
              ...makeCtx().sessionManager,
              getSessionFile: () => sessionPath,
            },
          } as unknown as ExtensionContext;

          await getHandler()("parse-and-upsert-session", ctx);
          expect(retainCalled).toBe(true);
          expect(lastNotification?.message).toContain("Parsed and upserted");
        } finally {
          removePendingFlag(sessionId);
          clearSessionQueueState(sessionId);
        }
      });
    });

    it("preserves tool queue on upsert (tool retains are separate documents)", async () => {
      const sessionId = "test-session-123";
      const {
        enqueueToolMessage,

        removePendingFlag,
        clearSessionQueueState,
        hasPendingFlag,
        touchPendingFlag,
      } = await import("../src/queue");

      await withTempDir(async (tmpDir) => {
        const sessionPath = writeSessionFile(tmpDir, sessionId);

        try {
          // Enqueue both auto and tool messages
          await touchPendingFlag(sessionId);
          await enqueueToolMessage(sessionId, {
            content: "User prefers dark mode",
            tags: ["topic:ui"],
            timestamp: new Date().toISOString(),
            store_method: "tool",
            sessionId: "test-session",
          });
          expect(hasPendingFlag(sessionId)).toBe(true);
          expect(readToolQueueFromDisk(sessionId)).toHaveLength(1);

          mockClient = createMockClient({
            retainResult: { success: true },
          });
          (mockClient!.retain as ReturnType<typeof mock>).mockImplementation(async () => ({
            success: true,
          }));

          register();

          const ctx = {
            ...makeCtx(),
            sessionManager: {
              ...makeCtx().sessionManager,
              getSessionFile: () => sessionPath,
            },
          } as unknown as ExtensionContext;

          await getHandler()("parse-and-upsert-session", ctx);

          // Auto queue should be cleared (session messages are already upserted)
          expect(hasPendingFlag(sessionId)).toBe(false);
          // Tool queue should be preserved (tool retains are separate documents,
          // not included in the session upsert; deleting them would cause data loss)
          expect(readToolQueueFromDisk(sessionId)).toHaveLength(1);
          expect(readToolQueueFromDisk(sessionId)[0]?.content).toBe("User prefers dark mode");
          expect(lastNotification?.message).toContain("Parsed and upserted");
        } finally {
          removePendingFlag(sessionId);
          clearSessionQueueState(sessionId);
        }
      });
    });
  });

  describe("toggle-retain subcommand", () => {
    it("toggles retention off, deletes queue files", async () => {
      const sessionId = "test-session-123";
      const { removePendingFlag, clearSessionQueueState, hasPendingFlag, touchPendingFlag } =
        await import("../src/queue");
      try {
        await touchPendingFlag(sessionId);
        expect(hasPendingFlag(sessionId)).toBe(true);

        register();
        await getHandler()("toggle-retain", makeCtx(sessionId));

        expect(hasPendingFlag(sessionId)).toBe(false);
        expect(lastNotification?.message).toContain("disabled");
        expect(appendedEntries).toHaveLength(1);
        expect(appendedEntries[0]?.data).toEqual({ retained: false });
      } finally {
        removePendingFlag(sessionId);
        clearSessionQueueState(sessionId);
      }
    });

    it("disable retention: metadata update and tool hiding happen before queue clear", async () => {
      const sessionId = "test-session-disable-order";
      const {
        enqueueToolMessage,

        removePendingFlag,
        clearSessionQueueState,
        hasPendingFlag,
        touchPendingFlag,
      } = await import("../src/queue");

      // Track ordering: record what exists when appendEntry and setActiveTools are called
      const orderingLog: Array<{ event: string; hadPending: boolean; hadToolEntries: boolean }> =
        [];

      try {
        // Set up queued state
        await touchPendingFlag(sessionId);
        await enqueueToolMessage(sessionId, {
          content: "Tool memory",
          tags: ["test"],
          store_method: "tool",
          timestamp: new Date().toISOString(),
          sessionId: "test-session",
        });
        expect(hasPendingFlag(sessionId)).toBe(true);
        expect(readToolQueueFromDisk(sessionId)).toHaveLength(1);

        sessionEntries = [
          { type: "custom", customType: "hindsight-meta", data: { retained: true } },
        ];

        // Override appendEntry to capture ordering at metadata update time
        mockPi.appendEntry = mock((customType: string, data?: unknown) => {
          appendedEntries.push({ customType, data });
          if (
            customType === "hindsight-meta" &&
            (data as Record<string, unknown>)?.retained === false
          ) {
            orderingLog.push({
              event: "appendEntry(retained:false)",
              hadPending: hasPendingFlag(sessionId),
              hadToolEntries: readToolQueueFromDisk(sessionId).length > 0,
            });
          }
        }) as typeof mockPi.appendEntry;

        // Override setActiveTools to capture ordering at tool-hiding time
        mockPi.setActiveTools = mock((names: string[]) => {
          mockActiveTools.length = 0;
          mockActiveTools.push(...names);
          if (!names.includes("hindsight_retain")) {
            orderingLog.push({
              event: "setActiveTools(hide_retain)",
              hadPending: hasPendingFlag(sessionId),
              hadToolEntries: readToolQueueFromDisk(sessionId).length > 0,
            });
          }
        }) as typeof mockPi.setActiveTools;

        register();
        await getHandler()("toggle-retain", makeCtx(sessionId));

        // Verify ordering: metadata update and tool hiding happened while queue still existed
        expect(orderingLog).toHaveLength(2);
        expect(orderingLog[0]?.event).toBe("appendEntry(retained:false)");
        expect(orderingLog[0]?.hadPending).toBe(true);
        expect(orderingLog[0]?.hadToolEntries).toBe(true);
        expect(orderingLog[1]?.event).toBe("setActiveTools(hide_retain)");
        expect(orderingLog[1]?.hadPending).toBe(true);
        expect(orderingLog[1]?.hadToolEntries).toBe(true);

        // After handler completes, queue should be cleared
        expect(hasPendingFlag(sessionId)).toBe(false);
        expect(readToolQueueFromDisk(sessionId)).toHaveLength(0);
        expect(lastNotification?.message).toContain("disabled");
      } finally {
        removePendingFlag(sessionId);
        clearSessionQueueState(sessionId);
      }
    });

    it("toggles retention on with confirm=yes and appends meta", async () => {
      const sessionId = "test-session-confirm-no-enable";
      const { removePendingFlag, clearSessionQueueState, hasPendingFlag } = await import(
        "../src/queue"
      );
      try {
        sessionEntries = [
          { type: "custom", customType: "hindsight-meta", data: { retained: false } },
        ];
        confirmResult = true;
        register();
        await getHandler()("toggle-retain", makeCtx(sessionId));
        expect(appendedEntries).toHaveLength(1);
        expect(appendedEntries[0]?.data).toEqual({ retained: true });
        // Pending marker is created before confirm prompt
        expect(hasPendingFlag(sessionId)).toBe(true);
        // Session retention is enabled even though parse-and-upsert fails (no session file)
        expect(lastNotification?.message).toContain("Session file not found");
      } finally {
        removePendingFlag(sessionId);
        clearSessionQueueState(sessionId);
      }
    });

    it("toggles retention on with confirm=no, still enables and marks pending", async () => {
      const sessionId = "test-session-confirm-no-enable";
      const { removePendingFlag, clearSessionQueueState, hasPendingFlag } = await import(
        "../src/queue"
      );
      try {
        sessionEntries = [
          { type: "custom", customType: "hindsight-meta", data: { retained: false } },
        ];
        confirmResult = false;
        register();
        await getHandler()("toggle-retain", makeCtx(sessionId));
        // Retention is enabled even when user declines immediate upsert
        expect(appendedEntries).toHaveLength(1);
        expect(appendedEntries[0]?.data).toEqual({ retained: true });
        // Session is marked dirty (pending marker was created before confirm prompt)
        expect(hasPendingFlag(sessionId)).toBe(true);
        expect(lastNotification?.message).toContain("enabled");
        expect(lastNotification?.message).toContain("next flush");
      } finally {
        removePendingFlag(sessionId);
        clearSessionQueueState(sessionId);
      }
    });

    it("confirm=yes with missing session file enables and leaves pending marker for retry", async () => {
      const sessionId = "test-session-confirm-yes-missing-file";
      const { removePendingFlag, clearSessionQueueState, hasPendingFlag } = await import(
        "../src/queue"
      );
      try {
        sessionEntries = [
          { type: "custom", customType: "hindsight-meta", data: { retained: false } },
        ];
        confirmResult = true;
        // getSessionFile returns null to simulate missing session file
        register();
        await getHandler()("toggle-retain", makeCtx(sessionId));
        // Retention is enabled
        expect(appendedEntries).toHaveLength(1);
        expect(appendedEntries[0]?.data).toEqual({ retained: true });
        // Pending marker remains for retry since upsert couldn't run
        expect(hasPendingFlag(sessionId)).toBe(true);
        expect(lastNotification?.message).toContain("Session file not found");
      } finally {
        removePendingFlag(sessionId);
        clearSessionQueueState(sessionId);
      }
    });

    it("toggles retention off with confirm=no, does not disable or delete queues", async () => {
      const sessionId = "test-session-confirm-no";
      const {
        enqueueToolMessage,

        removePendingFlag,
        clearSessionQueueState,
        hasPendingFlag,
        touchPendingFlag,
      } = await import("../src/queue");
      try {
        await touchPendingFlag(sessionId);
        await enqueueToolMessage(sessionId, {
          content: "Tool memory",
          tags: ["test"],
          store_method: "tool",
          timestamp: new Date().toISOString(),
          sessionId: "test-session",
        });
        expect(hasPendingFlag(sessionId)).toBe(true);
        expect(readToolQueueFromDisk(sessionId)).toHaveLength(1);

        sessionEntries = [
          { type: "custom", customType: "hindsight-meta", data: { retained: true } },
        ];
        confirmResult = false;
        register();
        await getHandler()("toggle-retain", makeCtx(sessionId));

        expect(appendedEntries).toHaveLength(0);
        expect(lastNotification?.message).toContain("Retention not disabled");
        expect(hasPendingFlag(sessionId)).toBe(true);
        expect(readToolQueueFromDisk(sessionId)).toHaveLength(1);
      } finally {
        removePendingFlag(sessionId);
        clearSessionQueueState(sessionId);
      }
    });

    it("preserves existing tags when toggling off", async () => {
      sessionEntries = [
        {
          type: "custom",
          customType: "hindsight-meta",
          data: { retained: true, tags: ["topic:ai"] },
        },
      ];
      register();
      await getHandler()("toggle-retain", makeCtx());
      expect(appendedEntries[0]?.data).toEqual({ retained: false, tags: ["topic:ai"] });
    });

    it("preserves existing tags when toggling on", async () => {
      sessionEntries = [
        {
          type: "custom",
          customType: "hindsight-meta",
          data: { retained: false, tags: ["topic:ai"] },
        },
      ];
      confirmResult = true;
      register();
      await getHandler()("toggle-retain", makeCtx());
      expect(appendedEntries[0]?.data).toEqual({ retained: true, tags: ["topic:ai"] });
    });

    it("restore hindsight_retain tool visibility when toggling on", async () => {
      // Start with retained=false — tool should be hidden
      sessionEntries = [
        { type: "custom", customType: "hindsight-meta", data: { retained: false } },
      ];
      register({ ...statusTestConfig, retainSessionsByDefault: false });

      // refreshToolVisibility reads the unified operational state + the
      // registered-tools list from runtime-state. These registerCommands
      // tests bypass session_start, so latch operational + record the
      // registered tools manually.
      markStartupReady();
      setRegisteredHindsightTools([
        "hindsight_set_extra_context",
        "hindsight_get_extra_context",
        "hindsight_retain",
        "hindsight_recall",
        "hindsight_reflect",
      ]);

      // Simulate session_start hiding the tool
      mockActiveTools.length = 0;
      mockActiveTools.push(
        "read",
        "bash",
        "edit",
        "write",
        "grep",
        "find",
        "ls",
        "hindsight_recall",
        "hindsight_reflect"
      );
      expect(mockPi.getActiveTools()).not.toContain("hindsight_retain");

      // Toggle retain on
      confirmResult = false;
      await getHandler()("toggle-retain", makeCtx());

      // Tool should be restored
      expect(mockPi.getActiveTools()).toContain("hindsight_retain");
    });

    it("uses retainSessionsByDefault=false as starting state", async () => {
      confirmResult = true;
      register({ ...statusTestConfig, retainSessionsByDefault: false });
      await getHandler()("toggle-retain", makeCtx());
      expect(appendedEntries[0]?.data).toEqual({ retained: true });
    });

    it("allows toggling on when requireExtraContextBeforeFlush is true and extra context not set", async () => {
      confirmResult = true;
      sessionEntries = [
        { type: "custom", customType: "hindsight-meta", data: { retained: false } },
      ];
      register({ ...statusTestConfig, requireExtraContextBeforeFlush: true });
      await getHandler()("toggle-retain", makeCtx());
      // Toggle-retain no longer blocks on missing extra context —
      // the guard only applies at upsert time.
      expect(appendedEntries).toHaveLength(1);
      expect(appendedEntries[0]?.data).toEqual({ retained: true });
    });

    it("allows toggling on when requireExtraContextBeforeFlush is true and extra context is set", async () => {
      confirmResult = true;
      sessionEntries = [
        {
          type: "custom",
          customType: "hindsight-meta",
          data: { retained: false, extraContext: "fiction" },
        },
      ];
      register({ ...statusTestConfig, requireExtraContextBeforeFlush: true });
      await getHandler()("toggle-retain", makeCtx());
      expect(appendedEntries).toHaveLength(1);
      expect(appendedEntries[0]?.data).toEqual({ retained: true, extraContext: "fiction" });
    });

    it("allows toggling on when requireExtraContextBeforeFlush is true and extra context is empty string", async () => {
      confirmResult = true;
      sessionEntries = [
        {
          type: "custom",
          customType: "hindsight-meta",
          data: { retained: false, extraContext: "" },
        },
      ];
      register({ ...statusTestConfig, requireExtraContextBeforeFlush: true });
      await getHandler()("toggle-retain", makeCtx());
      expect(appendedEntries).toHaveLength(1);
      expect(appendedEntries[0]?.data).toEqual({ retained: true, extraContext: "" });
    });

    it("allows toggling on when requireExtraContextBeforeFlush is true and no meta exists at all", async () => {
      confirmResult = true;
      sessionEntries = []; // no hindsight-meta entries
      register({
        ...statusTestConfig,
        requireExtraContextBeforeFlush: true,
        retainSessionsByDefault: false,
      });
      await getHandler()("toggle-retain", makeCtx());
      // Toggle-retain no longer blocks on missing extra context
      expect(appendedEntries).toHaveLength(1);
    });

    it("allows toggling on when requireExtraContextBeforeFlush is true and meta has no extraContext key", async () => {
      confirmResult = true;
      sessionEntries = [
        {
          type: "custom",
          customType: "hindsight-meta",
          data: { retained: false, tags: ["topic:ai"] },
        },
      ];
      register({ ...statusTestConfig, requireExtraContextBeforeFlush: true });
      await getHandler()("toggle-retain", makeCtx());
      // Toggle-retain no longer blocks on missing extra context
      expect(appendedEntries).toHaveLength(1);
    });
  });

  describe("tag subcommand", () => {
    it("adds a tag to session metadata", async () => {
      register();
      await getHandler()("tag my-tag", makeCtx());
      expect(lastNotification?.message).toContain('Tag "my-tag" added');
      expect(appendedEntries).toHaveLength(1);
      expect(appendedEntries[0]?.customType).toBe("hindsight-meta");
      expect(appendedEntries[0]?.data).toEqual({ tags: ["my-tag"] });
    });

    it("preserves existing retained state when adding tag", async () => {
      sessionEntries = [
        { type: "custom", customType: "hindsight-meta", data: { retained: false } },
      ];
      register();
      await getHandler()("tag my-tag", makeCtx());
      expect(appendedEntries[0]?.data).toEqual({ retained: false, tags: ["my-tag"] });
    });

    it("appends to existing tags", async () => {
      sessionEntries = [
        { type: "custom", customType: "hindsight-meta", data: { tags: ["existing"] } },
      ];
      register();
      await getHandler()("tag new-tag", makeCtx());
      expect(appendedEntries[0]?.data).toEqual({ tags: ["existing", "new-tag"] });
    });

    it("warns when tag already exists", async () => {
      sessionEntries = [
        { type: "custom", customType: "hindsight-meta", data: { tags: ["existing"] } },
      ];
      register();
      await getHandler()("tag existing", makeCtx());
      expect(lastNotification?.message).toContain('Tag "existing" already exists');
      expect(appendedEntries).toHaveLength(0);
    });

    it("warns when no tag provided", async () => {
      register();
      await getHandler()("tag", makeCtx());
      expect(lastNotification?.message).toContain("Usage");
      expect(appendedEntries).toHaveLength(0);
    });

    it("warns when only whitespace provided", async () => {
      register();
      await getHandler()("tag   ", makeCtx());
      expect(lastNotification?.message).toContain("Usage");
      expect(appendedEntries).toHaveLength(0);
    });
  });

  describe("remove-tag subcommand", () => {
    it("removes a tag from session metadata", async () => {
      sessionEntries = [
        { type: "custom", customType: "hindsight-meta", data: { tags: ["a", "b", "c"] } },
      ];
      register();
      await getHandler()("remove-tag b", makeCtx());
      expect(lastNotification?.message).toContain('Tag "b" removed');
      expect(appendedEntries[0]?.data).toEqual({ tags: ["a", "c"] });
    });

    it("preserves existing retained state when removing tag", async () => {
      sessionEntries = [
        { type: "custom", customType: "hindsight-meta", data: { retained: true, tags: ["a"] } },
      ];
      register();
      await getHandler()("remove-tag a", makeCtx());
      expect(appendedEntries[0]?.data).toEqual({ retained: true });
    });

    it("warns when tag not found", async () => {
      sessionEntries = [{ type: "custom", customType: "hindsight-meta", data: { tags: ["a"] } }];
      register();
      await getHandler()("remove-tag z", makeCtx());
      expect(lastNotification?.message).toContain('Tag "z" not found');
      expect(appendedEntries).toHaveLength(0);
    });

    it("warns when no tag provided", async () => {
      register();
      await getHandler()("remove-tag", makeCtx());
      expect(lastNotification?.message).toContain("Usage");
      expect(appendedEntries).toHaveLength(0);
    });

    it("warns when tag not found in empty tag list", async () => {
      register();
      await getHandler()("remove-tag any", makeCtx());
      expect(lastNotification?.message).toContain('Tag "any" not found');
      expect(appendedEntries).toHaveLength(0);
    });
  });

  describe("set-extra-context subcommand", () => {
    it("sets extra context with text args", async () => {
      register();
      await getHandler()("set-extra-context This is fiction", makeCtx());
      expect(lastNotification?.message).toContain("Extra context set");
      expect(appendedEntries).toHaveLength(1);
      expect(appendedEntries[0]?.customType).toBe("hindsight-meta");
      expect(appendedEntries[0]?.data).toEqual({ extraContext: "This is fiction" });
    });

    it("sets extra context to empty string (satisfies flush guard)", async () => {
      register();
      await getHandler()("set-extra-context", makeCtx());
      expect(lastNotification?.message).toContain("No extra context needed");
      expect(appendedEntries).toHaveLength(1);
      expect(appendedEntries[0]?.data).toEqual({ extraContext: "" });
    });

    it("preserves existing retained state when setting extra context", async () => {
      sessionEntries = [
        { type: "custom", customType: "hindsight-meta", data: { retained: false } },
      ];
      register();
      await getHandler()("set-extra-context fiction session", makeCtx());
      expect(appendedEntries[0]?.data).toEqual({
        retained: false,
        extraContext: "fiction session",
      });
    });

    it("preserves existing tags when setting extra context", async () => {
      sessionEntries = [
        { type: "custom", customType: "hindsight-meta", data: { tags: ["topic:ai"] } },
      ];
      register();
      await getHandler()("set-extra-context test", makeCtx());
      expect(appendedEntries[0]?.data).toEqual({ tags: ["topic:ai"], extraContext: "test" });
    });

    it("replaces existing extra context", async () => {
      sessionEntries = [
        { type: "custom", customType: "hindsight-meta", data: { extraContext: "old" } },
      ];
      register();
      await getHandler()("set-extra-context new context", makeCtx());
      expect(appendedEntries[0]?.data).toEqual({ extraContext: "new context" });
    });

    it("preserves internal newlines/multiline whitespace in the argument", async () => {
      // Regression: argument parsing must only use whitespace to identify the
      // first subcommand token; it must not collapse internal whitespace or
      // newlines (e.g. inserted via Shift+Return) in the remaining args.
      register();
      // "line 1\nline 2" with a literal newline between the two lines.
      await getHandler()("set-extra-context line 1\nline 2", makeCtx());
      expect(appendedEntries).toHaveLength(1);
      expect(appendedEntries[0]?.data).toEqual({ extraContext: "line 1\nline 2" });
    });

    it("preserves multiple spaces and tabs inside the argument", async () => {
      // Regression: internal whitespace runs must not be collapsed to single
      // spaces. Multiple spaces and tabs are significant inside extra context.
      register();
      await getHandler()("set-extra-context line   1\tline\t\t2", makeCtx());
      expect(appendedEntries[0]?.data).toEqual({ extraContext: "line   1\tline\t\t2" });
    });

    it("trims only leading/trailing whitespace, preserving internal newlines", async () => {
      // The set-extra-context handler itself trims boundaries; command parsing
      // must hand it the internal-whitespace-preserving string (then the
      // handler trims). Leading/trailing newlines/whitespace are dropped.
      register();
      await getHandler()("set-extra-context   \n  line 1\nline 2  \n  ", makeCtx());
      expect(appendedEntries[0]?.data).toEqual({ extraContext: "line 1\nline 2" });
    });
  });

  describe("status with queue count", () => {
    it("shows queued messages count when session is active", async () => {
      const sessionId = "test-session-123";
      const { removePendingFlag, clearSessionQueueState, touchPendingFlag } = await import(
        "../src/queue"
      );
      try {
        await touchPendingFlag(sessionId);
        register();
        await getHandler()("status", makeCtx());
        expect(lastNotification?.message).toContain("Queued documents: 1");
      } finally {
        removePendingFlag(sessionId);
        clearSessionQueueState(sessionId);
      }
    });

    it("shows queued messages: 0 when queue is empty", async () => {
      register();
      await getHandler()("status", makeCtx());
      expect(lastNotification?.message).toContain("Queued documents: 0");
    });

    it("does not show queued messages when no session", async () => {
      register();
      await getHandler()("status", makeCtx(null));
      expect(lastNotification?.message).not.toContain("Queued messages");
    });
  });

  describe("status with retention and tags", () => {
    it("shows retained: yes by default", async () => {
      register();
      await getHandler()("status", makeCtx());
      expect(lastNotification?.message).toContain("Retained: yes");
      expect(lastNotification?.message).toContain("Tags: none");
    });

    it("shows retained: no when toggled off", async () => {
      sessionEntries = [
        { type: "custom", customType: "hindsight-meta", data: { retained: false } },
      ];
      register();
      await getHandler()("status", makeCtx());
      expect(lastNotification?.message).toContain("Retained: no");
    });

    it("shows retained: no when retainSessionsByDefault is false", async () => {
      register({ ...statusTestConfig, retainSessionsByDefault: false });
      await getHandler()("status", makeCtx());
      expect(lastNotification?.message).toContain("Retained: no");
    });

    it("shows tags from metadata", async () => {
      sessionEntries = [
        { type: "custom", customType: "hindsight-meta", data: { tags: ["topic:ai", "project:x"] } },
      ];
      register();
      await getHandler()("status", makeCtx());
      expect(lastNotification?.message).toContain("Tags: topic:ai, project:x");
    });
  });

  describe("flush subcommand", () => {
    it("errors when Hindsight not configured", async () => {
      register(statusTestConfig, null);
      await getHandler()("flush", makeCtx());
      expect(lastNotification?.message).toContain("Hindsight not configured");
    });

    it("errors when no active session", async () => {
      register();
      await getHandler()("flush", makeCtx(null));
      expect(lastNotification?.message).toContain("No active session");
    });

    it("notifies when no active session", async () => {
      register();
      await getHandler()("flush", makeCtx());
      expect(lastNotification?.message).toContain("No active session");
    });

    it("flushes queued messages on success", async () => {
      const sessionId = "test-session-123";
      const { removePendingFlag, clearSessionQueueState, hasPendingFlag, touchPendingFlag } =
        await import("../src/queue");
      const { withTempDir, writeSessionFile } = await import("./fixtures");
      try {
        await touchPendingFlag(sessionId);
        expect(hasPendingFlag(sessionId)).toBe(true);

        let flushCalled = false;
        mockClient = createMockClient();
        (mockClient!.retain as ReturnType<typeof mock>).mockImplementation(async () => {
          flushCalled = true;
          return { success: true };
        });

        register();
        await withTempDir(async (tmpDir) => {
          const sessionPath = writeSessionFile(tmpDir, sessionId);
          const ctx = {
            ...makeCtx(),
            sessionManager: {
              ...makeCtx().sessionManager,
              getSessionFile: () => sessionPath,
            },
          };
          await getHandler()("flush", ctx);
        });
        expect(flushCalled).toBe(true);
        expect(lastNotification?.message).toContain("Parsed and upserted");
      } finally {
        removePendingFlag(sessionId);
        clearSessionQueueState(sessionId);
      }
    });

    it("shows error on flush failure", async () => {
      const sessionId = "test-session-123";
      const { removePendingFlag, clearSessionQueueState, touchPendingFlag } = await import(
        "../src/queue"
      );
      const { withTempDir, writeSessionFile } = await import("./fixtures");
      try {
        await touchPendingFlag(sessionId);

        mockClient = createMockClient();
        (mockClient!.retain as ReturnType<typeof mock>).mockImplementation(async () => ({
          success: false,
          error: "Server error",
        }));

        register();
        await withTempDir(async (tmpDir) => {
          const sessionPath = writeSessionFile(tmpDir, sessionId);
          const ctx = {
            ...makeCtx(),
            sessionManager: {
              ...makeCtx().sessionManager,
              getSessionFile: () => sessionPath,
            },
          };
          await getHandler()("flush", ctx);
        });
        expect(lastNotification?.message).toContain("error");
      } finally {
        removePendingFlag(sessionId);
        clearSessionQueueState(sessionId);
      }
    });
  });

  describe("flush-pending subcommand", () => {
    it("errors when Hindsight not configured", async () => {
      register(statusTestConfig, null);
      await getHandler()("flush-pending", makeCtx());
      expect(lastNotification?.message).toContain("Hindsight not configured");
    });

    it("notifies no pending changes when queue is empty", async () => {
      register();
      await getHandler()("flush-pending", makeCtx());
      expect(lastNotification?.message).toContain("No pending changes");
    });

    it("cancels when user declines confirmation", async () => {
      const { touchPendingFlag, removePendingFlag, clearSessionQueueState } = await import(
        "../src/queue"
      );
      const sessionId = "test-flush-pending-cancel";
      try {
        await touchPendingFlag(sessionId);
        confirmResult = false;
        register();
        await getHandler()("flush-pending", makeCtx());
        expect(lastNotification?.message).toContain("Flush cancelled");
      } finally {
        removePendingFlag(sessionId);
        clearSessionQueueState(sessionId);
      }
    });

    it("detects tool-queue-only sessions as pending work", async () => {
      const { enqueueToolMessage, clearSessionQueueState } = await import("../src/queue");
      const sessionId = "test-flush-pending-tool-only";
      try {
        await enqueueToolMessage(sessionId, {
          content: "tool fact",
          timestamp: "2024-01-01T00:00:00Z",
          store_method: "tool",
          sessionId: "test-session",
        });
        confirmResult = false;
        register();
        await getHandler()("flush-pending", makeCtx());
        expect(lastNotification?.message).toContain("Flush cancelled");
      } finally {
        clearSessionQueueState(sessionId);
      }
    });

    it("flushes tool-queue-only session and clears queue", async () => {
      const { enqueueToolMessage, removePendingFlag, clearSessionQueueState } = await import(
        "../src/queue"
      );
      const sessionId = "test-flush-pending-tool-flush";
      try {
        await enqueueToolMessage(sessionId, {
          content: "tool fact",
          timestamp: "2024-01-01T00:00:00Z",
          store_method: "tool",
          sessionId: "test-session",
        });

        mockClient = createMockClient();
        confirmResult = true;
        register();
        await getHandler()("flush-pending", makeCtx());

        expect(mockClient!.retainBatch).toHaveBeenCalled();
        expect(readToolQueueFromDisk(sessionId)).toHaveLength(0);
      } finally {
        removePendingFlag(sessionId);
        clearSessionQueueState(sessionId);
      }
    });

    it("prefixes tool-queue-only flush with `[<id> - <name>]` using SessionInfo.name (no JSONL parse)", async () => {
      // Regression (perf): a tool-queue-only session (no pending marker) must
      // derive its per-session prefix from SessionInfo.name (collected by
      // SessionManager.listAll()) WITHOUT re-parsing the session JSONL. With an
      // explicit session_info name, the prefix is `[<id> - <name>]`.
      const { enqueueToolMessage, removePendingFlag, clearSessionQueueState } = await import(
        "../src/queue"
      );
      const { getAgentDir } = await import("@earendil-works/pi-coding-agent");
      const { mkdirSync, writeFileSync, rmSync } = await import("node:fs");
      const { join } = await import("node:path");

      const sessionName = "Tool queue only session";
      const sessionId = `test-flp-tool-only-name-${Date.now()}`;
      const sessionDir = join(getAgentDir(), "sessions", "--test--");
      const sessionPath = join(sessionDir, `${sessionId}.jsonl`);
      const lines = [
        JSON.stringify({
          type: "session",
          id: sessionId,
          timestamp: new Date().toISOString(),
          cwd: "/test",
        }),
        JSON.stringify({ type: "session_info", name: sessionName }),
        JSON.stringify({ type: "message", message: { role: "user", content: "hello" } }),
      ];
      try {
        mkdirSync(sessionDir, { recursive: true });
        writeFileSync(sessionPath, `${lines.join("\n")}\n`, "utf8");
        // NO touchPendingFlag — tool-queue-only.
        await enqueueToolMessage(sessionId, {
          content: "tool fact",
          timestamp: "2024-01-01T00:00:00Z",
          store_method: "tool",
          sessionId: "test-session",
        });

        const notifyHistory: { message: string; type: string }[] = [];
        const ctx = {
          ...makeCtx(),
          ui: {
            ...makeCtx().ui,
            notify: mock((message: string, type: string) => {
              notifyHistory.push({ message, type });
              lastNotification = { message, type };
            }),
          },
        } as unknown as ExtensionContext;

        confirmResult = true;
        register();
        await getHandler()("flush-pending", ctx);

        const perSession = notifyHistory.find((n) => n.message.includes("Flushed"));
        expect(perSession).toBeDefined();
        expect(perSession!.message.startsWith(`[${sessionId} - ${sessionName}]\n`)).toBe(true);
        expect(perSession!.message).toContain("Flushed 1 tool entries");
      } finally {
        removePendingFlag(sessionId);
        clearSessionQueueState(sessionId);
        try {
          rmSync(sessionPath, { force: true });
        } catch {}
      }
    });

    it("prefixes tool-queue-only flush with `[<id>]` when SessionInfo has no explicit name (no JSONL parse)", async () => {
      // Regression (perf + behavior): a tool-queue-only session whose file has
      // NO session_info name (only a first user message) must NOT parse the
      // JSONL to derive a name for the prefix. SessionInfo.name is undefined
      // (listAll only records the explicit session_info name), so the cheap
      // prefix is `[<id>]` — NOT `[<id> - <first message>]` (which would require
      // a parse). This is the observable proof that the JSONL is not parsed.
      const { enqueueToolMessage, removePendingFlag, clearSessionQueueState } = await import(
        "../src/queue"
      );
      const { getAgentDir } = await import("@earendil-works/pi-coding-agent");
      const { mkdirSync, writeFileSync, rmSync } = await import("node:fs");
      const { join } = await import("node:path");

      const firstMessage = "How do I configure auto-recall?";
      const sessionId = `test-flp-tool-only-noid-${Date.now()}`;
      const sessionDir = join(getAgentDir(), "sessions", "--test--");
      const sessionPath = join(sessionDir, `${sessionId}.jsonl`);
      const lines = [
        JSON.stringify({
          type: "session",
          id: sessionId,
          timestamp: new Date().toISOString(),
          cwd: "/test",
        }),
        // NOTE: no `session_info` entry — SessionInfo.name will be undefined.
        JSON.stringify({ type: "message", message: { role: "user", content: firstMessage } }),
      ];
      try {
        mkdirSync(sessionDir, { recursive: true });
        writeFileSync(sessionPath, `${lines.join("\n")}\n`, "utf8");
        // NO touchPendingFlag — tool-queue-only.
        await enqueueToolMessage(sessionId, {
          content: "tool fact",
          timestamp: "2024-01-01T00:00:00Z",
          store_method: "tool",
          sessionId: "test-session",
        });

        const notifyHistory: { message: string; type: string }[] = [];
        const ctx = {
          ...makeCtx(),
          ui: {
            ...makeCtx().ui,
            notify: mock((message: string, type: string) => {
              notifyHistory.push({ message, type });
              lastNotification = { message, type };
            }),
          },
        } as unknown as ExtensionContext;

        confirmResult = true;
        register();
        await getHandler()("flush-pending", ctx);

        const perSession = notifyHistory.find((n) => n.message.includes("Flushed"));
        expect(perSession).toBeDefined();
        // Cheap prefix is just the id — the first user message is NOT used
        // (that would require parsing the JSONL, which we deliberately skip).
        expect(perSession!.message.startsWith(`[${sessionId}]\n`)).toBe(true);
        expect(perSession!.message).not.toContain(firstMessage);
        expect(perSession!.message).not.toContain(`[${sessionId} - ${firstMessage}]`);
        expect(perSession!.message).toContain("Flushed 1 tool entries");
      } finally {
        removePendingFlag(sessionId);
        clearSessionQueueState(sessionId);
        try {
          rmSync(sessionPath, { force: true });
        } catch {}
      }
    });

    it("reports error when pending session not found", async () => {
      const { touchPendingFlag, removePendingFlag, clearSessionQueueState } = await import(
        "../src/queue"
      );
      const sessionId = `test-missing-session-${Date.now()}`;
      try {
        await touchPendingFlag(sessionId);
        confirmResult = true;
        register();
        await getHandler()("flush-pending", makeCtx());

        // Per-session notification includes the session ID and reason
        expect(lastNotification?.message).toContain(sessionId);
        expect(lastNotification?.message).toContain("session file not found");
        // No final summary notification
      } finally {
        removePendingFlag(sessionId);
        clearSessionQueueState(sessionId);
      }
    });

    it("flushes tool queue even when session file is missing", async () => {
      const { enqueueToolMessage, touchPendingFlag, removePendingFlag, clearSessionQueueState } =
        await import("../src/queue");
      const sessionId = `test-missing-session-with-tool-${Date.now()}`;
      try {
        // Create both a pending marker (no session file) and a tool queue entry
        await touchPendingFlag(sessionId);
        await enqueueToolMessage(sessionId, {
          content: "tool fact",
          timestamp: "2024-01-01T00:00:00Z",
          store_method: "tool",
          sessionId: "test-session",
        });

        mockClient = createMockClient();
        confirmResult = true;
        register();
        await getHandler()("flush-pending", makeCtx());

        // Per-session error notification for missing session file
        // (may be overwritten by subsequent tool queue notification)
        // Tool queue should still have been flushed
        expect(mockClient!.retainBatch).toHaveBeenCalled();
        expect(readToolQueueFromDisk(sessionId)).toHaveLength(0);
      } finally {
        removePendingFlag(sessionId);
        clearSessionQueueState(sessionId);
      }
    });

    it("prefixes successful per-session flush with `[<id> - <name>]`", async () => {
      // Regression: per-session notifications emitted while running
      // /hindsight flush-pending are prefixed with a `[<sessionid> - <name>]`
      // header line, then the existing message on the following line.
      const { touchPendingFlag, removePendingFlag, clearSessionQueueState } = await import(
        "../src/queue"
      );
      const { getAgentDir } = await import("@earendil-works/pi-coding-agent");
      const { mkdirSync, writeFileSync } = await import("node:fs");
      const { join } = await import("node:path");

      const sessionName = "Refactor retention flow";
      const sessionId = `test-flp-prefix-success-${Date.now()}`;
      // SessionManager.listAll() enumerates <agentDir>/sessions/<dir>/*.jsonl
      // and derives the name from `session_info` entries.
      const sessionDir = join(getAgentDir(), "sessions", "--test--");
      const sessionPath = join(sessionDir, `${sessionId}.jsonl`);
      const lines = [
        JSON.stringify({
          type: "session",
          id: sessionId,
          timestamp: new Date().toISOString(),
          cwd: "/test",
        }),
        JSON.stringify({ type: "session_info", name: sessionName }),
        JSON.stringify({
          type: "custom",
          customType: "hindsight-meta",
          data: { retained: true },
        }),
        JSON.stringify({
          type: "message",
          message: { role: "user", content: "hello" },
        }),
      ];
      try {
        mkdirSync(sessionDir, { recursive: true });
        writeFileSync(sessionPath, `${lines.join("\n")}\n`, "utf8");
        await touchPendingFlag(sessionId);

        const notifyHistory: { message: string; type: string }[] = [];
        const ctx = {
          ...makeCtx(),
          ui: {
            ...makeCtx().ui,
            notify: mock((message: string, type: string) => {
              notifyHistory.push({ message, type });
              lastNotification = { message, type };
            }),
          },
        } as unknown as ExtensionContext;

        (mockClient!.retain as ReturnType<typeof mock>).mockImplementation(async () => ({
          success: true,
        }));
        confirmResult = true;
        register();
        await getHandler()("flush-pending", ctx);

        // The per-session success message is prefixed with the session header
        const perSession = notifyHistory.find((n) => n.message.includes("Parsed and upserted"));
        expect(perSession).toBeDefined();
        expect(perSession!.message.startsWith(`[${sessionId} - ${sessionName}]\n`)).toBe(true);
        expect(perSession!.message).toContain("Parsed and upserted 1 messages");
        expect(perSession!.type).toBe("info");
        // Aggregate messages are NOT prefixed
        const aggregate = notifyHistory.find((n) => n.message.includes("Flushing"));
        expect(aggregate?.message.startsWith("[")).toBe(false);
        expect(mockClient!.retain).toHaveBeenCalled();
      } finally {
        removePendingFlag(sessionId);
        clearSessionQueueState(sessionId);
        try {
          // best-effort cleanup of the real session file we wrote
          const { rmSync } = await import("node:fs");
          rmSync(sessionPath, { force: true });
        } catch {}
      }
    });

    it("derives the per-session prefix name from the first user message when no session_info name", async () => {
      // Regression: the flush-pending per-session prefix must use the same name
      // derivation as every other flush path (explicit session_info name → first
      // user message → Untitled). A session with NO `session_info` name but a
      // first user message must show that message as the name, not Untitled.
      const { touchPendingFlag, removePendingFlag, clearSessionQueueState } = await import(
        "../src/queue"
      );
      const { getAgentDir } = await import("@earendil-works/pi-coding-agent");
      const { mkdirSync, writeFileSync, rmSync } = await import("node:fs");
      const { join } = await import("node:path");

      const firstMessage = "How do I configure auto-recall?";
      const sessionId = `test-flp-prefix-firstmsg-${Date.now()}`;
      const sessionDir = join(getAgentDir(), "sessions", "--test--");
      const sessionPath = join(sessionDir, `${sessionId}.jsonl`);
      const lines = [
        JSON.stringify({
          type: "session",
          id: sessionId,
          timestamp: new Date().toISOString(),
          cwd: "/test",
        }),
        // NOTE: no `session_info` entry — name must be derived from the first
        // user message via getSessionNameFromEntries, mirroring normal flush.
        JSON.stringify({
          type: "custom",
          customType: "hindsight-meta",
          data: { retained: true },
        }),
        JSON.stringify({
          type: "message",
          message: { role: "user", content: firstMessage },
        }),
      ];
      try {
        mkdirSync(sessionDir, { recursive: true });
        writeFileSync(sessionPath, `${lines.join("\n")}\n`, "utf8");
        await touchPendingFlag(sessionId);

        const notifyHistory: { message: string; type: string }[] = [];
        const ctx = {
          ...makeCtx(),
          ui: {
            ...makeCtx().ui,
            notify: mock((message: string, type: string) => {
              notifyHistory.push({ message, type });
              lastNotification = { message, type };
            }),
          },
        } as unknown as ExtensionContext;

        (mockClient!.retain as ReturnType<typeof mock>).mockImplementation(async () => ({
          success: true,
        }));
        confirmResult = true;
        register();
        await getHandler()("flush-pending", ctx);

        const perSession = notifyHistory.find((n) => n.message.includes("Parsed and upserted"));
        expect(perSession).toBeDefined();
        // Prefix uses the first user message as the session name (not Untitled)
        expect(perSession!.message.startsWith(`[${sessionId} - ${firstMessage}]\n`)).toBe(true);
        expect(perSession!.message).not.toContain(`[${sessionId} - Untitled]`);
        expect(perSession!.message).toContain("Parsed and upserted 1 messages");
        expect(mockClient!.retain).toHaveBeenCalled();
      } finally {
        removePendingFlag(sessionId);
        clearSessionQueueState(sessionId);
        try {
          rmSync(sessionPath, { force: true });
        } catch {}
      }
    });

    it("prefixes warning per-session notifications (retention disabled) with `[<id> - <name>]`", async () => {
      // Regression warning path: a non-retained session still gets the
      // `[<id> - <name>]` prefix ahead of the "Session does not allow retention"
      // message emitted by the low-level parser/upserter during flush-pending.
      const { touchPendingFlag, removePendingFlag, clearSessionQueueState } = await import(
        "../src/queue"
      );
      const { getAgentDir } = await import("@earendil-works/pi-coding-agent");
      const { mkdirSync, writeFileSync, rmSync } = await import("node:fs");
      const { join } = await import("node:path");

      const sessionName = "Scratch session";
      const sessionId = `test-flp-prefix-warn-${Date.now()}`;
      const sessionDir = join(getAgentDir(), "sessions", "--test--");
      const sessionPath = join(sessionDir, `${sessionId}.jsonl`);
      const lines = [
        JSON.stringify({
          type: "session",
          id: sessionId,
          timestamp: new Date().toISOString(),
          cwd: "/test",
        }),
        JSON.stringify({ type: "session_info", name: sessionName }),
        JSON.stringify({
          type: "custom",
          customType: "hindsight-meta",
          data: { retained: false },
        }),
        JSON.stringify({
          type: "message",
          message: { role: "user", content: "hello" },
        }),
      ];
      try {
        mkdirSync(sessionDir, { recursive: true });
        writeFileSync(sessionPath, `${lines.join("\n")}\n`, "utf8");
        await touchPendingFlag(sessionId);

        const notifyHistory: { message: string; type: string }[] = [];
        const ctx = {
          ...makeCtx(),
          ui: {
            ...makeCtx().ui,
            notify: mock((message: string, type: string) => {
              notifyHistory.push({ message, type });
              lastNotification = { message, type };
            }),
          },
        } as unknown as ExtensionContext;

        mockClient = createMockClient();
        confirmResult = true;
        register();
        await getHandler()("flush-pending", ctx);

        const warned = notifyHistory.find((n) => n.message.includes("does not allow retention"));
        expect(warned).toBeDefined();
        expect(warned!.message.startsWith(`[${sessionId} - ${sessionName}]\n`)).toBe(true);
        expect(warned!.message).toContain("does not allow retention");
        expect(warned!.type).toBe("warning");
        // No upsert should have happened for a non-retained session
        expect(mockClient!.retain).not.toHaveBeenCalled();
      } finally {
        removePendingFlag(sessionId);
        clearSessionQueueState(sessionId);
        try {
          rmSync(sessionPath, { force: true });
        } catch {}
      }
    });

    it("falls back to 'Untitled' in the per-session prefix when name is missing", async () => {
      // Missing session (no session file in the map): the prefix still carries
      // the session id and uses 'Untitled', with the error body on the next line.
      const { touchPendingFlag, removePendingFlag, clearSessionQueueState } = await import(
        "../src/queue"
      );
      const sessionId = `test-flp-prefix-untitled-${Date.now()}`;
      try {
        await touchPendingFlag(sessionId);

        const notifyHistory: { message: string; type: string }[] = [];
        const ctx = {
          ...makeCtx(),
          ui: {
            ...makeCtx().ui,
            notify: mock((message: string, type: string) => {
              notifyHistory.push({ message, type });
              lastNotification = { message, type };
            }),
          },
        } as unknown as ExtensionContext;

        mockClient = createMockClient();
        confirmResult = true;
        register();
        await getHandler()("flush-pending", ctx);

        const errored = notifyHistory.find((n) => n.message.includes("session file not found"));
        expect(errored).toBeDefined();
        expect(errored!.message.startsWith(`[${sessionId} - Untitled]\n`)).toBe(true);
        expect(errored!.message).toContain("session file not found");
        expect(errored!.type).toBe("error");
      } finally {
        removePendingFlag(sessionId);
        clearSessionQueueState(sessionId);
      }
    });

    it("flushAllPending autoFlush suppresses not-retained block warnings in normal mode", async () => {
      // Regression: the `startup` lifecycle pending flush passes autoFlush: true,
      // so a not-retained pending session must NOT emit "Session does not allow
      // retention" outside debug mode (quiet auto-flush semantics).
      const { touchPendingFlag, removePendingFlag, clearSessionQueueState } = await import(
        "../src/queue"
      );
      const { getAgentDir } = await import("@earendil-works/pi-coding-agent");
      const { mkdirSync, writeFileSync, rmSync } = await import("node:fs");
      const { join } = await import("node:path");
      const { flushAllPending } = await import("../src/commands/session");

      const sessionId = `test-flp-autoflush-notretained-${Date.now()}`;
      const sessionDir = join(getAgentDir(), "sessions", "--test--");
      const sessionPath = join(sessionDir, `${sessionId}.jsonl`);
      const lines = [
        JSON.stringify({
          type: "session",
          id: sessionId,
          timestamp: new Date().toISOString(),
          cwd: "/test",
        }),
        JSON.stringify({ type: "session_info", name: "Not retained" }),
        JSON.stringify({
          type: "custom",
          customType: "hindsight-meta",
          data: { retained: false },
        }),
        JSON.stringify({
          type: "message",
          message: { role: "user", content: "hello" },
        }),
      ];
      try {
        mkdirSync(sessionDir, { recursive: true });
        writeFileSync(sessionPath, `${lines.join("\n")}\n`, "utf8");
        await touchPendingFlag(sessionId);

        const notifyHistory: { message: string; type: string }[] = [];
        const ctx = {
          ...makeCtx(),
          ui: {
            ...makeCtx().ui,
            notify: mock((message: string, type: string) => {
              notifyHistory.push({ message, type });
            }),
          },
        } as unknown as ExtensionContext;

        const client = createMockClient();
        await flushAllPending({ ...statusTestConfig, debug: false }, client, ctx, {
          autoFlush: true,
          notifyNoWork: false,
        });

        // No block warning, no success, no aggregate "Flushing" in normal mode.
        expect(notifyHistory.some((n) => n.message.includes("does not allow retention"))).toBe(
          false
        );
        expect(notifyHistory.some((n) => n.message.includes("Parsed and upserted"))).toBe(false);
        expect(notifyHistory.some((n) => n.message.includes("Flushing"))).toBe(false);
      } finally {
        removePendingFlag(sessionId);
        clearSessionQueueState(sessionId);
        try {
          rmSync(sessionPath, { force: true });
        } catch {}
      }
    });

    it("flushAllPending autoFlush shows not-retained block warnings in debug mode", async () => {
      // In debug mode the startup pending flush surfaces the diagnostic block
      // warning (consistent with other auto-flushes) and the aggregate "Flushing"
      // info, but still no success (the not-retained session is blocked).
      const { touchPendingFlag, removePendingFlag, clearSessionQueueState } = await import(
        "../src/queue"
      );
      const { getAgentDir } = await import("@earendil-works/pi-coding-agent");
      const { mkdirSync, writeFileSync, rmSync } = await import("node:fs");
      const { join } = await import("node:path");
      const { flushAllPending } = await import("../src/commands/session");

      const sessionId = `test-flp-autoflush-debug-${Date.now()}`;
      const sessionDir = join(getAgentDir(), "sessions", "--test--");
      const sessionPath = join(sessionDir, `${sessionId}.jsonl`);
      const lines = [
        JSON.stringify({
          type: "session",
          id: sessionId,
          timestamp: new Date().toISOString(),
          cwd: "/test",
        }),
        JSON.stringify({ type: "session_info", name: "Not retained" }),
        JSON.stringify({
          type: "custom",
          customType: "hindsight-meta",
          data: { retained: false },
        }),
        JSON.stringify({
          type: "message",
          message: { role: "user", content: "hello" },
        }),
      ];
      try {
        mkdirSync(sessionDir, { recursive: true });
        writeFileSync(sessionPath, `${lines.join("\n")}\n`, "utf8");
        await touchPendingFlag(sessionId);

        const notifyHistory: { message: string; type: string }[] = [];
        const ctx = {
          ...makeCtx(),
          ui: {
            ...makeCtx().ui,
            notify: mock((message: string, type: string) => {
              notifyHistory.push({ message, type });
            }),
          },
        } as unknown as ExtensionContext;

        const client = createMockClient();
        await flushAllPending({ ...statusTestConfig, debug: true }, client, ctx, {
          autoFlush: true,
          notifyNoWork: false,
        });

        const warned = notifyHistory.find((n) => n.message.includes("does not allow retention"));
        expect(warned).toBeDefined();
        expect(warned!.message.startsWith(`[${sessionId} - Not retained]\n`)).toBe(true);
        expect(warned!.type).toBe("warning");
        // Aggregate "Flushing" is shown in debug.
        expect(notifyHistory.some((n) => n.message.includes("Flushing"))).toBe(true);
        // Still no success (blocked).
        expect(notifyHistory.some((n) => n.message.includes("Parsed and upserted"))).toBe(false);
      } finally {
        removePendingFlag(sessionId);
        clearSessionQueueState(sessionId);
        try {
          rmSync(sessionPath, { force: true });
        } catch {}
      }
    });

    it("flushAllPending autoFlush suppresses No messages to parse for an empty pending session in normal mode", async () => {
      // Regression: a retained pending session with zero retainable messages hits
      // the messages.length === 0 path in parseAndUpsertSession. In auto-flush mode
      // (startup), the routine "No messages to parse" info must be suppressed
      // outside debug mode (quiet startup semantics).
      const { touchPendingFlag, removePendingFlag, clearSessionQueueState } = await import(
        "../src/queue"
      );
      const { getAgentDir } = await import("@earendil-works/pi-coding-agent");
      const { mkdirSync, writeFileSync, rmSync } = await import("node:fs");
      const { join } = await import("node:path");
      const { flushAllPending } = await import("../src/commands/session");

      const sessionId = `test-flp-autoflush-nomessages-${Date.now()}`;
      const sessionDir = join(getAgentDir(), "sessions", "--test--");
      const sessionPath = join(sessionDir, `${sessionId}.jsonl`);
      // Retained session with NO messages -> messages.length === 0 path.
      const lines = [
        JSON.stringify({
          type: "session",
          id: sessionId,
          timestamp: new Date().toISOString(),
          cwd: "/test",
        }),
        JSON.stringify({ type: "session_info", name: "Empty retained" }),
        JSON.stringify({
          type: "custom",
          customType: "hindsight-meta",
          data: { retained: true },
        }),
      ];
      try {
        mkdirSync(sessionDir, { recursive: true });
        writeFileSync(sessionPath, `${lines.join("\n")}\n`, "utf8");
        await touchPendingFlag(sessionId);

        const notifyHistory: { message: string; type: string }[] = [];
        const ctx = {
          ...makeCtx(),
          ui: {
            ...makeCtx().ui,
            notify: mock((message: string, type: string) => {
              notifyHistory.push({ message, type });
            }),
          },
        } as unknown as ExtensionContext;

        const client = createMockClient();
        await flushAllPending({ ...statusTestConfig, debug: false }, client, ctx, {
          autoFlush: true,
          notifyNoWork: false,
        });

        expect(notifyHistory.some((n) => n.message.includes("No messages to parse"))).toBe(false);
        // Aggregate "Flushing" is also suppressed in normal auto-flush mode.
        expect(notifyHistory.some((n) => n.message.includes("Flushing"))).toBe(false);
      } finally {
        removePendingFlag(sessionId);
        clearSessionQueueState(sessionId);
        try {
          rmSync(sessionPath, { force: true });
        } catch {}
      }
    });

    it("flushAllPending autoFlush shows No messages to parse in debug mode", async () => {
      const { touchPendingFlag, removePendingFlag, clearSessionQueueState } = await import(
        "../src/queue"
      );
      const { getAgentDir } = await import("@earendil-works/pi-coding-agent");
      const { mkdirSync, writeFileSync, rmSync } = await import("node:fs");
      const { join } = await import("node:path");
      const { flushAllPending } = await import("../src/commands/session");

      const sessionId = `test-flp-autoflush-nomessages-debug-${Date.now()}`;
      const sessionDir = join(getAgentDir(), "sessions", "--test--");
      const sessionPath = join(sessionDir, `${sessionId}.jsonl`);
      const lines = [
        JSON.stringify({
          type: "session",
          id: sessionId,
          timestamp: new Date().toISOString(),
          cwd: "/test",
        }),
        JSON.stringify({ type: "session_info", name: "Empty retained" }),
        JSON.stringify({
          type: "custom",
          customType: "hindsight-meta",
          data: { retained: true },
        }),
      ];
      try {
        mkdirSync(sessionDir, { recursive: true });
        writeFileSync(sessionPath, `${lines.join("\n")}\n`, "utf8");
        await touchPendingFlag(sessionId);

        const notifyHistory: { message: string; type: string }[] = [];
        const ctx = {
          ...makeCtx(),
          ui: {
            ...makeCtx().ui,
            notify: mock((message: string, type: string) => {
              notifyHistory.push({ message, type });
            }),
          },
        } as unknown as ExtensionContext;

        const client = createMockClient();
        await flushAllPending({ ...statusTestConfig, debug: true }, client, ctx, {
          autoFlush: true,
          notifyNoWork: false,
        });

        const noMessages = notifyHistory.find((n) => n.message.includes("No messages to parse"));
        expect(noMessages).toBeDefined();
        expect(noMessages!.type).toBe("info");
      } finally {
        removePendingFlag(sessionId);
        clearSessionQueueState(sessionId);
        try {
          rmSync(sessionPath, { force: true });
        } catch {}
      }
    });

    it("flushAllPending manual (autoFlush false) still shows No messages to parse", async () => {
      // Regression: the explicit /hindsight flush-pending flow (autoFlush false)
      // must still surface the "No messages to parse" info for an empty retained
      // pending session, preserving manual behavior.
      const { touchPendingFlag, removePendingFlag, clearSessionQueueState } = await import(
        "../src/queue"
      );
      const { getAgentDir } = await import("@earendil-works/pi-coding-agent");
      const { mkdirSync, writeFileSync, rmSync } = await import("node:fs");
      const { join } = await import("node:path");
      const { flushAllPending } = await import("../src/commands/session");

      const sessionId = `test-flp-manual-nomessages-${Date.now()}`;
      const sessionDir = join(getAgentDir(), "sessions", "--test--");
      const sessionPath = join(sessionDir, `${sessionId}.jsonl`);
      const lines = [
        JSON.stringify({
          type: "session",
          id: sessionId,
          timestamp: new Date().toISOString(),
          cwd: "/test",
        }),
        JSON.stringify({ type: "session_info", name: "Empty retained" }),
        JSON.stringify({
          type: "custom",
          customType: "hindsight-meta",
          data: { retained: true },
        }),
      ];
      try {
        mkdirSync(sessionDir, { recursive: true });
        writeFileSync(sessionPath, `${lines.join("\n")}\n`, "utf8");
        await touchPendingFlag(sessionId);

        const notifyHistory: { message: string; type: string }[] = [];
        const ctx = {
          ...makeCtx(),
          ui: {
            ...makeCtx().ui,
            notify: mock((message: string, type: string) => {
              notifyHistory.push({ message, type });
            }),
            confirm: mock(async () => true),
          },
        } as unknown as ExtensionContext;

        const client = createMockClient();
        await flushAllPending({ ...statusTestConfig, debug: false }, client, ctx, {
          confirm: false,
          notifyNoWork: true,
        });

        const noMessages = notifyHistory.find((n) => n.message.includes("No messages to parse"));
        expect(noMessages).toBeDefined();
        expect(noMessages!.type).toBe("info");
      } finally {
        removePendingFlag(sessionId);
        clearSessionQueueState(sessionId);
        try {
          rmSync(sessionPath, { force: true });
        } catch {}
      }
    });
  });

  describe("parse-session subcommand", () => {
    it("shows error when no session file", async () => {
      register();
      await getHandler()("parse-session", makeCtx());
      expect(lastNotification?.message).toContain("No session file found");
      expect(lastNotification?.type).toBe("error");
    });

    it("writes .meta.json not containing lastUpsertedAt", async () => {
      const sessionId = "test-session-meta-no-lastupserted";
      const { getMetaPath } =
        require("../src/parsed-store") as typeof import("../src/parsed-store");
      const { readFileSync } = require("node:fs");

      await withTempDir(async (tmpDir) => {
        const sessionPath = writeSessionFile(tmpDir, sessionId, {
          messages: [{ role: "user", content: "hello" }],
        });

        register();
        const ctx = {
          ...makeCtx(),
          sessionManager: {
            ...makeCtx().sessionManager,
            getSessionId: () => sessionId,
            getSessionFile: () => sessionPath,
          },
        } as unknown as ExtensionContext;

        await getHandler()("parse-session", ctx);

        const metaContent = readFileSync(getMetaPath(sessionId), "utf-8");
        const writtenMeta = JSON.parse(metaContent);
        // Regression: parsed .meta.json must NOT contain lastUpsertedAt
        expect("lastUpsertedAt" in writtenMeta).toBe(false);
        // Required fields are still present
        expect(writtenMeta.sessionId).toBe(sessionId);
        expect(writtenMeta.messageCount).toBeGreaterThan(0);
        expect(writtenMeta.retained).toBe(true);
      });
    });
  });

  describe("toggle-display subcommand", () => {
    it("warns when autoRecallPersist is false", async () => {
      register(); // autoRecallPersist: false by default
      await getHandler()("toggle-display", makeCtx());
      expect(lastNotification?.message).toContain("Cannot toggle display");
      expect(lastNotification?.message).toContain("autoRecallPersist is false");
    });

    it("toggles display from hidden to visible when autoRecallPersist is true", async () => {
      register({ ...statusTestConfig, autoRecallPersist: true, autoRecallDisplay: false });
      await getHandler()("toggle-display", makeCtx());
      expect(lastNotification?.message).toContain("Recall display: visible");
    });

    it("toggles display from visible to hidden when autoRecallPersist is true", async () => {
      register({ ...statusTestConfig, autoRecallPersist: true, autoRecallDisplay: true });
      await getHandler()("toggle-display", makeCtx());
      expect(lastNotification?.message).toContain("Recall display: hidden");
    });

    it("respects existing override", async () => {
      autoRecallDisplayOverride = true;
      register({ ...statusTestConfig, autoRecallPersist: true, autoRecallDisplay: false });
      await getHandler()("toggle-display", makeCtx());
      expect(lastNotification?.message).toContain("Recall display: hidden");
    });
  });

  describe("active-tools subcommand (debug-only)", () => {
    it("is only registered in debug mode", async () => {
      register({ ...statusTestConfig, debug: false });
      await getHandler()("active-tools", makeCtx());
      expect(lastNotification?.message).toContain("Unknown subcommand: active-tools");
    });

    it("reports active/registered/per-tool state for the healthy case", async () => {
      markStartupReady();
      register({ ...statusTestConfig, debug: true });
      setRegisteredHindsightTools([
        "hindsight_retain",
        "hindsight_recall",
        "hindsight_reflect",
        "hindsight_set_extra_context",
        "hindsight_get_extra_context",
      ]);
      // Make all five hindsight tools active so every per-tool line is "active".
      mockActiveTools = [
        "read",
        "bash",
        "edit",
        "write",
        "grep",
        "find",
        "ls",
        "hindsight_retain",
        "hindsight_recall",
        "hindsight_reflect",
        "hindsight_set_extra_context",
        "hindsight_get_extra_context",
      ];
      await getHandler()("active-tools", makeCtx());
      const msg = lastNotification!.message;
      // Keeps the original active-tools summary.
      expect(msg).toContain("Active tools (12):");
      expect(msg).toContain(
        "hindsight: [hindsight_retain, hindsight_recall, hindsight_reflect, hindsight_set_extra_context, hindsight_get_extra_context]"
      );
      // Shows registration breakdown.
      expect(msg).toContain("== Hindsight Tool Registration ==");
      expect(msg).toContain("Operational ready:        yes");
      expect(msg).toContain("of which hindsight: [hindsight_retain");
      // All five hindsight tools are registered-and-active.
      expect(msg).toContain(
        "✓ active:           hindsight_recall  [extension, top-level, project]"
      );
      expect(msg).toContain(
        "✓ active:           hindsight_get_extra_context  [extension, top-level, project]"
      );
      expect(msg).not.toContain("✗ not registered:");
      expect(msg).not.toContain("✗ inactive:");
      // Healthy case produces no notes section.
      expect(msg).not.toContain("== Notes ==");
    });

    it("reports registered-but-inactive tools when degraded hides them", async () => {
      // startupReady stays false (reset in afterEach) so isOperationalReady()
      // is false, matching degraded-mode tool hiding.
      registerWithReady({ ...statusTestConfig, debug: true }, mockClient, () => false);
      setRegisteredHindsightTools(["hindsight_retain", "hindsight_recall"]);
      // Simulate degraded mode hiding all hindsight tools from the active set.
      mockActiveTools = mockActiveTools.filter((n) => !n.startsWith("hindsight_"));
      await getHandler()("active-tools", makeCtx());
      const msg = lastNotification!.message;
      expect(msg).toContain("Operational ready:        no");
      expect(msg).toContain(
        "✗ inactive:         hindsight_retain  (registered in Pi but hidden — extension is in degraded mode)"
      );
    });

    it("attributes an operational inactive tool to active-tool selection", async () => {
      markStartupReady();
      register({ ...statusTestConfig, debug: true });
      setRegisteredHindsightTools(["hindsight_recall"]);
      mockActiveTools = mockActiveTools.filter((n) => n !== "hindsight_recall");
      await getHandler()("active-tools", makeCtx());
      const msg = lastNotification!.message;
      expect(msg).toContain(
        "✗ inactive:         hindsight_recall  (registered in Pi but NOT active — active-tool selection or visibility was narrowed)"
      );
      expect(msg).not.toContain("inactive — Pi allowlist/exclusion");
    });

    it("reports not-registered-at-all and surfaces lazy-registration hint when operational", async () => {
      markStartupReady();
      register({ ...statusTestConfig, debug: true });
      // Extension has not registered any tools yet, and Pi reports none either.
      setRegisteredHindsightTools([]);
      mockAllTools = mockAllTools.filter((t) => !t.name.startsWith("hindsight_"));
      mockActiveTools = mockActiveTools.filter((n) => !n.startsWith("hindsight_"));
      await getHandler()("active-tools", makeCtx());
      const msg = lastNotification!.message;
      expect(msg).toContain("✗ not registered:   hindsight_retain");
      expect(msg).toContain("✗ not registered:   hindsight_recall");
      expect(msg).toContain("of which hindsight: [none]");
      expect(msg).toContain("== Notes ==");
      expect(msg).toContain(
        "No hindsight_* tools are registered in Pi even though the extension appears operational"
      );
    });

    it("flags the runtime-state/Pi mismatch as a possible Pi allowlist exclusion", async () => {
      markStartupReady();
      register({ ...statusTestConfig, debug: true });
      // Extension thinks it registered retain+recall, but Pi exposes neither.
      setRegisteredHindsightTools(["hindsight_retain", "hindsight_recall"]);
      mockAllTools = mockAllTools.filter(
        (t) => t.name !== "hindsight_retain" && t.name !== "hindsight_recall"
      );
      mockActiveTools = mockActiveTools.filter(
        (n) => n !== "hindsight_retain" && n !== "hindsight_recall"
      );
      await getHandler()("active-tools", makeCtx());
      const msg = lastNotification!.message;
      expect(msg).toContain(
        "✗ not registered:   hindsight_retain (runtime-state claims it was registered — Pi-level registration did not stick)"
      );
      expect(msg).toContain("== Notes ==");
      expect(msg).toContain("A Pi-level allowlist/exclusion may be removing them");
    });

    it("reflects toolsEnabled when set to a subset", async () => {
      markStartupReady();
      register({ ...statusTestConfig, debug: true, toolsEnabled: ["retain", "recall"] });
      setRegisteredHindsightTools(["hindsight_retain", "hindsight_recall"]);
      mockAllTools = mockAllTools.filter(
        (t) =>
          t.name === "hindsight_retain" ||
          t.name === "hindsight_recall" ||
          !t.name.startsWith("hindsight_")
      );
      await getHandler()("active-tools", makeCtx());
      const msg = lastNotification!.message;
      expect(msg).toContain(
        "Configured (toolsEnabled): [retain, recall] → [hindsight_retain, hindsight_recall]"
      );
    });

    it("shows the disabled-by-config note instead of the lazy-registration hint when toolsEnabled is false", async () => {
      markStartupReady();
      register({ ...statusTestConfig, debug: true, toolsEnabled: false });
      setRegisteredHindsightTools([]);
      mockAllTools = mockAllTools.filter((t) => !t.name.startsWith("hindsight_"));
      mockActiveTools = mockActiveTools.filter((n) => !n.startsWith("hindsight_"));
      await getHandler()("active-tools", makeCtx());
      const msg = lastNotification!.message;
      expect(msg).toContain("Configured (toolsEnabled): none → [none]");
      expect(msg).toContain("of which hindsight: [none]");
      expect(msg).toContain("== Notes ==");
      expect(msg).toContain(
        "All Hindsight tools are disabled by toolsEnabled (set to false or an " +
          "empty array). No hindsight_* tools are registered or active by design."
      );
      // Must NOT suggest server/config repair for an intentional disable.
      expect(msg).not.toContain(
        "No hindsight_* tools are registered in Pi even though the extension appears operational"
      );
    });

    it("shows the intentional-none note for an empty toolsEnabled array", async () => {
      markStartupReady();
      register({ ...statusTestConfig, debug: true, toolsEnabled: [] });
      setRegisteredHindsightTools([]);
      mockAllTools = mockAllTools.filter((t) => !t.name.startsWith("hindsight_"));
      mockActiveTools = mockActiveTools.filter((n) => !n.startsWith("hindsight_"));
      await getHandler()("active-tools", makeCtx());
      const msg = lastNotification!.message;
      expect(msg).toContain("Configured (toolsEnabled): [] → [none]");
      expect(msg).toContain("of which hindsight: [none]");
      expect(msg).toContain("== Notes ==");
      expect(msg).toContain(
        "All Hindsight tools are disabled by toolsEnabled (set to false or an " +
          "empty array). No hindsight_* tools are registered or active by design."
      );
      // Must NOT suggest server/config repair for an intentional disable.
      expect(msg).not.toContain(
        "No hindsight_* tools are registered in Pi even though the extension appears operational"
      );
    });

    it("uses the dispatcher isReady() rather than the global isOperationalReady()", async () => {
      // Simulate the fail-fast invalid-global-config path: the dispatcher's
      // isReady() is a constant false, even though the global readiness latch
      // (markStartupReady) happens to be true. The report must reflect isReady()
      // so it cannot disagree with operational-command gating.
      markStartupReady();
      registerWithReady({ ...statusTestConfig, debug: true }, mockClient, () => false);
      setRegisteredHindsightTools(["hindsight_retain"]);
      mockActiveTools = mockActiveTools.filter((n) => !n.startsWith("hindsight_"));
      await getHandler()("active-tools", makeCtx());
      const msg = lastNotification!.message;
      expect(msg).toContain("Operational ready:        no");
      expect(msg).toContain(
        "✗ inactive:         hindsight_retain  (registered in Pi but hidden — extension is in degraded mode)"
      );
    });
  });

  describe("popup subcommand", () => {
    it("shows 'No recall this session' when no recall has happened", async () => {
      register();
      await getHandler()("popup", makeCtx());
      expect(lastNotification?.message).toContain("No recall this session");
    });

    it("invokes overlay with recall details when recall has occurred", async () => {
      recallDetails = {
        count: 3,
        snippet: "Memory 1 · Memory 2",
        memories: "Memory 1\n\n---\n\nMemory 2\n\n---\n\nMemory 3",
      };
      register();

      let overlayCalled = false;
      let overlayDetails: RecallMessageDetails | null = null;

      const ctx = {
        ...makeCtx(),
        ui: {
          ...makeCtx().ui,
          custom: mock(async (_factory: unknown) => {
            overlayCalled = true;
            // Capture what would have been passed to RecallOverlayComponent
            overlayDetails = recallDetails;
          }),
        },
      } as unknown as ExtensionContext;

      await getHandler()("popup", ctx);

      expect(overlayCalled).toBe(true);
      expect((overlayDetails as RecallMessageDetails | null)?.count).toBe(3);
    });

    it("uses singular 'memory' for count of 1 in popup", async () => {
      recallDetails = {
        count: 1,
        snippet: "Single memory",
        memories: "Single memory",
      };
      register();

      let overlayDetails: RecallMessageDetails | null = null;

      const ctx = {
        ...makeCtx(),
        ui: {
          ...makeCtx().ui,
          custom: mock(async () => {
            overlayDetails = recallDetails;
          }),
        },
      } as unknown as ExtensionContext;

      await getHandler()("popup", ctx);

      expect((overlayDetails as RecallMessageDetails | null)?.count).toBe(1);
    });

    it("is unavailable in degraded mode: surfaces the specific reason, no overlay, no recall to inspect", async () => {
      // Degraded mode skips auto-recall, so there is no current recall to
      // inspect. /hindsight popup must short-circuit with an info message and
      // NOT invoke the overlay — even when recall details are cached from a
      // prior operational turn. The message must use the specific degraded
      // reason (the internal "startup readiness has not completed yet"
      // fallback here, since no reason was classified) instead of the old
      // generic "not ready" wording, with cause-specific recovery advice.
      recallDetails = {
        count: 2,
        snippet: "cached",
        memories: "cached",
      };
      registerWithReady(statusTestConfig, mockClient, () => false);

      let overlayCalled = false;
      const ctx = {
        ...makeCtx(),
        ui: {
          ...makeCtx().ui,
          custom: mock(async () => {
            overlayCalled = true;
          }),
        },
      } as unknown as ExtensionContext;

      await getHandler()("popup", ctx);

      expect(overlayCalled).toBe(false);
      expect(lastNotification?.message).toContain("auto-recall is skipped");
      // Specific internal reason, not the old generic "not ready" catch-all.
      expect(lastNotification?.message).toContain("startup readiness has not completed yet");
      expect(lastNotification?.message).not.toContain("not ready");
      // Not a project-name cause here, so no detach advice.
      expect(lastNotification?.message).not.toContain("detach-project-name");
    });

    it("reports it requires autoRecallEnabled when auto-recall is disabled", async () => {
      recallDetails = {
        count: 2,
        snippet: "cached",
        memories: "cached",
      };
      registerWithReady({ ...statusTestConfig, autoRecallEnabled: false }, mockClient, () => true);

      let overlayCalled = false;
      const ctx = {
        ...makeCtx(),
        ui: {
          ...makeCtx().ui,
          custom: mock(async () => {
            overlayCalled = true;
          }),
        },
      } as unknown as ExtensionContext;

      await getHandler()("popup", ctx);

      expect(overlayCalled).toBe(false);
      expect(lastNotification?.message).toContain("autoRecallEnabled is false");
    });
  });

  describe("filename mismatch regression (GLM bug 1)", () => {
    it("parse-session reports path using header.id, not sessionId", async () => {
      const sessionId = "test-session-abc123";

      await withTempDir(async (tmpDir) => {
        const sessionPath = writeSessionFile(tmpDir, sessionId);

        register();
        const ctx = {
          ...makeCtx(),
          sessionManager: {
            ...makeCtx().sessionManager,
            getSessionFile: () => sessionPath,
          },
        } as unknown as ExtensionContext;

        await getHandler()("parse-session", ctx);
        expect(lastNotification?.message).toContain(sessionId);
        expect(lastNotification?.message).not.toContain("session:test-session-abc123.jsonl");
      });
    });
  });

  describe("warning swallowed regression (GLM bug 2)", () => {
    it("parse-session shows specific warning instead of generic message", async () => {
      const sessionId = "test-session-fork1";

      await withTempDir(async (tmpDir) => {
        const sessionPath = writeSessionFile(tmpDir, sessionId, {
          parentSession: "/nonexistent/parent-session.jsonl",
          messages: [],
        });

        register();
        const ctx = {
          ...makeCtx(),
          sessionManager: {
            ...makeCtx().sessionManager,
            getSessionId: () => sessionId,
            getSessionFile: () => sessionPath,
          },
        } as unknown as ExtensionContext;

        await getHandler()("parse-session", ctx);
        expect(lastNotification?.message).toContain("Cannot determine fork point");
        expect(lastNotification?.message).not.toContain("No messages to parse");
        expect(lastNotification?.type).toBe("warning");
      });
    });

    it("parse-and-upsert-session shows specific warning instead of generic message", async () => {
      const sessionId = "test-session-fork2";

      await withTempDir(async (tmpDir) => {
        const sessionPath = writeSessionFile(tmpDir, sessionId, {
          parentSession: "/nonexistent/parent-session.jsonl",
          messages: [],
        });

        mockClient = createMockClient();
        (mockClient!.retain as ReturnType<typeof mock>).mockImplementation(async () => ({
          success: true,
        }));

        register();
        const ctx = {
          ...makeCtx(),
          sessionManager: {
            ...makeCtx().sessionManager,
            getSessionId: () => sessionId,
            getSessionFile: () => sessionPath,
          },
        } as unknown as ExtensionContext;

        await getHandler()("parse-and-upsert-session", ctx);
        expect(lastNotification?.message).toContain("Cannot determine fork point");
        expect(lastNotification?.message).not.toContain("No messages to parse");
        expect(lastNotification?.type).toBe("warning");
      });
    });
  });

  describe("parentSession path regression (GLM bug 3)", () => {
    it("flush subcommand extracts session ID from parent path, falls back to sessionId when parent is absent", async () => {
      const sessionId = "test-session-123";
      const { removePendingFlag, clearSessionQueueState, touchPendingFlag } = await import(
        "../src/queue"
      );
      const { withTempDir, writeSessionFile } = await import("./fixtures");
      try {
        await touchPendingFlag(sessionId);

        let retainCalled = false;
        let retainTags: string[] | undefined;
        mockClient = createMockClient();
        (mockClient!.retain as ReturnType<typeof mock>).mockImplementation(
          async (params: { tags?: string[] }) => {
            retainCalled = true;
            retainTags = params.tags;
            return { success: true };
          }
        );

        register();
        await withTempDir(async (tmpDir) => {
          // Write a parent session file so fork detection works
          writeSessionFile(tmpDir, "parent-uuid-456", {
            messages: [
              { role: "user", content: "Hi" },
              { role: "assistant", content: "Hello" },
            ],
          });
          const sessionPath = writeSessionFile(tmpDir, sessionId, {
            parentSession: join(tmpDir, "parent-uuid-456.jsonl"),
            messages: [
              { role: "user", content: "Hi" },
              { role: "assistant", content: "Hello there" },
            ],
          });
          const ctx = {
            ...makeCtx(),
            sessionManager: {
              ...makeCtx().sessionManager,
              getSessionFile: () => sessionPath,
              getHeader: () => ({
                timestamp: new Date().toISOString(),
                cwd: "/test",
                parentSession: join(tmpDir, "parent-uuid-456.jsonl"),
              }),
            },
          } as unknown as ExtensionContext;

          await getHandler()("flush", ctx);
        });
        expect(retainCalled).toBe(true);
        const parentTag = retainTags?.find((t: string) => t.startsWith("parent:"));
        expect(parentTag).toBeDefined();
        expect(parentTag).not.toContain("/");
        expect(parentTag).not.toContain(".pi/sessions");
        expect(parentTag).toBe(`parent:parent-uuid-456`);
      } finally {
        removePendingFlag(sessionId);
        clearSessionQueueState(sessionId);
      }
    });

    it("flush subcommand uses extracted parent ID when parent file exists", async () => {
      const sessionId = "test-session-123";
      const { removePendingFlag, clearSessionQueueState, touchPendingFlag } = await import(
        "../src/queue"
      );

      await withTempDir(async (tmpDir) => {
        const parentPath = writeSessionFile(tmpDir, "parent-uuid-789", {
          messages: [
            { role: "user", content: "Hi" },
            { role: "assistant", content: "Hello" },
          ],
        });
        const sessionPath = writeSessionFile(tmpDir, sessionId, {
          parentSession: parentPath,
          messages: [
            { role: "user", content: "Hi" },
            { role: "assistant", content: "Hello there" },
          ],
        });

        try {
          await touchPendingFlag(sessionId);

          let retainTags: string[] | undefined;
          mockClient = createMockClient();
          (mockClient!.retain as ReturnType<typeof mock>).mockImplementation(
            async (params: { tags?: string[] }) => {
              retainTags = params.tags;
              return { success: true };
            }
          );

          const ctx = {
            ...makeCtx(),
            sessionManager: {
              ...makeCtx().sessionManager,
              getSessionFile: () => sessionPath,
              getHeader: () => ({
                timestamp: new Date().toISOString(),
                cwd: "/test",
                parentSession: parentPath,
              }),
            },
          } as unknown as ExtensionContext;

          register();
          await getHandler()("flush", ctx);
          const parentTag = retainTags?.find((t: string) => t.startsWith("parent:"));
          expect(parentTag).toBeDefined();
          expect(parentTag).toBe("parent:parent-uuid-789");
          expect(parentTag).not.toContain("/");
        } finally {
          removePendingFlag(sessionId);
          clearSessionQueueState(sessionId);
        }
      });
    });
  });

  describe("subcommand completion", () => {
    it("provides completions for subcommand names", async () => {
      register();
      const completions = await getCompletions()("sta");
      expect(completions).not.toBeNull();
      expect(completions!.some((c: { value: string }) => c.value === "status")).toBe(true);
    });

    it("returns null for non-matching prefix", async () => {
      register();
      const completions = await getCompletions()("xyz");
      expect(completions).toBeNull();
    });

    it("completes all subcommands with empty prefix", async () => {
      register();
      const completions = await getCompletions()("");
      expect(completions).not.toBeNull();
      expect(completions?.length).toBeGreaterThanOrEqual(8);
    });

    it("does not offer the removed upsert-all-parsed subcommand", async () => {
      register();
      const completions = await getCompletions()("upsert");
      // No completion should match the removed command name (null is also acceptable).
      expect(
        completions?.some((c: { value: string }) => c.value === "upsert-all-parsed") ?? false
      ).toBe(false);
    });
  });

  describe("extraction-method subcommand", () => {
    it("shows the recorded selection and configured default without enrolling", async () => {
      sessionEntries = [
        {
          type: "custom",
          customType: "hindsight-meta",
          data: { retained: true, extractionMethod: "main-agent-live" },
        },
      ];
      register();
      await getHandler()("extraction-method", makeCtx());
      expect(lastNotification?.message).toContain("Extraction method: main-agent-live");
      expect(lastNotification?.message).toContain("Recorded selection: main-agent-live");
      expect(lastNotification?.message).toContain("Configured default: retain");
      expect(appendedEntries).toHaveLength(0);
    });

    it("shows none and the default for an unselected session", async () => {
      sessionEntries = [];
      register();
      await getHandler()("extraction-method", makeCtx());
      expect(lastNotification?.message).toContain("Extraction method: retain (default)");
      expect(lastNotification?.message).toContain("Recorded selection: none");
      expect(appendedEntries).toHaveLength(0);
    });

    it("persists an explicit selection while preserving existing metadata", async () => {
      sessionEntries = [
        {
          type: "custom",
          customType: "hindsight-meta",
          data: { retained: true, tags: ["topic:ai"], extraContext: "fiction" },
        },
      ];
      register();
      await getHandler()("extraction-method main-agent-live", makeCtx());
      expect(appendedEntries).toEqual([
        {
          customType: "hindsight-meta",
          data: {
            retained: true,
            tags: ["topic:ai"],
            extraContext: "fiction",
            extractionMethod: "main-agent-live",
          },
        },
      ]);
      expect(lastNotification?.message).toContain('set to "main-agent-live"');
    });

    it("switches an enrolled session back to retain", async () => {
      sessionEntries = [
        {
          type: "custom",
          customType: "hindsight-meta",
          data: { extractionMethod: "main-agent-live" },
        },
      ];
      register();
      await getHandler()("extraction-method retain", makeCtx());
      expect(appendedEntries[0]?.data).toEqual({ extractionMethod: "retain" });
      expect(lastNotification?.message).toContain('set to "retain"');
    });

    it("reports when the method is already selected", async () => {
      sessionEntries = [
        { type: "custom", customType: "hindsight-meta", data: { extractionMethod: "retain" } },
      ];
      register();
      await getHandler()("extraction-method retain", makeCtx());
      expect(appendedEntries).toHaveLength(0);
      expect(lastNotification?.message).toContain("already set");
    });

    it("rejects an unknown method", async () => {
      register();
      await getHandler()("extraction-method bogus", makeCtx());
      expect(lastNotification?.type).toBe("error");
      expect(lastNotification?.message).toContain("Unknown extraction method");
      expect(appendedEntries).toHaveLength(0);
    });

    it("refuses to switch while an extraction claim is active", async () => {
      const sessionId = "test-session-method-claimed";
      const claimPath = getActiveClaimPath(sessionId);
      mkdirSync(dirname(claimPath), { recursive: true });
      writeFileSync(claimPath, JSON.stringify({ claimId: "claim-1" }));
      try {
        register();
        await getHandler()("extraction-method main-agent-live", makeCtx(sessionId));
        expect(appendedEntries).toHaveLength(0);
        expect(lastNotification?.type).toBe("warning");
        expect(lastNotification?.message).toContain("Cannot switch");
      } finally {
        rmSync(dirname(dirname(claimPath)), { recursive: true, force: true });
      }
    });

    it("does not create pending work when selecting a method", async () => {
      const sessionId = "test-session-method-no-pending";
      const { hasPendingFlag, removePendingFlag } = await import("../src/queue");
      try {
        sessionEntries = [
          { type: "custom", customType: "hindsight-meta", data: { retained: true } },
        ];
        register();
        await getHandler()("extraction-method main-agent-live", makeCtx(sessionId));
        expect(hasPendingFlag(sessionId)).toBe(false);
      } finally {
        removePendingFlag(sessionId);
      }
    });

    it("leaves existing pending markers untouched", async () => {
      const sessionId = "test-session-method-pending";
      const { hasPendingFlag, touchPendingFlag, removePendingFlag } = await import("../src/queue");
      try {
        await touchPendingFlag(sessionId);
        sessionEntries = [
          { type: "custom", customType: "hindsight-meta", data: { retained: true } },
        ];
        register();
        await getHandler()("extraction-method retain", makeCtx(sessionId));
        expect(hasPendingFlag(sessionId)).toBe(true);
      } finally {
        removePendingFlag(sessionId);
      }
    });

    it("is available even when the extension is not operationally ready", async () => {
      registerWithReady(statusTestConfig, mockClient, () => false);
      sessionEntries = [
        { type: "custom", customType: "hindsight-meta", data: { extractionMethod: "retain" } },
      ];
      await getHandler()("extraction-method", makeCtx());
      expect(lastNotification?.message).toContain("Extraction method: retain");
    });

    it("offers argument completions for method names", async () => {
      register();
      const completions = await getCompletions()("extraction-method ret");
      expect(completions).not.toBeNull();
      expect(completions!.some((c: { value: string }) => c.value === "retain")).toBe(true);
      expect(completions!.some((c: { value: string }) => c.value === "main-agent-live")).toBe(
        false
      );
    });

    it("surfaces a malformed recorded method without enrolling or falling back", async () => {
      sessionEntries = [
        {
          type: "custom",
          customType: "hindsight-meta",
          data: { retained: true, extractionMethod: "bogus" },
        },
      ];
      register();
      await getHandler()("extraction-method", makeCtx());
      expect(lastNotification?.type).toBe("warning");
      expect(lastNotification?.message).toContain("unresolved");
      expect(lastNotification?.message).toContain('invalid ("bogus")');
      expect(appendedEntries).toHaveLength(0);
    });

    it("lets an explicit selection repair a malformed recorded method", async () => {
      sessionEntries = [
        {
          type: "custom",
          customType: "hindsight-meta",
          data: { retained: true, extractionMethod: "bogus" },
        },
      ];
      register();
      await getHandler()("extraction-method retain", makeCtx());
      expect(appendedEntries).toHaveLength(1);
      expect(appendedEntries[0]?.data).toEqual({ retained: true, extractionMethod: "retain" });
    });

    it("keeps a custom selection behind a later tags-only metadata entry", async () => {
      sessionEntries = [
        {
          type: "custom",
          customType: "hindsight-meta",
          data: { retained: true, extractionMethod: "main-agent-live" },
        },
        { type: "custom", customType: "hindsight-meta", data: { tags: ["later"] } },
      ];
      register();
      await getHandler()("extraction-method", makeCtx());
      expect(lastNotification?.message).toContain("Extraction method: main-agent-live");
      expect(lastNotification?.message).toContain("Recorded selection: main-agent-live");
      expect(appendedEntries).toHaveLength(0);
    });

    it("lets an explicit retain selection override a sticky custom choice behind tags-only metadata", async () => {
      sessionEntries = [
        {
          type: "custom",
          customType: "hindsight-meta",
          data: { retained: true, extractionMethod: "main-agent-live" },
        },
        { type: "custom", customType: "hindsight-meta", data: { tags: ["later"] } },
      ];
      register();
      await getHandler()("extraction-method retain", makeCtx());
      expect(appendedEntries).toHaveLength(1);
      expect(appendedEntries[0]?.data).toEqual({ tags: ["later"], extractionMethod: "retain" });
    });
  });

  describe("live extraction commands", () => {
    it("pauses and resumes extraction without network work", async () => {
      sessionEntries = [
        {
          type: "custom",
          customType: "hindsight-meta",
          data: { retained: true, extractionMethod: "main-agent-live" },
        },
      ];
      const config = { ...statusTestConfig };
      register(config);
      await getHandler()("extract-pause", makeCtx());
      expect(config.extractionPause).toBe(true);
      expect(lastNotification?.message).toContain("paused");

      await getHandler()("extract-resume", makeCtx());
      expect(config.extractionPause).toBe(false);
      expect(lastNotification?.message).toContain("resumed");
    });

    it("persists extract-pause before the data dir exists", async () => {
      const agentDir = mkdtempSync(join(tmpdir(), "epimetheus-commands-pause-"));
      const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
      process.env.PI_CODING_AGENT_DIR = agentDir;
      try {
        expect(existsSync(getDataDir())).toBe(false);
        sessionEntries = [
          {
            type: "custom",
            customType: "hindsight-meta",
            data: { retained: true, extractionMethod: "main-agent-live" },
          },
        ];
        const config = { ...statusTestConfig };
        register(config);
        await getHandler()("extract-pause", makeCtx());
        expect(config.extractionPause).toBe(true);
        expect(existsSync(join(getDataDir(), "extraction-paused"))).toBe(true);
        expect(readExtractionPauseFlag()).toBe(true);
      } finally {
        if (previousAgentDir === undefined) {
          delete process.env.PI_CODING_AGENT_DIR;
        } else {
          process.env.PI_CODING_AGENT_DIR = previousAgentDir;
        }
        rmSync(agentDir, { recursive: true, force: true });
      }
    });

    it("keeps extract-pause and extract-resume available when not ready", async () => {
      sessionEntries = [
        {
          type: "custom",
          customType: "hindsight-meta",
          data: { retained: true, extractionMethod: "main-agent-live" },
        },
      ];
      const config = { ...statusTestConfig };
      registerWithReady(config, mockClient, () => false);
      await getHandler()("extract-pause", makeCtx());
      expect(config.extractionPause).toBe(true);
      expect(lastNotification?.message).not.toContain("operational commands");
    });

    it("blocks extract-retry and extract-redo until operationally ready", async () => {
      registerWithReady({ ...statusTestConfig }, mockClient, () => false);
      await getHandler()("extract-retry", makeCtx());
      expect(lastNotification?.message).toContain("operational commands");
      await getHandler()("extract-redo", makeCtx());
      expect(lastNotification?.message).toContain("operational commands");
    });

    it("keeps extract-status available and discloses unreadable display history", async () => {
      sessionEntries = [
        {
          type: "custom",
          customType: "hindsight-meta",
          data: { retained: true, extractionMethod: "main-agent-live" },
        },
      ];
      const displayPath = join(getSessionExtractionDir("test-session-123"), "display-records");
      mkdirSync(dirname(displayPath), { recursive: true });
      writeFileSync(displayPath, "not a directory");
      try {
        register({ ...statusTestConfig, defaultExtractionMethod: "main-agent-live" });
        const ctx = makeCtx();
        (ctx.sessionManager as unknown as { getBranch: () => unknown }).getBranch = () =>
          sessionEntries;
        await getHandler()("extract-status", ctx);
        const message = lastNotification?.message ?? "";
        // The report still renders and marks the saved history unknown/partial.
        expect(message).toContain("Hindsight live extraction");
        expect(message).toContain("Display history: partial/unknown");
        expect(message).toContain("may omit saved blocks");
      } finally {
        rmSync(displayPath, { force: true });
      }
    });

    it("warns when extract-retry is used on a session that is not live", async () => {
      sessionEntries = [];
      register();
      await getHandler()("extract-retry", makeCtx());
      expect(lastNotification?.message).toContain("does not select main-agent-live");
    });

    it("runs extract-retry, extract-redo, and extract-step against exactly one block", async () => {
      sessionEntries = [
        {
          type: "custom",
          customType: "hindsight-meta",
          data: { retained: true, extractionMethod: "main-agent-live" },
        },
      ];
      const livePi = createMockPi();
      registerLiveExtraction({
        pi: livePi,
        config: { ...statusTestConfig },
        client: createMockClient(),
        isReady: () => true,
      });
      const runtime = getActiveLiveRuntime();
      if (!runtime) throw new Error("expected a registered live runtime");
      const retrySpy = mock((_sessionId: string, _ctx: unknown, _retry?: boolean) => {});
      const redoSpy = mock(
        (
          _sessionId: string,
          _ctx: unknown,
          _target?: string,
          _expected?: { mode: string; attempt: number }
        ) => {}
      );
      runtime.requestProcessing = retrySpy as unknown as typeof runtime.requestProcessing;
      runtime.requestExtractOne = redoSpy as unknown as typeof runtime.requestExtractOne;

      register();
      await getHandler()("extract-retry", makeCtx());
      expect(retrySpy).toHaveBeenCalledTimes(1);
      expect(retrySpy.mock.calls[0]?.[2]).toBe(true);

      // A real queue: one extracted block, then two queued runs behind it.
      await withTempDir(async (tmpDir) => {
        const sessionPath = writeSessionFile(tmpDir, "test-session-123", {
          messages: [
            { role: "user", content: [{ type: "text", text: "Hello there" }] },
            { role: "assistant", content: [{ type: "text", text: "Hi" }] },
          ],
        });
        const parsed = parseSessionFile(sessionPath);
        const entryIds = parsed.entries
          .filter((entry) => entry.type === "message" && entry.message)
          .map((entry) => entry.id);
        const chunk = prepareLiveSourceChunk({
          entries: parsed.entries,
          entryIds,
          config: statusTestConfig,
          boundaryId: entryIds.at(-1),
        });
        const enqueue = (blockId: string): void => {
          enqueueLiveBlock("test-session-123", {
            method: LIVE_EXTRACTION_METHOD,
            session_id: "test-session-123",
            source_session_file: sessionPath,
            block_id: blockId,
            extraction_id: "2026-01-01T00-00-00.000Z-deadbeef",
            start_entry_id: entryIds[0] as string,
            end_entry_id: entryIds.at(-1) as string,
            current_anchor_entry_id: entryIds.at(-1) as string,
            native_entry_ids: entryIds,
            cwd: parsed.header.cwd,
            bank_id: statusTestConfig.bankId,
            source_chunk: chunk,
            request: { model: "faux-model", provider: "faux", api: "faux" },
            created_at: new Date().toISOString(),
          });
        };
        const commit = (blockId: string): void => {
          markLiveBlockRunning("test-session-123", blockId);
          const ref = { chunk_id: chunk.chunk_id, memory_id: 1 };
          commitLiveBlock("test-session-123", blockId, {
            mode: "extract",
            result: {
              memories: [
                {
                  ref,
                  what: "A committed live memory.",
                  start: null,
                  end: null,
                  when: null,
                  where: null,
                  significance: null,
                  hindsight_text: "A committed live memory.",
                  supporting_items: [],
                  fact_type: "world",
                  context: "test",
                  source_refs: [{ chunk_id: chunk.chunk_id, content_index: 0 }],
                  occurred_start: null,
                  occurred_end: null,
                  possible_earliest: null,
                  possible_latest: null,
                  entities: [],
                  labels: [],
                  causal_relations: [],
                },
              ],
              changes: { created: [ref], updated: [], removed: [] },
            },
          });
        };
        enqueue("block-a");
        commit("block-a");
        enqueue("block-b");
        enqueue("block-c");

        // The confirmation comes first; declining changes nothing.
        confirmResult = false;
        await getHandler()("extract-redo", makeCtx());
        expect(redoSpy).not.toHaveBeenCalled();
        expect(lastNotification?.message).toContain("cancelled");

        // extract-redo defaults to the newest extracted block; extract-step
        // to the oldest unextracted run. The confirmed operation class travels
        // with the submission (true = replace, false = extract-only).
        confirmResult = true;
        await getHandler()("extract-redo", makeCtx());
        expect(redoSpy).toHaveBeenCalledTimes(1);
        expect(redoSpy.mock.calls[0]?.[2]).toBe("block-a");
        expect(redoSpy.mock.calls[0]?.[3]).toEqual({ mode: "reroll", attempt: 1 });
        await getHandler()("extract-step", makeCtx());
        expect(redoSpy.mock.calls[1]?.[2]).toBe("block-b");
        expect(redoSpy.mock.calls[1]?.[3]).toEqual({ mode: "extract", attempt: 0 });

        // Block positions and block ids both name exactly one block.
        await getHandler()("extract-redo 1", makeCtx());
        expect(redoSpy.mock.calls[2]?.[2]).toBe("block-a");
        await getHandler()("extract-step 2", makeCtx());
        expect(redoSpy.mock.calls[3]?.[2]).toBe("block-b");

        // A run cannot extract while earlier runs are still unextracted.
        await getHandler()("extract-step 3", makeCtx());
        expect(redoSpy).toHaveBeenCalledTimes(4);
        expect(lastNotification?.message).toContain("earlier run(s) are still unextracted");

        // Unknown targets change nothing.
        await getHandler()("extract-redo block-123", makeCtx());
        expect(redoSpy).toHaveBeenCalledTimes(4);
        expect(lastNotification?.message).toContain("Not a main-agent-live block");
      });
    });

    it("aborts a confirmed extract-only step when the block completes during confirmation", async () => {
      sessionEntries = [
        {
          type: "custom",
          customType: "hindsight-meta",
          data: { retained: true, extractionMethod: "main-agent-live" },
        },
      ];
      const livePi = createMockPi();
      registerLiveExtraction({
        pi: livePi,
        config: { ...statusTestConfig },
        client: createMockClient(),
        isReady: () => true,
      });
      const runtime = getActiveLiveRuntime();
      if (!runtime) throw new Error("expected a registered live runtime");
      const redoSpy = mock(
        (
          _sessionId: string,
          _ctx: unknown,
          _target?: string,
          _expected?: { mode: string; attempt: number }
        ) => {}
      );
      runtime.requestExtractOne = redoSpy as unknown as typeof runtime.requestExtractOne;
      register();

      await withTempDir(async (tmpDir) => {
        const sessionId = "test-session-123";
        const sessionPath = writeSessionFile(tmpDir, sessionId, {
          messages: [
            { role: "user", content: [{ type: "text", text: "Hello there" }] },
            { role: "assistant", content: [{ type: "text", text: "Hi" }] },
          ],
        });
        const parsed = parseSessionFile(sessionPath);
        const entryIds = parsed.entries
          .filter((entry) => entry.type === "message" && entry.message)
          .map((entry) => entry.id);
        const chunk = prepareLiveSourceChunk({
          entries: parsed.entries,
          entryIds,
          config: statusTestConfig,
          boundaryId: entryIds.at(-1),
        });
        enqueueLiveBlock(sessionId, {
          method: LIVE_EXTRACTION_METHOD,
          session_id: sessionId,
          source_session_file: sessionPath,
          block_id: "block-a",
          extraction_id: "2026-01-01T00-00-00.000Z-deadbeef",
          start_entry_id: entryIds[0] as string,
          end_entry_id: entryIds.at(-1) as string,
          current_anchor_entry_id: entryIds.at(-1) as string,
          native_entry_ids: entryIds,
          cwd: parsed.header.cwd,
          bank_id: statusTestConfig.bankId,
          source_chunk: chunk,
          request: { model: "faux-model", provider: "faux", api: "faux" },
          created_at: new Date().toISOString(),
        });
        markLiveBlockRunning(sessionId, "block-a");

        const ctx = makeCtx();
        const confirmations: string[] = [];
        (ctx.ui as unknown as { confirm: unknown }).confirm = mock(
          async (_title: string, body: string) => {
            confirmations.push(body);
            // A background attempt commits while the dialog is open.
            commitLiveBlock(sessionId, "block-a", {
              mode: "extract",
              result: { memories: [], changes: { created: [], updated: [], removed: [] } },
            });
            return true;
          }
        );
        await getHandler()("extract-step", ctx);

        expect(confirmations[0]).toContain("nothing existing is replaced");
        expect(loadLiveQueue(sessionId).blocks[0]?.status).toBe("complete");
        expect(redoSpy).not.toHaveBeenCalled();
        expect(lastNotification?.type).toBe("warning");
        expect(lastNotification?.message).toContain("changed while you were confirming");
        expect(lastNotification?.message).toContain("nothing was replaced");
      });
    });

    it("reconfirms a redo when the block completes during confirmation", async () => {
      sessionEntries = [
        {
          type: "custom",
          customType: "hindsight-meta",
          data: { retained: true, extractionMethod: "main-agent-live" },
        },
      ];
      const livePi = createMockPi();
      registerLiveExtraction({
        pi: livePi,
        config: { ...statusTestConfig },
        client: createMockClient(),
        isReady: () => true,
      });
      const runtime = getActiveLiveRuntime();
      if (!runtime) throw new Error("expected a registered live runtime");
      const redoSpy = mock(
        (
          _sessionId: string,
          _ctx: unknown,
          _target?: string,
          _expected?: { mode: string; attempt: number }
        ) => {}
      );
      runtime.requestExtractOne = redoSpy as unknown as typeof runtime.requestExtractOne;
      register();

      await withTempDir(async (tmpDir) => {
        const sessionId = "test-session-123";
        const sessionPath = writeSessionFile(tmpDir, sessionId, {
          messages: [
            { role: "user", content: [{ type: "text", text: "Hello there" }] },
            { role: "assistant", content: [{ type: "text", text: "Hi" }] },
          ],
        });
        const parsed = parseSessionFile(sessionPath);
        const entryIds = parsed.entries
          .filter((entry) => entry.type === "message" && entry.message)
          .map((entry) => entry.id);
        const chunk = prepareLiveSourceChunk({
          entries: parsed.entries,
          entryIds,
          config: statusTestConfig,
          boundaryId: entryIds.at(-1),
        });
        enqueueLiveBlock(sessionId, {
          method: LIVE_EXTRACTION_METHOD,
          session_id: sessionId,
          source_session_file: sessionPath,
          block_id: "block-a",
          extraction_id: "2026-01-01T00-00-00.000Z-deadbeef",
          start_entry_id: entryIds[0] as string,
          end_entry_id: entryIds.at(-1) as string,
          current_anchor_entry_id: entryIds.at(-1) as string,
          native_entry_ids: entryIds,
          cwd: parsed.header.cwd,
          bank_id: statusTestConfig.bankId,
          source_chunk: chunk,
          request: { model: "faux-model", provider: "faux", api: "faux" },
          created_at: new Date().toISOString(),
        });
        markLiveBlockRunning(sessionId, "block-a");
        markLiveBlockFailed(sessionId, "block-a", { error: "earlier failure" });

        const ctx = makeCtx();
        const confirmations: Array<{ title: string; body: string }> = [];
        (ctx.ui as unknown as { confirm: unknown }).confirm = mock(
          async (title: string, body: string) => {
            confirmations.push({ title, body });
            if (confirmations.length === 1) {
              // The failed block completes while the reroll dialog is open.
              markLiveBlockRunning(sessionId, "block-a");
              commitLiveBlock(sessionId, "block-a", {
                mode: "extract",
                result: { memories: [], changes: { created: [], updated: [], removed: [] } },
              });
            }
            return true;
          }
        );
        await getHandler()("extract-redo", ctx);

        expect(confirmations).toHaveLength(2);
        expect(confirmations[0]?.body).toContain("nothing existing is replaced");
        expect(confirmations[1]?.title).toContain("changed while confirming");
        expect(confirmations[1]?.body).toContain("was failed when you confirmed");
        expect(confirmations[1]?.body).toContain("committed memories are replaced");
        expect(redoSpy).toHaveBeenCalledTimes(1);
        expect(redoSpy.mock.calls[0]?.[2]).toBe("block-a");
        expect(redoSpy.mock.calls[0]?.[3]).toEqual({ mode: "reroll", attempt: 2 });
      });
    });

    it("bare extract-redo targets the current branch, not an abandoned fork", async () => {
      sessionEntries = [
        {
          type: "custom",
          customType: "hindsight-meta",
          data: { retained: true, extractionMethod: "main-agent-live" },
        },
      ];
      const livePi = createMockPi();
      registerLiveExtraction({
        pi: livePi,
        config: { ...statusTestConfig },
        client: createMockClient(),
        isReady: () => true,
      });
      const runtime = getActiveLiveRuntime();
      if (!runtime) throw new Error("expected a registered live runtime");
      const redoSpy = mock((_sessionId: string, _ctx: unknown, _target?: string) => {});
      runtime.requestExtractOne = redoSpy as unknown as typeof runtime.requestExtractOne;
      register();
      confirmResult = true;

      await withTempDir(async (tmpDir) => {
        // a1 -> a2 is an abandoned fork; a1 -> b1 is the current branch.
        const sessionPath = join(tmpDir, "test-session-123.jsonl");
        writeFileSync(
          sessionPath,
          `${JSON.stringify({ type: "session", id: "test-session-123", timestamp: "2026-01-01T00:00:00Z", cwd: "/test" })}\n` +
            `${JSON.stringify({ type: "message", id: "a1", parentId: null, timestamp: "2026-01-01T00:00:01Z", message: { role: "user", content: [{ type: "text", text: "Hello" }] } })}\n` +
            `${JSON.stringify({ type: "message", id: "a2", parentId: "a1", timestamp: "2026-01-01T00:00:02Z", message: { role: "assistant", content: [{ type: "text", text: "Abandoned" }] } })}\n` +
            `${JSON.stringify({ type: "message", id: "b1", parentId: "a1", timestamp: "2026-01-01T00:00:03Z", message: { role: "assistant", content: [{ type: "text", text: "Current" }] } })}\n`
        );
        const parsed = parseSessionFile(sessionPath);
        const enqueue = (blockId: string, entryIds: string[]): void => {
          const chunk = prepareLiveSourceChunk({
            entries: parsed.entries,
            entryIds,
            config: statusTestConfig,
            boundaryId: entryIds.at(-1),
          });
          enqueueLiveBlock("test-session-123", {
            method: LIVE_EXTRACTION_METHOD,
            session_id: "test-session-123",
            source_session_file: sessionPath,
            block_id: blockId,
            extraction_id: "2026-01-01T00-00-00.000Z-deadbeef",
            start_entry_id: entryIds[0] as string,
            end_entry_id: entryIds.at(-1) as string,
            current_anchor_entry_id: entryIds.at(-1) as string,
            native_entry_ids: entryIds,
            cwd: parsed.header.cwd,
            bank_id: statusTestConfig.bankId,
            source_chunk: chunk,
            request: { model: "faux-model", provider: "faux", api: "faux" },
            created_at: new Date().toISOString(),
          });
          const ref = { chunk_id: chunk.chunk_id, memory_id: 1 };
          markLiveBlockRunning("test-session-123", blockId);
          commitLiveBlock("test-session-123", blockId, {
            mode: "extract",
            result: {
              memories: [
                {
                  ref,
                  what: `Memory ${blockId}.`,
                  start: null,
                  end: null,
                  when: null,
                  where: null,
                  significance: null,
                  hindsight_text: `Memory ${blockId}.`,
                  supporting_items: [],
                  fact_type: "world",
                  context: "test",
                  source_refs: [{ chunk_id: chunk.chunk_id, content_index: 0 }],
                  occurred_start: null,
                  occurred_end: null,
                  possible_earliest: null,
                  possible_latest: null,
                  entities: [],
                  labels: [],
                  causal_relations: [],
                },
              ],
              changes: { created: [ref], updated: [], removed: [] },
            },
          });
        };
        // Queue order: the abandoned fork's block is the newest overall.
        enqueue("block-branch", ["a1", "b1"]);
        enqueue("block-abandoned", ["a2"]);

        // Without branch info the global newest stands in (unchanged).
        await getHandler()("extract-redo", makeCtx());
        expect(redoSpy.mock.calls[0]?.[2]).toBe("block-abandoned");

        // On the current branch the abandoned fork is never the target.
        const ctx = makeCtx();
        (ctx.sessionManager as unknown as { getBranch: () => unknown }).getBranch = () =>
          parsed.entries.filter((entry) => entry.id === "a1" || entry.id === "b1");
        await getHandler()("extract-redo", ctx);
        expect(redoSpy.mock.calls[1]?.[2]).toBe("block-branch");
      });

      getActiveLiveRuntime()?.dispose();
    });

    it("extract-retry --shortened confirms the degraded mode before retrying", async () => {
      sessionEntries = [
        {
          type: "custom",
          customType: "hindsight-meta",
          data: { retained: true, extractionMethod: "main-agent-live" },
        },
      ];
      const livePi = createMockPi();
      registerLiveExtraction({
        pi: livePi,
        config: { ...statusTestConfig },
        client: createMockClient(),
        isReady: () => true,
      });
      const runtime = getActiveLiveRuntime();
      if (!runtime) throw new Error("expected a registered live runtime");
      const retrySpy = mock(
        (_sessionId: string, _ctx: unknown, _retry?: boolean, _shortened?: boolean) => {}
      );
      runtime.requestProcessing = retrySpy as unknown as typeof runtime.requestProcessing;

      register();
      confirmResult = false;
      await getHandler()("extract-retry --shortened", makeCtx());
      expect(retrySpy).not.toHaveBeenCalled();
      expect(lastNotification?.message).toContain("cancelled");

      confirmResult = true;
      await getHandler()("extract-retry --shortened", makeCtx());
      expect(retrySpy).toHaveBeenCalledTimes(1);
      expect(retrySpy.mock.calls[0]?.[2]).toBe(true);
      expect(retrySpy.mock.calls[0]?.[3]).toBe(true);

      getActiveLiveRuntime()?.dispose();
    });

    it("accepts extract-backfill when the configured live default is effective", async () => {
      sessionEntries = [{ type: "custom", customType: "hindsight-meta", data: { retained: true } }];
      const config = {
        ...statusTestConfig,
        defaultExtractionMethod: "main-agent-live" as const,
      };
      const livePi = createMockPi();
      registerLiveExtraction({
        pi: livePi,
        config,
        client: createMockClient(),
        isReady: () => true,
      });
      const runtime = getActiveLiveRuntime();
      if (!runtime) throw new Error("expected a registered live runtime");
      const backfillSpy = mock((_sessionId: string, _ctx: unknown) => {});
      runtime.requestBackfill = backfillSpy as unknown as typeof runtime.requestBackfill;
      register(config);

      await getHandler()("extract-backfill", makeCtx());
      expect(backfillSpy).toHaveBeenCalledTimes(1);
      expect(backfillSpy.mock.calls[0]?.[0]).toBe("test-session-123");

      // A recorded selection still wins over the configured default.
      sessionEntries = [
        {
          type: "custom",
          customType: "hindsight-meta",
          data: { retained: true, extractionMethod: "retain" },
        },
      ];
      await getHandler()("extract-backfill", makeCtx());
      expect(backfillSpy).toHaveBeenCalledTimes(1);
      expect(lastNotification?.message).toContain("does not select main-agent-live");

      getActiveLiveRuntime()?.dispose();
    });

    it("reports copied fork history as covered, like the runtime", async () => {
      const sessionId = "test-session-123";
      await withTempDir(async (tmpDir) => {
        const sessionPath = join(tmpDir, `${sessionId}.jsonl`);
        const createdAt = "2026-09-02T00:00:02.000Z";
        const entries = [
          {
            type: "custom",
            id: "meta",
            parentId: null,
            timestamp: createdAt,
            customType: "hindsight-meta",
            data: { retained: true, extractionMethod: "main-agent-live" },
          },
          {
            type: "message",
            id: "u0",
            parentId: "meta",
            timestamp: "2026-09-02T00:00:00.000Z",
            message: { role: "user", content: [{ type: "text", text: "copied" }] },
          },
          {
            type: "message",
            id: "a0",
            parentId: "u0",
            timestamp: "2026-09-02T00:00:01.000Z",
            message: {
              role: "assistant",
              content: [{ type: "text", text: "copied reply" }],
            },
          },
        ];
        writeFileSync(
          sessionPath,
          `${[{ type: "session", id: sessionId, timestamp: createdAt, cwd: "/test" }, ...entries]
            .map((entry) => JSON.stringify(entry))
            .join("\n")}\n`
        );
        const parsed = parseSessionFile(sessionPath);
        sessionEntries = parsed.entries;
        const config = { ...statusTestConfig };
        const livePi = createMockPi();
        registerLiveExtraction({
          pi: livePi,
          config,
          client: createMockClient(),
          isReady: () => true,
        });
        const runtime = getActiveLiveRuntime();
        if (!runtime) throw new Error("expected a registered live runtime");
        register(config);

        const ctx = makeCtx();
        const manager = ctx.sessionManager as unknown as Record<string, unknown>;
        manager.getSessionFile = () => sessionPath;
        manager.getBranch = () => parsed.entries;
        manager.getHeader = () => parsed.header;
        const sessionStart = (
          livePi as unknown as { handlers: Map<string, (...args: unknown[]) => unknown> }
        ).handlers.get("session_start");
        await sessionStart?.({ type: "session_start", reason: "fork" }, ctx);

        await getHandler()("extract-status", ctx);
        expect(lastNotification?.message).toContain("Coverage: complete");
        expect(lastNotification?.message).not.toContain("earlier turns not covered");

        runtime.requestBackfill(sessionId, ctx);
        expect(lastNotification?.message).toContain("No uncovered history to backfill");

        getActiveLiveRuntime()?.dispose();
      });
    });

    it("reports unknown coverage for a fork with no recorded copy point", async () => {
      const sessionId = "test-session-123";
      await withTempDir(async (tmpDir) => {
        const sessionPath = join(tmpDir, `${sessionId}.jsonl`);
        const createdAt = "2026-09-02T00:00:02.000Z";
        const entries = [
          {
            type: "custom",
            id: "meta",
            parentId: null,
            timestamp: createdAt,
            customType: "hindsight-meta",
            data: { retained: true, extractionMethod: "main-agent-live" },
          },
          {
            type: "message",
            id: "u0",
            parentId: "meta",
            timestamp: "2026-09-02T00:00:00.000Z",
            message: { role: "user", content: [{ type: "text", text: "copied" }] },
          },
        ];
        // A fork's header names its parent, but no copy boundary was recorded:
        // nothing may be inferred from the timestamps.
        writeFileSync(
          sessionPath,
          `${[
            {
              type: "session",
              id: sessionId,
              timestamp: createdAt,
              cwd: "/test",
              parentSession: "/test/parent.jsonl",
            },
            ...entries,
          ]
            .map((entry) => JSON.stringify(entry))
            .join("\n")}\n`
        );
        const parsed = parseSessionFile(sessionPath);
        sessionEntries = parsed.entries;
        const config = { ...statusTestConfig };
        register(config);

        const ctx = makeCtx();
        const manager = ctx.sessionManager as unknown as Record<string, unknown>;
        manager.getSessionFile = () => sessionPath;
        manager.getBranch = () => parsed.entries;
        manager.getHeader = () => parsed.header;

        await getHandler()("extract-status", ctx);
        expect(lastNotification?.message).toContain("Coverage: unknown");
        expect(lastNotification?.message).not.toContain("earlier turn");
      });
    });
  });
});
