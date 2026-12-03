/**
 * Display-record store: best-effort persistence must never destroy the only
 * saved body, including when the saved copy cannot be read.
 */

import { expect, it, spyOn } from "bun:test";
import * as nodeFs from "node:fs";
import { join } from "node:path";
import { getSessionExtractionDir } from "../../src/extraction/store";
import { writeLiveDisplayRecord } from "../../src/live-extraction/display-store";
import {
  LIVE_EXTRACTION_STATE_VERSION,
  type LiveDisplayRecord,
} from "../../src/live-extraction/display-types";
import { setupTempAgentDir } from "../fixtures";

setupTempAgentDir("live-display-write-io");

const sessionId = "display-read-io";

function accepted(blockId = "block-1"): LiveDisplayRecord {
  return {
    version: LIVE_EXTRACTION_STATE_VERSION,
    session_id: sessionId,
    block_id: blockId,
    source_anchor_entry_id: "a1",
    attempt: 1,
    status: "complete",
    memories: ["accepted body"],
    updated: [],
    removed: [],
  };
}

function savedPath(blockId = "block-1"): string {
  return join(getSessionExtractionDir(sessionId), "display-records", `${blockId}.json`);
}

function savedRecord(blockId = "block-1"): LiveDisplayRecord {
  return JSON.parse(nodeFs.readFileSync(savedPath(blockId), "utf8")) as LiveDisplayRecord;
}

/** Make one path unreadable; every other read passes through. */
function unreadablePath(path: string) {
  const realReadFileSync = nodeFs.readFileSync;
  return spyOn(nodeFs, "readFileSync").mockImplementation(((
    file: Parameters<typeof realReadFileSync>[0],
    ...args: unknown[]
  ) => {
    if (file === path) {
      throw Object.assign(new Error("temporary display read failure"), { code: "EACCES" });
    }
    return (realReadFileSync as (...rest: unknown[]) => unknown)(file, ...args);
  }) as typeof nodeFs.readFileSync);
}

it("an unreadable saved copy is skipped, not overwritten", () => {
  writeLiveDisplayRecord(sessionId, accepted());
  const path = savedPath();
  expect(savedRecord().memories).toEqual(["accepted body"]);

  const unreadable = unreadablePath(path);
  let published: LiveDisplayRecord | undefined;
  try {
    published = writeLiveDisplayRecord(sessionId, {
      ...accepted(),
      attempt: 2,
      status: "running",
      memories: [],
    });
  } finally {
    unreadable.mockRestore();
  }

  // The only saved body survives; absence was not asserted from a read failure.
  expect(savedRecord().memories).toEqual(["accepted body"]);
  // The caller still gets the update to publish.
  expect(published?.attempt).toBe(2);
});

it("no saved copy is normal absence, so the write proceeds", () => {
  const merged = writeLiveDisplayRecord(sessionId, accepted("block-new"));
  expect(merged.memories).toEqual(["accepted body"]);
  expect(savedRecord("block-new").memories).toEqual(["accepted body"]);
});

it("a corrupt saved copy is ignored and the write proceeds", () => {
  nodeFs.mkdirSync(join(getSessionExtractionDir(sessionId), "display-records"), {
    recursive: true,
  });
  nodeFs.writeFileSync(savedPath("block-corrupt"), "{not json");
  const merged = writeLiveDisplayRecord(sessionId, accepted("block-corrupt"));
  expect(merged.memories).toEqual(["accepted body"]);
  expect(savedRecord("block-corrupt").memories).toEqual(["accepted body"]);
});
