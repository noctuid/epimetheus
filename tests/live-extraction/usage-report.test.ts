/**
 * Live-extraction per-run usage persistence and report rendering.
 *
 * Exercises the real filesystem store and the shared report contract through
 * the production merge/load/review/status functions. No model or network calls.
 */

import { describe, expect, spyOn, test } from "bun:test";
import * as nodeFs from "node:fs";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { buildExtractionUsageReport } from "../../src/extraction-usage";
import { formatLiveReview } from "../../src/live-extraction/review";
import { formatLiveExtractionStatus } from "../../src/live-extraction/status";
import {
  ensureLiveRun,
  getLiveUsagePath,
  LiveStoreError,
  loadLiveUsageReport,
  mergeLiveUsageRequests,
  readLiveUsageReport,
} from "../../src/live-extraction/store";
import {
  liveUsageRequests,
  summarizeLiveExtractionUsage,
  usageModelOf,
} from "../../src/live-extraction/usage";
import { setupTempAgentDir } from "../fixtures";

setupTempAgentDir("live-extraction-usage-report");

function model() {
  return usageModelOf({ provider: "openai", id: "gpt-5", api: "responses" });
}

describe("live usage persistence", () => {
  test("persists per-request model and usage and reloads a report", () => {
    const session = "usage-report-basic";
    const { extractionId } = ensureLiveRun(session);
    mergeLiveUsageRequests(session, extractionId, "block-1", "extractor", [
      {
        requestId: "1/1",
        model: model(),
        usage: { input: 100, output: 20, cacheRead: 10, cacheWrite: 5, cost: 0.01 },
      },
      {
        requestId: "1/2",
        model: model(),
        usage: { input: 200, output: 40, cacheRead: 20, cacheWrite: 0, cost: 0.02 },
      },
    ]);
    const report = loadLiveUsageReport(session);
    expect(report).not.toBeNull();
    expect(report?.method).toBe("main-agent-live");
    expect(report?.extractionId).toBe(extractionId);
    expect(report?.actors[0]?.actorId).toBe("block-1");
    expect(report?.actors[0]?.requests[0]?.model).toEqual(model());
    expect(report?.extractorsTotal.requests).toBe(2);
    // total input is the disjoint SDK input plus cache read/write, once.
    expect(report?.extractorsTotal.totalInputTokens).toBe(100 + 10 + 5 + 200 + 20);
    expect(report?.extractorsTotal.cachedInputTokens).toBe(30);
    expect(report?.extractorsTotal.outputTokens).toBe(60);
    expect(report?.extractorsTotal.cost).toBeCloseTo(0.03, 10);
    expect(existsSync(getLiveUsagePath(session, extractionId))).toBe(true);
    const raw = JSON.parse(readFileSync(getLiveUsagePath(session, extractionId), "utf8"));
    expect(raw.version).toBe(1);
    expect(raw.method).toBe("main-agent-live");
  });

  test("preserves every attempt and dedupes replayed request ids", () => {
    const session = "usage-report-retries";
    const { extractionId } = ensureLiveRun(session);
    mergeLiveUsageRequests(session, extractionId, "block-2", "extractor", [
      {
        requestId: "1/1",
        model: model(),
        usage: { input: 10, output: 1, cacheRead: 0, cacheWrite: 0 },
      },
    ]);
    // A retry attempt plus a replayed update for attempt 1.
    mergeLiveUsageRequests(session, extractionId, "block-2", "extractor", [
      {
        requestId: "1/1",
        model: model(),
        usage: { input: 10, output: 1, cacheRead: 0, cacheWrite: 0 },
      },
      {
        requestId: "2/1",
        model: model(),
        usage: { input: 20, output: 2, cacheRead: 0, cacheWrite: 0 },
      },
    ]);
    const report = loadLiveUsageReport(session);
    const actor = report?.actors.find((candidate) => candidate.actorId === "block-2");
    expect(actor?.requests.map((request) => request.requestId)).toEqual(["1/1", "2/1"]);
    expect(actor?.totals.requests).toBe(2);
    expect(actor?.totals.totalInputTokens).toBe(30);
  });

  test("keeps a request without usage unknown, never zero", () => {
    const session = "usage-report-unknown";
    const { extractionId } = ensureLiveRun(session);
    mergeLiveUsageRequests(session, extractionId, "block-3", "extractor", [
      { requestId: "1/1", model: model() },
    ]);
    const actor = loadLiveUsageReport(session)?.actors.find(
      (candidate) => candidate.actorId === "block-3"
    );
    expect(actor?.totals.unknown).toBe(1);
    expect(actor?.totals.reported).toBe(0);
    expect(actor?.totals.totalInputTokens).toBeNull();
    expect(actor?.totals.cost).toBeNull();
  });

  test("returns null when no live run or usage artifact exists", () => {
    expect(loadLiveUsageReport("usage-report-absent")).toBeNull();
    const session = "usage-report-empty";
    const { extractionId } = ensureLiveRun(session);
    expect(loadLiveUsageReport(session, extractionId)).toBeNull();
  });

  test("fails closed on a corrupt usage file instead of fabricating a report", () => {
    const session = "usage-report-corrupt";
    const { extractionId } = ensureLiveRun(session);
    writeFileSync(getLiveUsagePath(session, extractionId), "{not json");
    expect(() => readLiveUsageReport(session, extractionId)).toThrow();
    expect(loadLiveUsageReport(session, extractionId)).toBeNull();
  });

  test("keeps saved accounting when the usage file cannot be read", () => {
    const session = "usage-report-unreadable";
    const { extractionId } = ensureLiveRun(session);
    mergeLiveUsageRequests(session, extractionId, "block-4", "extractor", [
      { requestId: "1/1", usage: { input: 10, output: 1, cacheRead: 0, cacheWrite: 0 } },
    ]);
    const path = getLiveUsagePath(session, extractionId);
    const before = readFileSync(path, "utf8");
    const realReadFileSync = nodeFs.readFileSync;
    const unreadable = spyOn(nodeFs, "readFileSync").mockImplementation(((
      file: Parameters<typeof realReadFileSync>[0],
      ...args: unknown[]
    ) => {
      if (file === path) {
        throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      }
      return (realReadFileSync as (...rest: unknown[]) => unknown)(file, ...args);
    }) as typeof nodeFs.readFileSync);
    let code: string | undefined;
    try {
      // An unreadable report is not an absent one: the merge must fail closed.
      mergeLiveUsageRequests(session, extractionId, "block-4", "extractor", [
        { requestId: "2/1", usage: { input: 20, output: 2, cacheRead: 0, cacheWrite: 0 } },
      ]);
    } catch (error) {
      code = error instanceof LiveStoreError ? error.code : undefined;
    } finally {
      unreadable.mockRestore();
    }
    expect(code).toBe("io");
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(loadLiveUsageReport(session)?.actors[0]?.requests.map((r) => r.requestId)).toEqual([
      "1/1",
    ]);
  });

  test("preserves a corrupt usage file instead of overwriting it", () => {
    const session = "usage-report-corrupt-merge";
    const { extractionId } = ensureLiveRun(session);
    const path = getLiveUsagePath(session, extractionId);
    writeFileSync(path, "{not json");
    expect(() =>
      mergeLiveUsageRequests(session, extractionId, "block-5", "extractor", [
        { requestId: "1/1", usage: { input: 10, output: 1, cacheRead: 0, cacheWrite: 0 } },
      ])
    ).toThrow(LiveStoreError);
    expect(readFileSync(path, "utf8")).toBe("{not json");
  });
});

