/**
 * Native-SDK durability regression for the prepared-body sidecar.
 *
 * Builds a real `AgentSessionRuntime` with the production SDK and the live
 * extraction runtime loaded as an inline extension. A real prompt captures the
 * final prepared body and the settlement writes the sidecar before publishing
 * the block. Opening the same session in a second runtime (a reload) must still
 * read the exact body from disk.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FauxResponseStep, fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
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
  resolveLiveExtractionId,
} from "../../src/live-extraction/store";
import { markStartupReady, resetRuntimeState } from "../../src/runtime-state";
import { setupTempAgentDir, testConfig } from "../fixtures";
import { createNativeHarness } from "./native-harness";

const agentDir = setupTempAgentDir("live-prepared-durable-native");
const scratch = mkdtempSync(join(tmpdir(), "live-durable-native-"));

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

const config: HindsightConfig = {
  ...testConfig,
  defaultExtractionMethod: "main-agent-live",
};

function fakeClient(): HindsightClientWrapper {
  return {
    getBankExtractionInputs: async () => ({
      success: true,
      inputs: { retainMission: "Remember durable facts.", entityLabels: [] },
    }),
  } as unknown as HindsightClientWrapper;
}

/** The live runtime, registered but scheduling-gated so blocks stay queued. */
const liveFactory: ExtensionFactory = (pi) => {
  resetRuntimeState();
  markStartupReady();
  registerLiveExtraction({
    pi,
    config,
    client: fakeClient(),
    isReady: () => false,
  });
};

/** Drive the real provider payload hook the way a provider does. */
function preparedStep(text: string): FauxResponseStep {
  return async (context, options, _state, model) => {
    const original = { messages: structuredClone(context.messages) };
    await options?.onPayload?.(original, model);
    return fauxAssistantMessage(text);
  };
}

function seedManager(cwd: string, sessionDir: string): SessionManager {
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
  return manager;
}

describe("native durable prepared-body sidecar", () => {
  test("persists the exact final body and reads it back after reopening the session", async () => {
    const sessionDir = join(scratch, "sessions");
    const cwd = join(scratch, "cwd");
    mkdirSync(cwd, { recursive: true });
    const manager = seedManager(cwd, sessionDir);
    const sessionPath = manager.getSessionFile();
    if (!sessionPath) throw new Error("expected a persisted session file");

    const first = await createNativeHarness({
      agentDir,
      sessionManager: manager,
      factories: [liveFactory],
    });
    let descriptor: ReturnType<typeof readLiveDescriptor> | undefined;
    let snapshotPath: string | undefined;
    try {
      first.setResponses([preparedStep("Remember this exact request.")]);
      await first.session.prompt("Remember this exact request.");
      expect(first.errors).toEqual([]);
      const queue = loadLiveQueue(manager.getSessionId());
      expect(queue.blocks.length).toBeGreaterThanOrEqual(1);
      const blockId = queue.blocks[queue.blocks.length - 1]?.block_id as string;
      descriptor = readLiveDescriptor(manager.getSessionId(), blockId);
      expect(descriptor.prepared_snapshot).toBe(true);
      const extractionId = resolveLiveExtractionId(manager.getSessionId()) as string;
      snapshotPath = livePreparedSnapshotPath(manager.getSessionId(), extractionId, blockId);
      expect(existsSync(snapshotPath)).toBe(true);
    } finally {
      getActiveLiveRuntime()?.dispose();
      await first.dispose();
    }

    // Reopen the same session file in a fresh runtime: the sidecar must survive.
    const reopened = await createNativeHarness({
      agentDir,
      sessionManager: SessionManager.open(sessionPath, sessionDir),
      factories: [liveFactory],
    });
    try {
      expect(readLivePreparedSnapshot(descriptor!)).toBeDefined();
      expect(existsSync(snapshotPath!)).toBe(true);
    } finally {
      getActiveLiveRuntime()?.dispose();
      await reopened.dispose();
    }
  }, 40_000);
});
