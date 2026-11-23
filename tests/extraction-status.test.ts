import { describe, expect, mock, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { createExtractStatusSubcommand } from "../src/commands/extraction-status";
import { buildExtractionUsageReport } from "../src/extraction-usage";
import { ensureLiveRun } from "../src/live-extraction/store";
import { setupTempAgentDir, testConfig } from "./fixtures";

setupTempAgentDir("extraction-status");

function makeCtx(sessionId: string, method?: unknown, extraEntries: SessionEntry[] = []) {
  const notify = mock((_message: string, _level?: string) => {});
  const entries: SessionEntry[] = [...extraEntries];
  if (method !== undefined) {
    entries.unshift({
      type: "custom",
      id: "selection",
      parentId: null,
      timestamp: "2026-09-02T00:00:00.000Z",
      customType: "hindsight-meta",
      data: { extractionMethod: method },
    });
  }
  const ctx = {
    sessionManager: {
      getSessionId: () => sessionId,
      getEntries: () => entries,
      getBranch: () => entries,
    },
    ui: { notify },
  } as unknown as ExtensionContext;
  return { ctx, notify, entries };
}

test("live usage stays in its saved report, not in the chat report", async () => {
  const sessionId = "status-saved-live";
  const run = ensureLiveRun(sessionId);
  const report = buildExtractionUsageReport({
    method: "main-agent-live",
    sessionId,
    extractionId: run.extractionId,
    actors: [
      {
        actorId: "settled-item-visible",
        role: "extractor",
        requests: [
          {
            requestId: "attempt-1/request-1",
            model: { provider: "frozen-provider", id: "frozen-live-model" },
            usage: { input: 200, cacheRead: 100, cacheWrite: 0, output: 30, cost: 0.04 },
          },
        ],
      },
    ],
  });
  const usagePath = join(run.runDir, "usage.json");
  writeFileSync(usagePath, JSON.stringify(report));
  const beforeUsage = readFileSync(usagePath, "utf8");
  const { ctx, notify } = makeCtx(sessionId, "main-agent-live");
  await createExtractStatusSubcommand(testConfig).handler("", ctx);
  expect(notify).toHaveBeenCalledTimes(1);
  const text = notify.mock.calls[0]?.[0] ?? "";
  // The chat report stays compact; the detail lives in the saved file, which
  // is not linked (it is machine-readable, not a human surface).
  expect(text).not.toContain("settled-item-visible");
  expect(text).not.toContain("frozen-provider/frozen-live-model");
  expect(text).not.toContain(usagePath);
  expect(readFileSync(usagePath, "utf8")).toBe(beforeUsage);
});

describe("saved extraction status", () => {
  test("warns when there is no active session", async () => {
    const { ctx, notify } = makeCtx("");
    await createExtractStatusSubcommand(testConfig).handler("", ctx);
    expect(notify).toHaveBeenCalledWith("No active session", "warning");
  });

  test("live selection shows local live diagnostics", async () => {
    const { ctx, notify } = makeCtx("status-live-empty", "main-agent-live");
    await createExtractStatusSubcommand(testConfig).handler("", ctx);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0]?.[0]).toContain("Hindsight live extraction");
    expect(notify.mock.calls[0]?.[0]).toContain("no provider calls recorded");
    expect(notify.mock.calls[0]?.[0]).toContain(
      "Publishing: not submitted yet (nothing has been sent to Hindsight)"
    );
    expect(notify.mock.calls[0]?.[0]).not.toContain("Publishing: disabled");
    expect(notify.mock.calls[0]?.[0]).toContain("Invalidated: 0");
    expect(notify.mock.calls[0]?.[0]).toContain("Coverage: complete");
  });

  test("names earlier turns that are not covered", async () => {
    const { ctx, notify } = makeCtx("status-coverage-gap", undefined, [
      {
        type: "message",
        id: "m1",
        parentId: null,
        timestamp: "2026-09-02T00:00:00.000Z",
        message: {
          role: "user",
          content: [{ type: "text", text: "hello" }],
          timestamp: Date.parse("2026-09-02T00:00:00.000Z"),
        },
      },
      {
        type: "message",
        id: "m2",
        parentId: "m1",
        timestamp: "2026-09-02T00:00:01.000Z",
        message: {
          role: "user",
          content: [{ type: "text", text: "more" }],
          timestamp: Date.parse("2026-09-02T00:00:01.000Z"),
        },
      },
      // A background execution record is not a turn and never counts.
      {
        type: "message",
        id: "b1",
        parentId: "m2",
        timestamp: "2026-09-02T00:00:02.000Z",
        message: {
          role: "bashExecution",
          timestamp: Date.parse("2026-09-02T00:00:02.000Z"),
        },
      } as unknown as SessionEntry,
    ]);
    await createExtractStatusSubcommand(testConfig).handler("", ctx);
    expect(notify.mock.calls[0]?.[0]).toContain("Coverage: 2 earlier turns not covered");
    expect(notify.mock.calls[0]?.[0]).toContain("/hindsight extract-backfill");
    // The uncovered turns are named: id, time, role, and a short excerpt.
    expect(notify.mock.calls[0]?.[0]).toContain("m1");
    expect(notify.mock.calls[0]?.[0]).toContain("hello");
    expect(notify.mock.calls[0]?.[0]).toContain("m2");
    expect(notify.mock.calls[0]?.[0]).not.toContain("b1");
  });
});
