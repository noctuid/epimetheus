import { describe, expect, mock, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  buildMessageArrayFromParsedSession,
  parseSessionFile,
  type SessionEntry,
  type SessionHeader,
} from "../src/document";
import { parseCurrentSession } from "../src/parsed-store";
import { sourceEntriesAfterBoundary } from "../src/source-boundary";
import { setupTempAgentDir, testConfig } from "./fixtures";

const dir = setupTempAgentDir("source-boundary");
const time = "2026-09-02T00:00:00.000Z";

function message(
  id: string,
  role: string,
  text: string,
  parentId: string | null = null
): SessionEntry {
  return {
    type: "message",
    id,
    parentId,
    timestamp: time,
    message: { role, content: [{ type: "text", text }] },
  };
}
function marker(id = "boundary", data: unknown = { version: 1 }): SessionEntry {
  return {
    type: "custom",
    customType: "hindsight-ignore-prior",
    data,
    id,
    parentId: null,
    timestamp: time,
  };
}
function session(id: string, entries: SessionEntry[], extra: Partial<SessionHeader> = {}) {
  const header: SessionHeader = { type: "session", id, cwd: "/test", timestamp: time, ...extra };
  const path = join(dir, `${id}.jsonl`);
  writeFileSync(path, `${[header, ...entries].map((entry) => JSON.stringify(entry)).join("\n")}\n`);
  return { path, ...parseSessionFile(path) };
}
function build(id: string, entries: SessionEntry[], extra: Partial<SessionHeader> = {}) {
  const source = session(id, entries, extra);
  return buildMessageArrayFromParsedSession(source.header, source.entries, testConfig);
}
function makeCtx(sessionId: string) {
  const notify = mock((_message: string, _level?: string) => {});
  return {
    notify,
    ctx: {
      sessionManager: { getSessionId: () => sessionId },
      ui: { notify },
    } as unknown as ExtensionContext,
  };
}

describe("rotation source boundaries", () => {
  test("excludes copied history without changing the raw session", () => {
    const source = session("raw-history", [
      message("old-u", "user", "copied old question"),
      message("old-a", "assistant", "copied old answer"),
      marker(),
      message("new-u", "user", "fresh question"),
      message("new-a", "assistant", "fresh answer"),
    ]);
    const before = readFileSync(source.path, "utf8");
    const result = buildMessageArrayFromParsedSession(source.header, source.entries, testConfig);
    expect(result.messages).toHaveLength(2);
    expect(JSON.stringify(result.messages)).toContain("fresh question");
    expect(JSON.stringify(result.messages)).not.toContain("copied old");
    expect(source.entries).toHaveLength(5);
    expect(readFileSync(source.path, "utf8")).toBe(before);
  });

  test("uses the last physical marker rather than timestamp or branch ancestry", () => {
    const result = build("last-marker", [
      message("old", "user", "original prefix"),
      { ...marker("first"), timestamp: "2030-01-01T00:00:00Z" },
      message("between", "user", "between rotations", "old"),
      { ...marker("last"), parentId: "other-branch", timestamp: "2020-01-01T00:00:00Z" },
      message("fresh", "user", "new physical suffix", "between"),
    ]);
    expect(result.messages).toHaveLength(1);
    expect(JSON.stringify(result.messages)).toContain("new physical suffix");
    expect(JSON.stringify(result.messages)).not.toContain("between rotations");
  });

  test("a boundary at the end leaves no eligible source", () => {
    expect(build("empty-suffix", [message("old", "user", "old"), marker()]).messages).toEqual([]);
  });

  test("text and custom_message lookalikes do not create a boundary", () => {
    const result = build("lookalikes", [
      message("before", "user", "keep this history"),
      { ...marker(), type: "custom_message" },
      message("text", "user", "hindsight-ignore-prior"),
      { ...marker("nested"), customType: "unrelated", data: { nested: marker("inner") } },
    ]);
    expect(result.messages).toHaveLength(2);
    expect(JSON.stringify(result.messages)).toContain("keep this history");
  });

  test("does not walk back across the boundary when identifying fork source", () => {
    const parent = session("parent", [
      message("parent-u", "user", "original question"),
      message("parent-a", "assistant", "original answer"),
    ]);
    const result = build(
      "forked",
      [
        message("copied-u", "user", "copied question"),
        message("reassigned-a", "assistant", "copied answer"),
        marker(),
        message("fresh-u", "user", "fork question"),
        message("fresh-a", "assistant", "fork answer"),
      ],
      { parentSession: parent.path }
    );
    expect(result.warning).toBeUndefined();
    expect(result.messages).toHaveLength(2);
    expect(JSON.stringify(result.messages)).not.toContain("copied");
  });

  test("preserves session metadata written before the boundary", () => {
    const source = session("metadata", [
      {
        ...marker("meta"),
        customType: "hindsight-meta",
        data: {
          retained: true,
          tags: ["retained-tag"],
          extraContext: "retained context",
          extractionMethod: "main-agent-live",
        },
      },
      message("old", "user", "old source"),
      marker(),
      message("fresh", "user", "fresh source"),
    ]);
    const { ctx } = makeCtx("metadata");
    const parsed = parseCurrentSession(source.path, "metadata", testConfig, ctx);
    expect(parsed?.messageCount).toBe(1);
    expect(parsed?.sessionUserTags).toEqual(["retained-tag"]);
    expect(parsed?.extraContext).toBe("retained context");
    expect(parsed?.extractionMethod).toBe("main-agent-live");
  });

  for (const data of [null, [], {}, { version: 2 }, { version: "1" }]) {
    test(`invalid marker payload ${JSON.stringify(data)} blocks parsing`, () => {
      const source = session(`invalid-${JSON.stringify(data).replace(/[^a-z0-9]/gi, "")}`, [
        message("old", "user", "must not ingest"),
        marker("bad", data),
        message("fresh", "user", "fresh source"),
      ]);
      expect(() =>
        buildMessageArrayFromParsedSession(source.header, source.entries, testConfig)
      ).toThrow("hindsight-ignore-prior");
      const { ctx, notify } = makeCtx(source.header.id);
      expect(parseCurrentSession(source.path, source.header.id, testConfig, ctx)).toBeNull();
      expect(notify).toHaveBeenCalledWith(expect.stringContaining("ingestion is blocked"), "error");
    });
  }

  test("an invalid earlier marker is not hidden by a later valid marker", () => {
    expect(() =>
      sourceEntriesAfterBoundary([marker("bad", { version: 99 }), marker("valid")])
    ).toThrow("ingestion is blocked");
  });
});
