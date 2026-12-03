/**
 * Behavior tests for the legacy display-record alias: pre-rename native
 * session entries spell the block id `item_id` and stay visible. Kept for as
 * long as such entries exist.
 */

import { describe, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseSessionFile } from "../../src/document";
import { liveExtractionRecordsFromEntries } from "../../src/live-extraction/display-types";
import { setupTempAgentDir } from "../fixtures";

describe("legacy display-record alias", () => {
  it("keeps pre-rename native entries visible (item_id is read as block_id)", () => {
    const agentDir = setupTempAgentDir("display-legacy-alias");
    const sessionId = "legacy-display-123";
    const sessionFile = join(agentDir, `${sessionId}.jsonl`);
    const legacy = {
      version: 1,
      session_id: sessionId,
      item_id: "old-block",
      source_anchor_entry_id: "m1",
      attempt: 1,
      status: "complete",
      memories: ["a fact"],
      updated: [],
      removed: [],
    };
    writeFileSync(
      sessionFile,
      `${JSON.stringify({ type: "session", id: sessionId, timestamp: "2026-01-01T00:00:00Z", cwd: "/test" })}\n` +
        `${JSON.stringify({
          type: "message",
          id: "m1",
          parentId: null,
          timestamp: "2026-01-01T00:00:01Z",
          message: { role: "assistant", content: [{ type: "text", text: "world" }] },
        })}\n` +
        `${JSON.stringify({
          type: "custom",
          customType: "hindsight-extraction",
          id: "display-old",
          parentId: "m1",
          timestamp: "2026-01-01T00:00:02Z",
          data: legacy,
        })}\n`
    );

    const entries = parseSessionFile(sessionFile).entries as unknown as Parameters<
      typeof liveExtractionRecordsFromEntries
    >[0];
    const records = liveExtractionRecordsFromEntries(entries);
    expect(records).toHaveLength(1);
    expect(records[0]?.block_id).toBe("old-block");
    expect(records[0]?.memories).toEqual(["a fact"]);
  });

  it("does not disturb current-shape records", () => {
    const agentDir = setupTempAgentDir("display-current-alias");
    const sessionId = "current-display-123";
    const sessionFile = join(agentDir, `${sessionId}.jsonl`);
    writeFileSync(
      sessionFile,
      `${JSON.stringify({ type: "session", id: sessionId, timestamp: "2026-01-01T00:00:00Z", cwd: "/test" })}\n` +
        `${JSON.stringify({
          type: "custom",
          customType: "hindsight-extraction",
          id: "display-new",
          parentId: null,
          timestamp: "2026-01-01T00:00:02Z",
          data: {
            version: 1,
            session_id: sessionId,
            block_id: "new-block",
            item_id: "other",
            source_anchor_entry_id: "m1",
            attempt: 0,
            status: "queued",
            memories: [],
            updated: [],
            removed: [],
          },
        })}\n`
    );

    const entries = parseSessionFile(sessionFile).entries as unknown as Parameters<
      typeof liveExtractionRecordsFromEntries
    >[0];
    const records = liveExtractionRecordsFromEntries(entries);
    expect(records).toHaveLength(1);
    expect(records[0]?.block_id).toBe("new-block");
  });
});