describe("live usage request helpers", () => {
  test("keys requests by attempt/sequence and normalizes SDK usage", () => {
    const requests = liveUsageRequests(
      2,
      [
        {
          request_seq: 1,
          durationMs: 1,
          output: { text: "", toolCalls: [] },
          usageReported: true,
          usage: {
            input: 1,
            output: 2,
            cacheRead: 3,
            cacheWrite: 4,
            totalTokens: 10,
            cost: 0.5,
          },
        },
        {
          request_seq: 2,
          durationMs: 1,
          output: { text: "", toolCalls: [] },
          usageReported: false,
        },
      ],
      model()
    );
    expect(requests[0]?.requestId).toBe("2/1");
    expect(requests[0]?.usage).toEqual({
      input: 1,
      output: 2,
      cacheRead: 3,
      cacheWrite: 4,
      cost: 0.5,
    });
    expect(requests[1]?.requestId).toBe("2/2");
    expect(requests[1]?.usage).toBeUndefined();
  });

  test("retains the frozen request model alongside a reported served model", () => {
    const requests = liveUsageRequests(
      1,
      [
        {
          request_seq: 1,
          durationMs: 1,
          output: { text: "", toolCalls: [] },
          usageReported: false,
          response: {
            role: "assistant",
            content: [],
            api: "responses",
            provider: "proxy",
            model: "not-the-frozen-model",
            responseModel: "served-model",
            stopReason: "stop",
            timestamp: 1,
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
          },
        },
      ],
      model()
    );
    expect(requests[0]?.model).toEqual({ ...model(), responseModel: "served-model" });
  });

  test("omits an unknown api instead of inventing one", () => {
    expect(usageModelOf({ provider: "p", id: "m" })).toEqual({ provider: "p", id: "m" });
  });
});

describe("review and status render the saved report", () => {
  test("review.md embeds the formatted report alongside memories", () => {
    const report = buildExtractionUsageReport({
      method: "main-agent-live",
      sessionId: "review-session",
      extractionId: "run-x",
      actors: [
        {
          actorId: "block-1",
          role: "extractor",
          requests: [
            {
              requestId: "1/1",
              model: model(),
              usage: { input: 5, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0.001 },
            },
          ],
        },
      ],
    });
    const markdown = formatLiveReview({
      documentId: "review-session",
      sourceChunks: [],
      memories: [],
      usageReport: report,
    });
    expect(markdown).toContain("# Main-agent-live extraction review");
    expect(markdown).toContain("## Extraction usage");
    expect(markdown).toContain("openai/gpt-5 (responses)");
    expect(markdown).toContain("**Extractors total**");
    expect(markdown).not.toContain("**Coordinator total**");
  });

  test("status never dumps the saved usage report", () => {
    const sessionId = "status-session";
    const usage = summarizeLiveExtractionUsage({
      branchRecords: [],
      sessionEntries: [],
      sessionId,
    });
    // Verbose detail lives in the md files; the chat report stays compact.
    const status = formatLiveExtractionStatus({ sessionId, usage });
    expect(status).not.toContain("## Extraction usage");
    expect(status).not.toContain("Runs (latest attempt per run)");
  });
});
