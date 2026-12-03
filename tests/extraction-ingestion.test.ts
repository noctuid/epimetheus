import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { HindsightClientWrapper } from "../src/client";
import { registerCommands } from "../src/commands";
import { getDataDir } from "../src/data-dir";
import { parseSessionFile } from "../src/document";
import { getActiveClaimDir } from "../src/extraction/store";
import epimetheus from "../src/index";
import { LIVE_EXTRACTION_METHOD } from "../src/live-extraction/descriptor";
import { prepareLiveSourceChunk } from "../src/live-extraction/source";
import {
  commitLiveBlock,
  enqueueLiveBlock,
  markLiveBlockRunning,
  readLiveStateFile,
} from "../src/live-extraction/store";
import { getRecordedExtractionMethod, readMetaFile } from "../src/meta";
import { hasPendingFlag, touchPendingFlag } from "../src/queue";
import { flushCurrentSession, parseAndUpsertSession } from "../src/retention";
import { markStartupReady, resetRuntimeState } from "../src/runtime-state";
import {
  cleanupSession,
  createMockClient,
  createMockContext,
  createMockPi,
  HINDSIGHT_ENV_KEYS,
  saveEnvKeys,
  setupTempAgentDir,
  testConfig,
} from "./fixtures";

setupTempAgentDir("extraction-ingestion");
let count = 0;
const ids: string[] = [];
let restoreEnv: () => void;
beforeEach(() => {
  resetRuntimeState();
  restoreEnv = saveEnvKeys(HINDSIGHT_ENV_KEYS);
});
afterEach(() => {
  restoreEnv();
  mock.restore();
  resetRuntimeState();
  for (const id of ids.splice(0)) cleanupSession(id);
});

function source(method?: unknown, retained = true) {
  const id = `ingestion-${++count}`;
  ids.push(id);
  const ctx = createMockContext({ _sessionId: id, _retained: retained });
  const path = ctx.sessionManager.getSessionFile()!;
  if (method !== undefined)
    appendFileSync(
      path,
      `${JSON.stringify({ type: "custom", customType: "hindsight-meta", data: { retained, extractionMethod: method } })}\n`
    );
  return { id, ctx, path };
}

function command(client: HindsightClientWrapper, ctx: ExtensionContext, ready = true) {
  const pi = createMockPi();
  registerCommands(
    pi,
    testConfig,
    client,
    () => null,
    () => null,
    () => {},
    () => ready,
    { configPath: undefined, envVars: [], validationWarnings: [] }
  );
  const registered = pi.commands.get("hindsight") as {
    handler(args: string, ctx: ExtensionContext): Promise<void>;
  };
  return { pi, invoke: (args: string) => registered.handler(args, ctx) };
}

it("forced ingestion records Retain and does not switch when its configured default changes", async () => {
  const s = source();
  const client = createMockClient();
  await parseAndUpsertSession(s.path, s.id, testConfig, client, s.ctx);
  expect(getRecordedExtractionMethod(parseSessionFile(s.path).entries)).toBe("retain");
  expect(readMetaFile(s.id)?.extractionMethod).toBe("retain");
  await parseAndUpsertSession(
    s.path,
    s.id,
    { ...testConfig, defaultExtractionMethod: "main-agent-live" },
    client,
    s.ctx
  );
  expect(client.retain).toHaveBeenCalledTimes(2);
});

it("explains how to repair a method that becomes malformed before Retain ingestion", async () => {
  const s = source("retain");
  const client = createMockClient();
  const document = await import("../src/document");
  const parseOriginal = document.parseSessionFile;
  let changed = false;
  spyOn(document, "parseSessionFile").mockImplementation((path) => {
    const parsed = parseOriginal(path);
    if (path === s.path && !changed) {
      changed = true;
      appendFileSync(
        path,
        `${JSON.stringify({ type: "custom", customType: "hindsight-meta", data: { retained: true, extractionMethod: "broken" } })}\n`
      );
    }
    return parsed;
  });
  await parseAndUpsertSession(s.path, s.id, testConfig, client, s.ctx);
  expect(changed).toBe(true);
  expect(client.retain).not.toHaveBeenCalled();
  expect(s.ctx.ui.notify).toHaveBeenCalledWith(
    expect.stringContaining("repair it with /hindsight extraction-method"),
    "error"
  );
});
for (const method of ["main-agent-live", "unknown-method"]) {
  it(`never sends ${method} session work through ordinary Retain`, async () => {
    const s = source(method);
    const client = createMockClient();
    touchPendingFlag(s.id);
    await flushCurrentSession(s.id, s.path, testConfig, client, s.ctx);
    await parseAndUpsertSession(s.path, s.id, testConfig, client, s.ctx, undefined, {
      requirePending: false,
      fresh: true,
    });
    expect(client.retain).not.toHaveBeenCalled();
    expect(client.retainBatch).not.toHaveBeenCalled();
    expect(hasPendingFlag(s.id)).toBe(true);
    expect(s.ctx.ui.notify).toHaveBeenCalled();
  });
}

