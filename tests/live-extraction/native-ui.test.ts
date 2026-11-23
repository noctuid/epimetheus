/**
 * Automatic-repaint proof for live-extraction blocks in the real TUI.
 *
 * Loads the production Epimetheus extension in a real `InteractiveMode` with a
 * fake terminal and an offline synthetic provider. The foreground must resolve
 * while the auxiliary extraction request is blocked, a second foreground prompt
 * must also resolve, and releasing the auxiliary request must repaint the
 * original anchor in place exactly once, before the later foreground message.
 *
 * Only the provider/network boundary is faked. No real network, auth, or model
 * calls occur.
 */

import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { fauxAssistantMessage, fauxToolCall, type JsonObject } from "@earendil-works/pi-ai";
import type { CustomEntry, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { InteractiveMode } from "@earendil-works/pi-coding-agent";
import * as realConfig from "../../src/config";
import { LIVE_EXTRACTION_ENTRY_TYPE } from "../../src/live-extraction/display-types";
import { setupTempAgentDir, testConfig } from "../fixtures";
import { createNativeHarness, FakeTerminal, type NativeHarness } from "./native-harness";

const agentDir = setupTempAgentDir("live-native-ui");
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

/* ------------------------------------------------------------------ */
/* module mocks (provider/network boundary only)                       */
/* ------------------------------------------------------------------ */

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

/* ------------------------------------------------------------------ */
/* fixtures                                                            */
/* ------------------------------------------------------------------ */

function memoryInput(): Record<string, unknown> {
  return {
    what: "new memory",
    fact_type: "experience",
    context: "current context",
    source_refs: [{ content_index: 0 }],
    start: null,
    end: null,
    entities: [],
    causal_relations: [],
  };
}

function fauxMemoryArgs(memories: Record<string, unknown>[]): JsonObject {
  return { memories } as unknown as JsonObject;
}

interface LiveComponent {
  readonly entry?: { readonly customType?: string; readonly data?: { block_id?: string } };
}
interface LiveChat {
  readonly children: readonly LiveComponent[];
}

function chatOf(mode: InteractiveMode): LiveChat {
  return (mode as unknown as { readonly chatContainer: LiveChat }).chatContainer;
}

function liveBlocks(chat: LiveChat, blockId?: string): readonly LiveComponent[] {
  return chat.children.filter((child) => {
    if (child.entry?.customType !== LIVE_EXTRACTION_ENTRY_TYPE) return false;
    return blockId === undefined || child.entry.data?.block_id === blockId;
  });
}

interface DisplayData {
  readonly attempt?: number;
  readonly status?: string;
  readonly block_id?: string;
}

function liveRecords(live: Live, blockId: string): DisplayData[] {
  return live.harness.session.sessionManager
    .getEntries()
    .filter(
      (entry): entry is CustomEntry<DisplayData> =>
        entry.type === "custom" && entry.customType === LIVE_EXTRACTION_ENTRY_TYPE
    )
    .map((entry) => entry.data ?? {})
    .filter((data) => data.block_id === blockId);
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function waitForOutput(terminal: FakeTerminal, from: number, marker: string): Promise<void> {
  await waitFor(() => terminal.output.slice(from).includes(marker));
}

interface Live {
  harness: NativeHarness;
  mode: InteractiveMode;
  terminal: FakeTerminal;
}

async function openLive(): Promise<Live> {
  const rootFactory = (await import("../../src/index")).default as ExtensionFactory;
  const terminal = new FakeTerminal();
  const harness = await createNativeHarness({ agentDir, factories: [rootFactory] });
  const mode = new InteractiveMode(harness.runtime, { terminal, tuiMode: "regular" });
  await mode.init();
  return { harness, mode, terminal };
}

async function closeLive(live: Live): Promise<void> {
  live.mode.stop();
  await live.harness.dispose();
}

/* ------------------------------------------------------------------ */
/* proof                                                               */
/* ------------------------------------------------------------------ */

describe("live-extraction automatic repaint", () => {
  test(
    "a blocked auxiliary request does not block foreground prompts and repaints its anchor on release",
    async () => {
      const live = await openLive();
      try {
        let release: (() => void) | undefined;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        live.harness.setResponses([
          fauxAssistantMessage("FIRST-MAIN-REPLY"),
          () =>
            gate.then(() =>
              fauxAssistantMessage(
                [fauxToolCall("hindsight_upsert_memories", fauxMemoryArgs([memoryInput()]))],
                { stopReason: "toolUse" }
              )
            ),
          fauxAssistantMessage("SECOND-MAIN-REPLY"),
          fauxAssistantMessage([fauxToolCall("hindsight_finalize_turn", {})], {
            stopReason: "toolUse",
          }),
        ]);

        // First foreground prompt resolves while the auxiliary request is blocked.
        const beforeFirst = live.terminal.output.length;
        await live.harness.session.prompt("first prompt");
        // The TUI repaints the reserved anchor itself; the real started attempt
        // may already have replaced the reserved record in place.
        await waitForOutput(live.terminal, beforeFirst, "Hindsight live extraction");
        // The auxiliary request has started and is holding the gate.
        await waitFor(() => live.harness.faux.state.callCount >= 2);

        const chat = chatOf(live.mode);
        const firstBlock = liveBlocks(chat)[0];
        expect(firstBlock).toBeDefined();
        const blockId = firstBlock?.entry?.data?.block_id;
        expect(typeof blockId).toBe("string");

        // The reserved entry is attempt 0 (never started); the pipeline publishes
        // the real started attempt as 1 under the same block identity.
        const reserved = liveRecords(live, blockId as string);
        expect(reserved.some((record) => record.attempt === 0 && record.status === "queued")).toBe(
          true
        );
        expect(reserved.some((record) => record.attempt === 1)).toBe(true);

        // Second foreground prompt is not blocked by the auxiliary request.
        const beforeSecond = live.terminal.output.length;
        await live.harness.session.prompt("second prompt");
        await waitForOutput(live.terminal, beforeSecond, "SECOND-MAIN-REPLY");

        // Releasing the auxiliary request completes the block and repaints the
        // original anchor in place, with no duplicate block for the block.
        release?.();
        await waitForOutput(live.terminal, beforeSecond, "new memory");
        expect(liveBlocks(chat, blockId)).toHaveLength(1);
        expect(liveBlocks(chat, blockId)[0]).toBe(firstBlock);
        // The completed block is the real attempt 1; the reserved 0 never started.
        const completed = liveRecords(live, blockId as string);
        expect(
          completed.some((record) => record.attempt === 1 && record.status === "complete")
        ).toBe(true);
      } finally {
        await closeLive(live);
      }
    },
    TEST_TIMEOUT
  );
});
