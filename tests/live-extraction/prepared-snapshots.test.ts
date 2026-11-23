/**
 * Durable prepared-body sidecar tests.
 *
 * Exercises the real filesystem store in an isolated temp agent directory with
 * explicit session/block ids. No model, network, or user-agent-directory writes.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseSessionFile } from "../../src/document";
import { acquireClaim, createExtractionId, releaseClaim } from "../../src/extraction/store";
import {
  LIVE_EXTRACTION_METHOD,
  type LiveBlockDescriptor,
} from "../../src/live-extraction/descriptor";
import type { LivePreparedPrefixSnapshot } from "../../src/live-extraction/prepared-capture";
import {
  LivePreparedSnapshotError,
  livePreparedSnapshotPath,
  PREPARED_SNAPSHOT_FILENAME,
  readLivePreparedSnapshot,
  reconcileLivePreparedSnapshots,
  removeLivePreparedSnapshot,
  validateLivePreparedSnapshot,
  writeLivePreparedSnapshot,
} from "../../src/live-extraction/prepared-snapshots";
import { prepareLiveSourceChunk } from "../../src/live-extraction/source";
import {
  commitLiveBlock,
  enqueueLiveBlock,
  ensureLiveRun,
  loadLiveQueue,
  markLiveBlockRunning,
} from "../../src/live-extraction/store";
import { setupTempAgentDir, writeSessionFile } from "../fixtures";

const agentDir = setupTempAgentDir("live-prepared-snapshots");

const MODEL = { provider: "test-provider", id: "test-model", api: "test-api" };

let sequence = 0;

function fixture(blockId = "block-1"): { sessionId: string; descriptor: LiveBlockDescriptor } {
  sequence += 1;
  const sessionId = `prepared-snapshot-${sequence}`;
  const sessionFile = writeSessionFile(agentDir, sessionId, {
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

function assistant(timestamp = 7) {
  return {
    role: "assistant",
    content: [{ type: "text", text: "done" }],
    api: MODEL.api,
    provider: MODEL.provider,
    model: MODEL.id,
    timestamp,
  };
}

function snapshotFor(
  descriptor: LiveBlockDescriptor,
  overrides: Partial<LivePreparedPrefixSnapshot> = {}
): LivePreparedPrefixSnapshot {
  return {
    version: 1,
    model: { ...MODEL },
    sourceSessionId: descriptor.session_id,
    payload: { messages: [{ role: "user", content: "hi" }] },
    capturedAt: "2026-01-01T00:00:01Z",
    finalAssistant: assistant() as never,
    scope: {
      sessionId: descriptor.session_id,
      startEntryId: descriptor.start_entry_id,
      endEntryId: descriptor.end_entry_id,
      nativeEntryIds: [...descriptor.native_entry_ids],
    },
    ...overrides,
  };
}

describe("validateLivePreparedSnapshot", () => {
  test("accepts an exact snapshot and rejects model/source/scope/payload mismatches", () => {
    const { descriptor } = fixture();
    const snapshot = snapshotFor(descriptor);
    expect(validateLivePreparedSnapshot(snapshot, descriptor)).toEqual({ ok: true });

    expect(validateLivePreparedSnapshot({ ...snapshot, version: 2 }, descriptor).reason).toBe(
      "snapshot version mismatch"
    );
    expect(
      validateLivePreparedSnapshot({ ...snapshot, model: { ...MODEL, id: "other" } }, descriptor)
        .reason
    ).toBe("physical model mismatch");
    expect(
      validateLivePreparedSnapshot({ ...snapshot, sourceSessionId: "other" }, descriptor).reason
    ).toBe("source session mismatch");
    expect(
      validateLivePreparedSnapshot({ ...snapshot, payload: { contents: [] } }, descriptor).reason
    ).toBe("unsupported provider payload");
    expect(
      validateLivePreparedSnapshot({ ...snapshot, finalAssistant: undefined }, descriptor).reason
    ).toBe("final assistant malformed");
    expect(
      validateLivePreparedSnapshot(
        {
          ...snapshot,
          scope: { ...snapshot.scope, endEntryId: "different" },
        },
        descriptor
      ).reason
    ).toBe("settled scope mismatch");
    expect(
      validateLivePreparedSnapshot(
        { ...snapshot, scope: { ...snapshot.scope, nativeEntryIds: [] } },
        descriptor
      ).reason
    ).toBe("settled scope mismatch");
  });

  test("accepts the paired conversation id and rejects a malformed one", () => {
    const { descriptor } = fixture();
    const snapshot = snapshotFor(descriptor, { conversationId: "nw-conversation-1" });
    expect(validateLivePreparedSnapshot(snapshot, descriptor)).toEqual({ ok: true });
    expect(
      validateLivePreparedSnapshot({ ...snapshot, conversationId: "" }, descriptor).reason
    ).toBe("conversation id malformed");
    expect(
      validateLivePreparedSnapshot({ ...snapshot, conversationId: 7 }, descriptor).reason
    ).toBe("conversation id malformed");
  });

  test("accepts Responses input payloads and rejects top-level transport metadata", () => {
    const { descriptor } = fixture();
    const responses = snapshotFor(descriptor, { payload: { input: [] } });
    expect(validateLivePreparedSnapshot(responses, descriptor)).toEqual({ ok: true });

    for (const key of ["authorization", "apiKey", "headers", "cookie", "routingHeader"]) {
      const transport = snapshotFor(descriptor, {
        payload: { messages: [], [key]: "secret" },
      });
      const result = validateLivePreparedSnapshot(transport, descriptor);
      expect(result.ok).toBe(false);
      expect(result.reason).toBe("snapshot contains transport metadata");
    }
    const topLevel = { ...snapshotFor(descriptor), authorization: "secret" };
    expect(validateLivePreparedSnapshot(topLevel, descriptor).reason).toBe(
      "snapshot contains transport metadata"
    );
  });

  test("never rejects transport-like keys nested in conversation or tool JSON", () => {
    const { descriptor } = fixture();
    const nested = snapshotFor(descriptor, {
      payload: {
        messages: [
          {
            role: "user",
            content: [{ type: "text", text: JSON.stringify({ apikey: "user-value" }) }],
          },
        ],
      },
    });
    expect(validateLivePreparedSnapshot(nested, descriptor)).toEqual({ ok: true });
  });
});

describe("prepared snapshot path", () => {
  test("derives only from safe session/run/block coordinates", () => {
    const { descriptor } = fixture();
    const path = livePreparedSnapshotPath(
      descriptor.session_id,
      descriptor.extraction_id,
      descriptor.block_id
    );
    expect(path.endsWith(join("blocks", descriptor.block_id, PREPARED_SNAPSHOT_FILENAME))).toBe(
      true
    );

    expect(() =>
      livePreparedSnapshotPath("..", descriptor.extraction_id, descriptor.block_id)
    ).toThrow(LivePreparedSnapshotError);
    expect(() => livePreparedSnapshotPath(descriptor.session_id, "not-a-run", "block")).toThrow(
      LivePreparedSnapshotError
    );
    expect(() =>
      livePreparedSnapshotPath(descriptor.session_id, descriptor.extraction_id, "../escape")
    ).toThrow(LivePreparedSnapshotError);
  });
});

describe("write/read/remove", () => {
  test("round-trips with owner-only permissions and no temp files", () => {
    const { descriptor } = fixture();
    const snapshot = snapshotFor(descriptor);
    writeLivePreparedSnapshot(descriptor, snapshot);

    const path = livePreparedSnapshotPath(
      descriptor.session_id,
      descriptor.extraction_id,
      descriptor.block_id
    );
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(path, "..")).mode & 0o777).toBe(0o700);
    expect(readdirSync(join(path, "..")).filter((name) => name.includes(".tmp"))).toEqual([]);

    expect(readLivePreparedSnapshot(descriptor)).toEqual({});
    const flagged: LiveBlockDescriptor = { ...descriptor, prepared_snapshot: true };
    expect(readLivePreparedSnapshot(flagged).snapshot).toEqual(snapshot);

    removeLivePreparedSnapshot(flagged);
    expect(existsSync(path)).toBe(false);
    removeLivePreparedSnapshot(flagged);
  });

  test("preserves the captured provider payload key order", () => {
    const { descriptor } = fixture();
    const snapshot = snapshotFor(descriptor, {
      payload: {
        model: "m",
        messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        tools: [
          {
            name: "t",
            input_schema: {
              type: "object",
              properties: { z: { type: "string" }, a: { type: "number" } },
            },
          },
        ],
      },
    });
    const before = JSON.stringify(snapshot.payload);
    writeLivePreparedSnapshot(descriptor, snapshot);
    const loaded = readLivePreparedSnapshot({ ...descriptor, prepared_snapshot: true }).snapshot;
    expect(loaded).toBeDefined();
    expect(JSON.stringify(loaded?.payload)).toBe(before);
  });

  test("refuses an invalid snapshot and writes nothing", () => {
    const { descriptor } = fixture();
    const path = livePreparedSnapshotPath(
      descriptor.session_id,
      descriptor.extraction_id,
      descriptor.block_id
    );
    expect(() =>
      writeLivePreparedSnapshot(
        descriptor,
        snapshotFor(descriptor, { payload: { messages: [], authorization: "x" } })
      )
    ).toThrow(LivePreparedSnapshotError);
    expect(() =>
      writeLivePreparedSnapshot(
        descriptor,
        snapshotFor(descriptor, { model: { ...MODEL, id: "x" } })
      )
    ).toThrow(LivePreparedSnapshotError);
    expect(existsSync(path)).toBe(false);
  });

  test("a missing sidecar reads quietly; a corrupt or mismatched one warns", () => {
    const { descriptor } = fixture();
    const flagged: LiveBlockDescriptor = { ...descriptor, prepared_snapshot: true };
    // Expected absence: no warning, reconstruction falls back quietly.
    expect(readLivePreparedSnapshot(flagged)).toEqual({});

    writeLivePreparedSnapshot(descriptor, snapshotFor(descriptor));
    const corruptPath = livePreparedSnapshotPath(
      descriptor.session_id,
      descriptor.extraction_id,
      descriptor.block_id
    );
    writeFileSync(corruptPath, "{not json");
    const corrupt = readLivePreparedSnapshot(flagged);
    expect(corrupt.snapshot).toBeUndefined();
    expect(corrupt.warning).toBeDefined();

    writeLivePreparedSnapshot(descriptor, snapshotFor(descriptor));
    const path = livePreparedSnapshotPath(
      descriptor.session_id,
      descriptor.extraction_id,
      descriptor.block_id
    );
    // A descriptor that no longer matches the persisted scope falls back.
    const changed: LiveBlockDescriptor = {
      ...flagged,
      native_entry_ids: [...descriptor.native_entry_ids, "extra"],
    };
    const mismatched = readLivePreparedSnapshot(changed);
    expect(mismatched.snapshot).toBeUndefined();
    expect(mismatched.warning).toBeDefined();

    expect(readFileSync(path, "utf8")).not.toContain("authorization");
    expect(readFileSync(path, "utf8")).not.toContain("X-NW-Conversation-ID");
  });
});

describe("reconcileLivePreparedSnapshots", () => {
  let release: (() => void) | undefined;

  beforeEach(() => {
    release = undefined;
  });

  afterEach(() => {
    release?.();
  });

  test("keeps committed sidecars and removes only orphans under the active claim", () => {
    const { sessionId: id, descriptor } = fixture("block-1");
    const acquired = acquireClaim(id, descriptor.extraction_id);
    if (acquired.status !== "acquired") throw new Error("expected claim");
    release = () => releaseClaim(id, acquired.claim);
    const { extractionId } = ensureLiveRun(id, { claim: acquired.claim });
    for (const blockId of ["block-1", "block-2"]) {
      enqueueLiveBlock(
        id,
        { ...descriptor, block_id: blockId, extraction_id: extractionId },
        { claim: acquired.claim, extractionId }
      );
    }

    const queued: LiveBlockDescriptor = {
      ...descriptor,
      extraction_id: extractionId,
      prepared_snapshot: true,
    };
    const second: LiveBlockDescriptor = { ...queued, block_id: "block-2" };
    const orphan: LiveBlockDescriptor = { ...queued, block_id: "orphan-block" };
    writeLivePreparedSnapshot(queued, snapshotFor(queued));
    writeLivePreparedSnapshot(second, snapshotFor(second));
    writeLivePreparedSnapshot(orphan, snapshotFor(orphan));

    // Complete block-2 so its committed output supersedes the sidecar.
    markLiveBlockRunning(id, "block-2", { claim: acquired.claim });
    commitLiveBlock(id, "block-2", {
      mode: "extract",
      claim: acquired.claim,
      result: { memories: [], changes: { created: [], updated: [], removed: [] } },
    });

    // Without the active claim nothing is deleted.
    reconcileLivePreparedSnapshots(id, { extractionId });
    expect(existsSync(livePreparedSnapshotPath(id, extractionId, "orphan-block"))).toBe(true);

    reconcileLivePreparedSnapshots(id, { extractionId, claim: acquired.claim });
    expect(loadLiveQueue(id, extractionId).blocks.map((block) => block.block_id)).toEqual([
      "block-1",
      "block-2",
    ]);
    expect(existsSync(livePreparedSnapshotPath(id, extractionId, "block-1"))).toBe(true);
    expect(existsSync(livePreparedSnapshotPath(id, extractionId, "block-2"))).toBe(true);
    expect(existsSync(livePreparedSnapshotPath(id, extractionId, "orphan-block"))).toBe(false);
  });

  test("expires committed captures beyond the two-block grace, but never one that owes a redo", () => {
    sequence += 1;
    const sessionId = `prepared-snapshot-${sequence}`;
    const messages = [0, 1, 2, 3].flatMap((n) => [
      { role: "user", content: [{ type: "text", text: `user ${n}` }] },
      { role: "assistant", content: [{ type: "text", text: `assistant ${n}` }] },
    ]);
    const sessionFile = writeSessionFile(agentDir, sessionId, { messages });
    const { entries } = parseSessionFile(sessionFile);
    const entryIds = entries.map((entry) => entry.id);
    const acquired = acquireClaim(
      sessionId,
      createExtractionId(new Date("2026-01-01T00:00:00Z"), "seed1234")
    );
    if (acquired.status !== "acquired") throw new Error("expected claim");
    release = () => releaseClaim(sessionId, acquired.claim);
    const { extractionId } = ensureLiveRun(sessionId, { claim: acquired.claim });
    const config: Parameters<typeof prepareLiveSourceChunk>[0]["config"] = {
      retainContent: { assistant: ["text"], user: ["text"], toolResult: [] },
      strip: { topLevel: [], message: [] },
      toolFilter: {},
    };
    const descriptors: LiveBlockDescriptor[] = [];
    for (let n = 0; n < 4; n++) {
      // One message pair per block, so every block has its own source chunk.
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
      markLiveBlockRunning(sessionId, block.block_id, { claim: acquired.claim });
      commitLiveBlock(sessionId, block.block_id, {
        mode: "extract",
        claim: acquired.claim,
        result: { memories: [], changes: { created: [], updated: [], removed: [] } },
      });
    }
    // block-1 is committed but now owes a redo; its capture must survive expiry.
    markLiveBlockRunning(sessionId, "block-1", {
      claim: acquired.claim,
      mode: "reroll",
    });

    reconcileLivePreparedSnapshots(sessionId, { extractionId, claim: acquired.claim });
    expect(existsSync(livePreparedSnapshotPath(sessionId, extractionId, "block-1"))).toBe(true);
    expect(existsSync(livePreparedSnapshotPath(sessionId, extractionId, "block-2"))).toBe(false);
    expect(existsSync(livePreparedSnapshotPath(sessionId, extractionId, "block-3"))).toBe(true);
    expect(existsSync(livePreparedSnapshotPath(sessionId, extractionId, "block-4"))).toBe(true);
  });
});