it("flushes a live session with no pending marker through the import path", async () => {
  const s = source("main-agent-live");
  markStartupReady();
  appendFileSync(
    s.path,
    `${JSON.stringify({
      type: "message",
      id: `${s.id}-live-source`,
      parentId: null,
      timestamp: new Date().toISOString(),
      message: { role: "user", content: [{ type: "text", text: "Live source" }] },
    })}\n`
  );
  const parsed = parseSessionFile(s.path);
  const entries = parsed.entries.filter(
    (entry) => typeof entry.id === "string" && entry.id.length > 0
  );
  const messageIds = entries
    .filter((entry) => entry.type === "message" && entry.message)
    .map((entry) => entry.id);
  const chunk = prepareLiveSourceChunk({
    entries,
    entryIds: messageIds,
    config: testConfig,
  });
  const blockId = "live-dispatch-block";
  enqueueLiveBlock(s.id, {
    method: LIVE_EXTRACTION_METHOD,
    session_id: s.id,
    source_session_file: s.path,
    block_id: blockId,
    extraction_id: "2026-01-01T00-00-00.000Z-deadbeef",
    start_entry_id: messageIds[0] as string,
    end_entry_id: messageIds.at(-1) as string,
    current_anchor_entry_id: messageIds.at(-1) as string,
    native_entry_ids: messageIds,
    cwd: parsed.header.cwd,
    bank_id: testConfig.bankId,
    source_chunk: chunk,
    request: { model: "faux-model", provider: "faux", api: "faux" },
    created_at: new Date().toISOString(),
  });
  markLiveBlockRunning(s.id, blockId);
  const ref = { chunk_id: chunk.chunk_id, memory_id: 1 };
  commitLiveBlock(s.id, blockId, {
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

  const client = createMockClient();
  const importDocuments = mock(async () => ({ success: true, operationId: "op-dispatch" }));
  const getOperationStatus = mock(async () => ({ success: true, status: "completed" }));
  const getBankExtractionInputs = mock(async () => ({
    success: true,
    inputs: { retainMission: "Remember durable facts.", entityLabels: [] },
  }));
  Object.assign(client, { importDocuments, getOperationStatus, getBankExtractionInputs });

  await flushCurrentSession(s.id, s.path, testConfig, client, s.ctx);

  expect(importDocuments).toHaveBeenCalledTimes(1);
  expect(client.retain).not.toHaveBeenCalled();
  expect(client.retainBatch).not.toHaveBeenCalled();
  expect(readLiveStateFile(s.id).receipt?.operation_id).toBe("op-dispatch");
});

it("parse-only preserves recorded method in review metadata without enrolling or rewriting source", async () => {
  const s = source("main-agent-live");
  const before = readFileSync(s.path, "utf8");
  const client = createMockClient();
  const commands = command(client, s.ctx);
  await commands.invoke("parse-session");
  expect(readMetaFile(s.id)?.extractionMethod).toBe("main-agent-live");
  expect(readFileSync(s.path, "utf8")).toBe(before);
  expect(commands.pi.appendedEntries).toHaveLength(0);
  expect(client.retain).not.toHaveBeenCalled();
});

it("fresh flush deliberately ingests a clean Retain session without a marker", async () => {
  const s = source();
  const client = createMockClient();
  await command(client, s.ctx).invoke("flush --fresh");
  expect(client.retain).toHaveBeenCalledTimes(1);
});

it("ordinary Retain sends only source after the rotation boundary", async () => {
  const s = source("retain");
  appendFileSync(
    s.path,
    `${[
      { type: "custom", customType: "hindsight-ignore-prior", data: { version: 1 } },
      {
        type: "message",
        id: "fresh-u",
        parentId: null,
        timestamp: "2026-01-01T00:00:01Z",
        message: { role: "user", content: [{ type: "text", text: "fresh source after rotation" }] },
      },
    ]
      .map((entry) => JSON.stringify(entry))
      .join("\n")}\n`
  );
  const client = createMockClient();
  await parseAndUpsertSession(s.path, s.id, testConfig, client, s.ctx);
  expect(client.retain).toHaveBeenCalledTimes(1);
  const payload = (client.retain as ReturnType<typeof mock>).mock.calls[0]?.[0] as {
    content: string;
  };
  expect(payload.content).toContain("fresh source after rotation");
  expect(payload.content).not.toContain("Hello");
});

it("invalid rotation boundaries preserve pending work and never call Retain", async () => {
  const s = source("retain");
  touchPendingFlag(s.id);
  appendFileSync(
    s.path,
    `${JSON.stringify({ type: "custom", customType: "hindsight-ignore-prior", data: { version: 2 } })}\n`
  );
  const client = createMockClient();
  await parseAndUpsertSession(s.path, s.id, testConfig, client, s.ctx);
  expect(client.retain).not.toHaveBeenCalled();
  expect(client.retainBatch).not.toHaveBeenCalled();
  expect(hasPendingFlag(s.id)).toBe(true);
  expect(s.ctx.ui.notify).toHaveBeenCalledWith(
    expect.stringContaining("hindsight-ignore-prior"),
    "error"
  );
});

it("fresh commands reject unknown arguments before doing any ingestion", async () => {
  const s = source("main-agent-live");
  const client = createMockClient();
  touchPendingFlag(s.id);
  const commands = command(client, s.ctx);
  for (const name of ["flush", "extract-session", "parse-and-upsert-session"])
    await commands.invoke(`${name} --fresh extra`);
  expect(client.retain).not.toHaveBeenCalled();
  expect(commands.pi.appendedEntries).toHaveLength(0);
  expect(hasPendingFlag(s.id)).toBe(true);
});

it("extract-session stays operational-blocked before readiness with no metadata or queue changes", async () => {
  const s = source("main-agent-live");
  const client = createMockClient();
  const before = readFileSync(s.path, "utf8");
  const commands = command(client, s.ctx, false);
  await commands.invoke("extract-session --fresh");
  expect(client.retain).not.toHaveBeenCalled();
  expect(readFileSync(s.path, "utf8")).toBe(before);
  expect(commands.pi.appendedEntries).toHaveLength(0);
  expect(hasPendingFlag(s.id)).toBe(false);
  expect(s.ctx.ui.notify).toHaveBeenCalledWith(
    expect.stringContaining("operational commands"),
    "warning"
  );
});

it("unknown extraction ownership prevents a method switch even without claim metadata", async () => {
  const s = source();
  mkdirSync(getActiveClaimDir(s.id), { recursive: true });
  const commands = command(createMockClient(), s.ctx, false);
  await commands.invoke("extraction-method main-agent-live");
  expect(commands.pi.appendedEntries).toHaveLength(0);
  expect(s.ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Cannot switch"), "warning");
});

it("retention-disabled fresh extraction never falls back or discards committed artifacts", async () => {
  const s = source("main-agent-live", false);
  const artifact = join(getDataDir(), "extractions", s.id, "preserved.txt");
  mkdirSync(join(getDataDir(), "extractions", s.id), { recursive: true });
  writeFileSync(artifact, "committed evidence");
  const client = createMockClient();
  await command(client, s.ctx).invoke("extract-session --fresh");
  expect(client.retain).not.toHaveBeenCalled();
  expect(existsSync(artifact)).toBe(true);
  expect(readFileSync(artifact, "utf8")).toBe("committed evidence");
});

describe("lifecycle extraction selection", () => {
  for (const event of [
    "session_before_switch",
    "session_before_fork",
    "session_before_tree",
    "session_compact",
    "session_shutdown",
  ]) {
    it(`${event} honors an unavailable recorded method without Retain fallback`, async () => {
      const s = source("main-agent-live");
      const directory = getDataDir();
      mkdirSync(directory, { recursive: true });
      writeFileSync(
        join(directory, "config.json"),
        JSON.stringify({
          enabled: true,
          apiUrl: testConfig.apiUrl,
          apiKey: testConfig.apiKey,
          bankId: testConfig.bankId,
          observationScopes: testConfig.observationScopes,
          autoRecallEnabled: false,
          autoFlushSessionOn: ["switch", "fork", "tree", "compact", "reload"],
          autoFlushPendingOn: [],
        })
      );
      spyOn(HindsightClientWrapper.prototype, "healthCheck").mockResolvedValue({ success: true });
      spyOn(HindsightClientWrapper.prototype, "getServerVersion").mockResolvedValue({
        success: true,
        version: "0.9.0",
      });
      const retain = spyOn(HindsightClientWrapper.prototype, "retain").mockResolvedValue({
        success: true,
      });
      const pi = createMockPi();
      epimetheus(pi);
      const startup = pi.handlers.get("session_start");
      if (!startup) throw new Error("Missing startup handler");
      await startup({ reason: "resume" }, s.ctx);
      touchPendingFlag(s.id);
      const handler = pi.handlers.get(event);
      if (!handler) throw new Error(`Missing ${event} handler`);
      await handler(
        event === "session_shutdown"
          ? { reason: "reload" }
          : { reason: "resume", position: "at", entryId: "leaf" },
        s.ctx
      );
      expect(retain).not.toHaveBeenCalled();
      expect(hasPendingFlag(s.id)).toBe(true);
    });
  }
});
