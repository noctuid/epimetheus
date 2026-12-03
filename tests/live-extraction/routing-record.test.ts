/**
 * Durable per-block routing record tests.
 *
 * The observed `X-NW-Conversation-ID` value must outlive both the in-RAM capture
 * and the prepared-body sidecar's redo grace window. These tests drive the real
 * filesystem store and the real sidecar reconciliation in an isolated temp agent
 * directory; no model, network, or user-agent-directory writes.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseSessionFile } from "../../src/document";
import { acquireClaim, createExtractionId, releaseClaim } from "../../src/extraction/store";
import {
  LIVE_EXTRACTION_METHOD,
  type LiveBlockDescriptor,
} from "../../src/live-extraction/descriptor";
import type { LivePreparedPrefixSnapshot } from "../../src/live-extraction/prepared-capture";
import {
  livePreparedSnapshotPath,
  reconcileLivePreparedSnapshots,
  writeLivePreparedSnapshot,
} from "../../src/live-extraction/prepared-snapshots";
import {
  getLiveRoutingRecordPath,
  LiveRoutingRecordError,
  readLiveRoutingRecord,
  validateLiveRoutingRecord,
  writeLiveRoutingRecord,
} from "../../src/live-extraction/routing-store";
import { prepareLiveSourceChunk } from "../../src/live-extraction/source";
import {
  commitLiveBlock,
  enqueueLiveBlock,
  ensureLiveRun,
  markLiveBlockRunning,
} from "../../src/live-extraction/store";
import { setupTempAgentDir, writeSessionFile } from "../fixtures";

const MODEL = { provider: "test-provider", id: "test-model", api: "test-api" };
const ROUTE = "route-value-not-a-session-id";

const tempAgentDir = setupTempAgentDir("live-routing-record");

let sequence = 0;

function fixture(blockId = "block-1"): { sessionId: string; descriptor: LiveBlockDescriptor } {
  sequence += 1;
  const sessionId = `routing-record-${sequence}`;
  const sessionFile = writeSessionFile(tempAgentDir, sessionId, {
    messages: [
      { role: "user", content: [{ type: "text", text: "hello" }] },
      { role: "assistant", content: [{ type: "text", text: "world" }] },
    ],
  });
  const { entries } = parseSessionFile(sessionFile);
  const entryIds = entries.map((entry) => entry.id);
  const chunk = prepareLiveSourceChunk({
    entries,
    entryIds,
    config: {
      retainContent: { assistant: ["text"], user: ["text"], toolResult: [] },
      strip: { topLevel: [], message: [] },
      toolFilter: {},
    },
  });
  const descriptor: LiveBlockDescriptor = {
    method: LIVE_EXTRACTION_METHOD,
    session_id: sessionId,
    source_session_file: sessionFile,
    block_id: blockId,
    extraction_id: createExtractionId(new Date("2026-01-01T00:00:00Z"), "seed1234"),
    start_entry_id: entryIds[0] as string,
    end_entry_id: entryIds[entryIds.length - 1] as string,
    current_anchor_entry_id: entryIds[entryIds.length - 1] as string,
    native_entry_ids: entryIds,
    cwd: "/test",
    bank_id: "bank-1",
    source_chunk: chunk,
    request: { model: MODEL.id, provider: MODEL.provider, api: MODEL.api },
    created_at: "2026-01-01T00:00:00Z",
  };
  return { sessionId, descriptor };
}

const releases: Array<() => void> = [];

afterEach(() => {
  for (const release of releases.splice(0)) release();
});

describe("live routing record", () => {
  test("stores exactly the replayable capture and reads it back", () => {
    const { sessionId, descriptor } = fixture();
    expect(readLiveRoutingRecord(sessionId, descriptor.block_id)).toEqual({});

    writeLiveRoutingRecord(sessionId, descriptor.block_id, {
      value: ROUTE,
      sessionId,
      model: { ...MODEL },
    });

    const path = getLiveRoutingRecordPath(sessionId, descriptor.block_id);
    expect(existsSync(path)).toBe(true);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
      version: 1,
      conversation_id: ROUTE,
      source_session_id: sessionId,
      model: { ...MODEL },
    });
    // Owner-only file and directory: the value is private to the block.
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readLiveRoutingRecord(sessionId, descriptor.block_id).capture).toEqual({
      value: ROUTE,
      sessionId,
      model: { ...MODEL },
    });
    expect(validateLiveRoutingRecord(JSON.parse(readFileSync(path, "utf8")))).toEqual([]);
  });

  test("keeps the model scope without an api when none was observed", () => {
    const { sessionId, descriptor } = fixture();
    writeLiveRoutingRecord(sessionId, descriptor.block_id, {
      value: ROUTE,
      sessionId,
      model: { provider: MODEL.provider, id: MODEL.id },
    });
    expect(readLiveRoutingRecord(sessionId, descriptor.block_id).capture?.model).toEqual({
      provider: MODEL.provider,
      id: MODEL.id,
    });
  });

  test("refuses an empty value and an unusable block id", () => {
    const { sessionId, descriptor } = fixture();
    expect(() =>
      writeLiveRoutingRecord(sessionId, descriptor.block_id, {
        value: "",
        sessionId,
        model: { ...MODEL },
      })
    ).toThrow(LiveRoutingRecordError);
    expect(() =>
      writeLiveRoutingRecord(sessionId, "../escape", {
        value: ROUTE,
        sessionId,
        model: { ...MODEL },
      })
    ).toThrow(LiveRoutingRecordError);
  });

  test("fails closed to no capture when the record is corrupt", () => {
    const { sessionId, descriptor } = fixture();
    const path = getLiveRoutingRecordPath(sessionId, descriptor.block_id);
    mkdirSync(join(path, ".."), { recursive: true });

    writeFileSync(path, "{ not json", "utf8");
    expect(readLiveRoutingRecord(sessionId, descriptor.block_id).capture).toBeUndefined();
    expect(readLiveRoutingRecord(sessionId, descriptor.block_id).warning).toBeDefined();

    writeFileSync(path, JSON.stringify({ version: 2, conversation_id: ROUTE }), "utf8");
    expect(readLiveRoutingRecord(sessionId, descriptor.block_id).capture).toBeUndefined();

    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        conversation_id: "",
        source_session_id: sessionId,
        model: { ...MODEL },
      }),
      "utf8"
    );
    expect(readLiveRoutingRecord(sessionId, descriptor.block_id).capture).toBeUndefined();
  });

  test("survives prepared-sidecar expiry under the active claim", () => {
    sequence += 1;
    const sessionId = `routing-record-${sequence}`;
    const messages = [0, 1, 2, 3].flatMap((n) => [
      { role: "user", content: [{ type: "text", text: `user ${n}` }] },
      { role: "assistant", content: [{ type: "text", text: `assistant ${n}` }] },
    ]);
    const sessionFile = writeSessionFile(tempAgentDir, sessionId, { messages });
    const { entries } = parseSessionFile(sessionFile);
    const entryIds = entries.map((entry) => entry.id);
    const acquired = acquireClaim(
      sessionId,
      createExtractionId(new Date("2026-01-01T00:00:00Z"), "seed1234")
    );
    if (acquired.status !== "acquired") throw new Error("expected claim");
    releases.push(() => releaseClaim(sessionId, acquired.claim));
    const { extractionId } = ensureLiveRun(sessionId, { claim: acquired.claim });
    const config: Parameters<typeof prepareLiveSourceChunk>[0]["config"] = {
      retainContent: { assistant: ["text"], user: ["text"], toolResult: [] },
      strip: { topLevel: [], message: [] },
      toolFilter: {},
    };
    const descriptors: LiveBlockDescriptor[] = [];
    for (let n = 0; n < 4; n++) {
      const range = entryIds.slice(n * 2, n * 2 + 2);
      const chunk = prepareLiveSourceChunk({ entries, entryIds: range, config });
      descriptors.push({
        method: LIVE_EXTRACTION_METHOD,
        session_id: sessionId,
        source_session_file: sessionFile,
        block_id: `block-${n + 1}`,
        extraction_id: extractionId,
        start_entry_id: range[0] as string,
        end_entry_id: range[range.length - 1] as string,
        current_anchor_entry_id: entryIds[entryIds.length - 1] as string,
        native_entry_ids: range,
        cwd: "/test",
        bank_id: "bank-1",
        source_chunk: chunk,
        request: { model: MODEL.id, provider: MODEL.provider, api: MODEL.api },
        created_at: "2026-01-01T00:00:00Z",
      });
    }
    for (const descriptor of descriptors) {
      enqueueLiveBlock(sessionId, descriptor, { claim: acquired.claim, extractionId });
    }
    for (const descriptor of descriptors) {
      const block: LiveBlockDescriptor = { ...descriptor, prepared_snapshot: true };
      writeLivePreparedSnapshot(block, snapshotFor(block));
      writeLiveRoutingRecord(sessionId, block.block_id, {
        value: `${ROUTE}-${block.block_id}`,
        sessionId,
        model: { ...MODEL },
      });
      markLiveBlockRunning(sessionId, block.block_id, { claim: acquired.claim });
      commitLiveBlock(sessionId, block.block_id, {
        mode: "extract",
        claim: acquired.claim,
        result: { memories: [], changes: { created: [], updated: [], removed: [] } },
      });
    }

    reconcileLivePreparedSnapshots(sessionId, { extractionId, claim: acquired.claim });

    // The committed sidecar beyond the two-block grace expired...
    expect(existsSync(livePreparedSnapshotPath(sessionId, extractionId, "block-1"))).toBe(false);
    // ...but the routing record beside it is still replayable.
    expect(existsSync(getLiveRoutingRecordPath(sessionId, "block-1"))).toBe(true);
    expect(readLiveRoutingRecord(sessionId, "block-1").capture?.value).toBe(`${ROUTE}-block-1`);
    expect(readLiveRoutingRecord(sessionId, "block-4").capture?.value).toBe(`${ROUTE}-block-4`);
  });
});

function snapshotFor(descriptor: LiveBlockDescriptor): LivePreparedPrefixSnapshot {
  return {
    version: 1,
    model: { ...MODEL },
    sourceSessionId: descriptor.session_id,
    payload: { messages: [{ role: "user", content: "hi" }] },
    capturedAt: "2026-01-01T00:00:01Z",
    finalAssistant: {
      role: "assistant",
      content: [{ type: "text", text: "done" }],
      api: MODEL.api,
      provider: MODEL.provider,
      model: MODEL.id,
      timestamp: 7,
    } as never,
    scope: {
      sessionId: descriptor.session_id,
      startEntryId: descriptor.start_entry_id,
      endEntryId: descriptor.end_entry_id,
      nativeEntryIds: [...descriptor.native_entry_ids],
    },
  };
}
