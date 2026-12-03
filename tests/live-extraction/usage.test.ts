/**
 * Live-extraction usage aggregation and status formatting.
 *
 * Exercises the production summarizer and formatter directly with records and
 * session entries. No production filtering/transform logic is reimplemented
 * here.
 */

import { describe, expect, test } from "bun:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  LIVE_EXTRACTION_ENTRY_TYPE,
  LIVE_EXTRACTION_STATE_VERSION,
  type LiveDisplayRecord,
  type LiveExtractionRequestMetrics,
  type LiveExtractionUsage,
} from "../../src/live-extraction/display-types";
import { formatLiveExtractionStatus } from "../../src/live-extraction/status";
import {
  formatCacheSummary,
  missPercent,
  summarizeLiveExtractionUsage,
} from "../../src/live-extraction/usage";
import { setupTempAgentDir } from "../fixtures";

setupTempAgentDir("live-extraction-usage");

/* ------------------------------------------------------------------ */
/* fixtures                                                            */
/* ------------------------------------------------------------------ */

function usageOf(overrides: Partial<LiveExtractionUsage> = {}): LiveExtractionUsage {
  return {
    input: 100,
    output: 50,
    cacheRead: 10,
    cacheWrite: 5,
    totalTokens: 165,
    cost: 0.0033,
    ...overrides,
  };
}

function request(
  request_seq: number,
  usage?: LiveExtractionUsage,
  overrides: Partial<LiveExtractionRequestMetrics> = {}
): LiveExtractionRequestMetrics {
  const base: LiveExtractionRequestMetrics = { request_seq, ...overrides };
  if (usage) base.usage = usage;
  return base;
}

function record(overrides: Partial<LiveDisplayRecord> = {}): LiveDisplayRecord {
  return {
    version: LIVE_EXTRACTION_STATE_VERSION,
    session_id: "s1",
    block_id: "block-1",
    source_anchor_entry_id: "a1",
    attempt: 1,
    status: "complete",
    memories: [],
    updated: [],
    removed: [],
    ...overrides,
  };
}

function withRequests(
  base: LiveDisplayRecord,
  requests: LiveExtractionRequestMetrics[],
  metrics: Partial<NonNullable<LiveDisplayRecord["metrics"]>> = {}
): LiveDisplayRecord {
  return { ...base, metrics: { requests, ...metrics } };
}

function customEntry(
  id: string,
  data: unknown,
  customType: string = LIVE_EXTRACTION_ENTRY_TYPE
): SessionEntry {
  return {
    type: "custom",
    id,
    parentId: null,
    timestamp: "2025-01-01T00:00:00.000Z",
    customType,
    data,
  };
}

function checkpointEntry(id: string, nested: LiveDisplayRecord): SessionEntry {
  return {
    type: "compaction",
    id,
    parentId: null,
    timestamp: "2025-01-01T00:00:00.000Z",
    summary: "checkpoint",
    firstKeptEntryId: "e1",
    tokensBefore: 100,
    details: { live: { records: [nested] } },
  };
}

function summary(
  branchRecords: LiveDisplayRecord[],
  sessionEntries: SessionEntry[],
  sessionId = "s1",
  loadRecords?: LiveDisplayRecord[]
) {
  return summarizeLiveExtractionUsage({
    branchRecords,
    sessionEntries,
    sessionId,
    ...(loadRecords ? { loadRecords } : {}),
  });
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const key of Object.keys(value)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
    Object.freeze(value);
  }
  return value;
}

/* ------------------------------------------------------------------ */
/* session scope                                                       */
/* ------------------------------------------------------------------ */

describe("summarizeLiveExtractionUsage session scope", () => {
  test("sums the token buckets, cost, and request counts", () => {
    const entry = customEntry(
      "e1",
      withRequests(record(), [
        request(
          1,
          usageOf({
            input: 1_000,
            output: 200,
            cacheRead: 3_000,
            cacheWrite: 400,
            totalTokens: 4_600,
            cost: 0.5,
          }),
          { durationMs: 2_000 }
        ),
      ])
    );
    const result = summary([], [entry]);
    expect(result.session.attempts).toBe(1);
    expect(result.session.requests).toBe(1);
    expect(result.session.reported).toBe(1);
    expect(result.session.unknown).toBe(0);
    expect(result.session.input).toBe(1_000);
    expect(result.session.output).toBe(200);
    expect(result.session.cacheRead).toBe(3_000);
    expect(result.session.cacheWrite).toBe(400);
    expect(result.session.cost).toBe(0.5);
    expect(result.session.durationMs).toBe(2_000);
  });

  test("counts every tool-loop request and reports missing usage as unknown", () => {
    const entry = customEntry(
      "e1",
      withRequests(record(), [request(1, usageOf()), request(2), request(3, usageOf())])
    );
    const result = summary([], [entry]);
    expect(result.session.requests).toBe(3);
    expect(result.session.reported).toBe(2);
    expect(result.session.unknown).toBe(1);
    expect(result.session.input).toBe(200);
  });

  test("dedupes replayed request sequences within an attempt", () => {
    const entry = customEntry(
      "e1",
      withRequests(record(), [
        request(1, usageOf({ input: 10 })),
        request(1, usageOf({ input: 10 })),
        request(2, usageOf({ input: 5 })),
      ])
    );
    const result = summary([], [entry]);
    expect(result.session.requests).toBe(2);
    expect(result.session.input).toBe(15);
  });

  test("dedupes replayed terminal updates for one attempt", () => {
    const first = customEntry("e1", withRequests(record(), [request(1, usageOf({ input: 100 }))]));
    const update = customEntry(
      "e2",
      withRequests(record({ updated_at: "2025-02-01T00:00:00.000Z" }), [
        request(1, usageOf({ input: 100 })),
      ])
    );
    const result = summary([], [first, update]);
    expect(result.session.attempts).toBe(1);
    expect(result.session.input).toBe(100);
  });

  test("counts distinct retries separately", () => {
    const first = customEntry("e1", withRequests(record(), [request(1, usageOf({ input: 100 }))]));
    const second = customEntry(
      "e2",
      withRequests(record({ attempt: 2 }), [request(1, usageOf({ input: 7 }))])
    );
    const result = summary([], [first, second]);
    expect(result.session.attempts).toBe(2);
    expect(result.session.requests).toBe(2);
    expect(result.session.input).toBe(107);
  });

  test("counts pending and failed attempts without treating them as terminal usage", () => {
    const pending = customEntry(
      "e1",
      withRequests(record({ status: "running" }), [request(1, usageOf())])
    );
    const failed = customEntry(
      "e2",
      withRequests(record({ block_id: "block-2", status: "failed", error: "boom" }), [request(1)])
    );
    const result = summary([], [pending, failed]);
    expect(result.session.attempts).toBe(1);
    expect(result.session.failures).toBe(1);
    expect(result.session.pending).toBe(1);
    expect(result.session.requests).toBe(2);
    expect(result.session.reported).toBe(1);
    expect(result.session.unknown).toBe(1);
  });

  test("excludes attempts generated by a different physical session", () => {
    const foreign = customEntry(
      "e1",
      withRequests(record({ generation_session_id: "other" }), [request(1, usageOf())])
    );
    const local = customEntry(
      "e2",
      withRequests(record({ block_id: "block-2", generation_session_id: "s1" }), [
        request(1, usageOf()),
      ])
    );
    const legacy = customEntry("e3", withRequests(record({ block_id: "block-3" }), [request(1)]));
    const result = summary([], [foreign, local, legacy]);
    expect(result.session.attempts).toBe(2);
    expect(result.session.reported).toBe(1);
    expect(result.session.unknown).toBe(1);
  });

  test("ignores records nested in checkpoint payloads", () => {
    const nestedRecord = withRequests(record({ block_id: "nested" }), [request(1, usageOf())]);
    const topLevel = customEntry(
      "e2",
      withRequests(record({ block_id: "top" }), [request(1, usageOf({ input: 1 }))])
    );
    const result = summary([], [checkpointEntry("e3", nestedRecord), topLevel]);
    expect(result.session.attempts).toBe(1);
    expect(result.session.input).toBe(1);
  });

  test("reports missing usage as unknown instead of inferring from text size", () => {
    const estimated = customEntry(
      "e1",
      record({ memories: ["a long generated memory body"], metrics: { requests: [request(1)] } })
    );
    const result = summary([], [estimated]);
    expect(result.session.attempts).toBe(1);
    expect(result.session.reported).toBe(0);
    expect(result.session.unknown).toBe(1);
    expect(result.session.input).toBe(0);
    expect(result.session.estimatedMemoryTokens).toBeGreaterThan(0);
  });

  test("shows unknown cost when usage reports tokens but no cost", () => {
    const noCost = customEntry(
      "e1",
      withRequests(record(), [request(1, usageOf({ cost: undefined }))])
    );
    const usage = summary([], [noCost]);
    const text = formatLiveExtractionStatus({ sessionId: "s1", usage });
    expect(text).toContain("total input 115");
    expect(text).toContain("cost unknown");
    expect(text).not.toContain("$0.0000");
  });

  test("counts a known zero-cost usage object as reported", () => {
    const free = customEntry(
      "e1",
      withRequests(record(), [
        request(
          1,
          usageOf({
            input: 10,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 10,
            cost: 0,
          })
        ),
      ])
    );
    const result = summary([], [free]);
    expect(result.session.reported).toBe(1);
    expect(result.session.unknown).toBe(0);
    expect(result.session.cost).toBe(0);
    // A known zero is a real zero, not an unknown.
    const text = formatLiveExtractionStatus({ sessionId: "s1", usage: result });
    expect(text).toContain("$0.0000");
    expect(text).not.toContain("cost unknown");
  });
});

/* ------------------------------------------------------------------ */
/* branch scope                                                        */
/* ------------------------------------------------------------------ */

describe("summarizeLiveExtractionUsage branch scope", () => {
  test("uses the latest attempt per block", () => {
    const first = withRequests(record(), [request(1, usageOf({ input: 100 }))]);
    const retry = withRequests(record({ attempt: 2 }), [request(1, usageOf({ input: 7 }))]);
    const result = summary([first, retry], []);
    expect(result.branch.attempts).toBe(1);
    expect(result.branch.requests).toBe(1);
    expect(result.branch.input).toBe(7);
  });

  test("hydrates a branch block from a local-disk terminal record", () => {
    const branchRecord = withRequests(record({ status: "running" }), [request(1)]);
    const local = withRequests(record({ updated_at: "2025-02-01T00:00:00.000Z" }), [
      request(1, usageOf({ input: 42 })),
    ]);
    const result = summary([branchRecord], [], "s1", [local]);
    expect(result.branch.attempts).toBe(1);
    expect(result.branch.input).toBe(42);
  });

  test("does not hydrate an block that is not on the branch", () => {
    const local = withRequests(record({ block_id: "elsewhere" }), [request(1, usageOf())]);
    const result = summary([], [], "s1", [local]);
    expect(result.branch.attempts).toBe(0);
    // Local records still count for the physical session.
    expect(result.session.attempts).toBe(1);
  });

  test("includes a late terminal update recorded elsewhere in the same physical session", () => {
    const running = withRequests(record({ status: "running" }), [request(1)]);
    const lateComplete = withRequests(record({ updated_at: "2025-02-01T00:00:00.000Z" }), [
      request(1, usageOf({ input: 55 })),
    ]);
    const otherBlock = withRequests(record({ block_id: "other-block" }), [
      request(1, usageOf({ input: 999 })),
    ]);
    const result = summary(
      [running],
      [customEntry("e-late", lateComplete), customEntry("e-other", otherBlock)]
    );
    expect(result.branch.attempts).toBe(1);
    expect(result.branch.input).toBe(55);
  });

  test("sums measurable cache comparisons and estimated memory text", () => {
    const withComparison = withRequests(record({ memories: ["memory"] }), [request(1, usageOf())], {
      cacheComparison: { reusableTokens: 1_000, missedTokens: 100 },
      estimatedMemoryTokens: 12,
    });
    const result = summary([withComparison], []);
    expect(result.branch.cacheComparisons).toBe(1);
    expect(result.branch.cacheReusableTokens).toBe(1_000);
    expect(result.branch.cacheMissedTokens).toBe(100);
    expect(result.branch.estimatedMemoryTokens).toBe(12);
  });
});

/* ------------------------------------------------------------------ */
/* never-started reservations                                          */
/* ------------------------------------------------------------------ */

describe("summarizeLiveExtractionUsage reservations", () => {
  test("a never-started attempt 0 is not a generation attempt, call, or cost", () => {
    const reserved = customEntry("e0", record({ attempt: 0, status: "queued" }));
    const result = summary([], [reserved]);
    expect(result.session.attempts).toBe(0);
    expect(result.session.pending).toBe(1);
    expect(result.session.requests).toBe(0);
    expect(result.session.reported).toBe(0);
    expect(result.session.unknown).toBe(0);
    expect(result.session.cost).toBe(0);
  });

  test("a started attempt supersedes its never-started reservation for one block", () => {
    const reserved = customEntry("e0", record({ attempt: 0, status: "queued" }));
    const running = customEntry(
      "e1",
      withRequests(record({ attempt: 1, status: "running" }), [request(1, usageOf({ input: 5 }))])
    );
    const complete = customEntry(
      "e2",
      withRequests(record({ attempt: 1, status: "complete" }), [request(1, usageOf({ input: 5 }))])
    );
    const result = summary([], [reserved, running, complete]);
    expect(result.session.attempts).toBe(1);
    expect(result.session.pending).toBe(0);
    expect(result.session.requests).toBe(1);
    expect(result.session.input).toBe(5);
  });

  test("keeps genuine failed attempt 1 and retry 2 while excluding the reservation", () => {
    const reserved = customEntry("e0", record({ attempt: 0, status: "queued" }));
    const failed = customEntry(
      "e1",
      withRequests(record({ attempt: 1, status: "failed", error: "boom" }), [
        request(1, usageOf({ input: 3 })),
      ])
    );
    const retry = customEntry(
      "e2",
      withRequests(record({ attempt: 2, status: "complete" }), [request(1, usageOf({ input: 7 }))])
    );
    const result = summary([], [reserved, failed, retry]);
    expect(result.session.attempts).toBe(2);
    expect(result.session.failures).toBe(1);
    expect(result.session.pending).toBe(0);
    expect(result.session.input).toBe(10);
  });

  test("a legacy queued attempt 1 with no started work is not a generation attempt", () => {
    const reserved = customEntry("e0", record({ attempt: 0, status: "queued" }));
    const legacyQueued = customEntry("e1", record({ attempt: 1, status: "queued" }));
    const result = summary([], [reserved, legacyQueued]);
    expect(result.session.attempts).toBe(0);
    expect(result.session.requests).toBe(0);
    expect(result.session.unknown).toBe(0);
    expect(result.session.cost).toBe(0);
  });

  test("reports no provider calls for a never-started reservation", () => {
    const reserved = customEntry("e0", record({ attempt: 0, status: "queued" }));
    const usage = summary([], [reserved]);
    const text = formatLiveExtractionStatus({ sessionId: "s1", usage });
    expect(text).toContain("1 block · 0 attempts · 1 pending");
    expect(text).toContain("no provider calls recorded");
    expect(text).not.toContain("0 reported · 0 unknown");
  });
});

/* ------------------------------------------------------------------ */
/* cache honesty                                                       */
/* ------------------------------------------------------------------ */

describe("cache diagnostics", () => {
  test("never claims a full hit from a bare cacheRead", () => {
    const metrics = {
      requests: [request(1, usageOf({ cacheRead: 9_600 }))],
    };
    const summaryText = formatCacheSummary(metrics);
    expect(summaryText).not.toContain("100% hit");
    expect(summaryText).not.toContain("reusable");
  });

  test("shows the raw split when no baseline is measured", () => {
    const summaryText = formatCacheSummary({
      requests: [request(1, usageOf({ input: 400, cacheRead: 9_600, cacheWrite: 0 }))],
    });
    expect(summaryText).toBe(
      "cache: 9,600 of 10,000 prompt tokens read from cache (4% re-processed)"
    );
  });

  test("reports a full measured hit only with a comparable baseline", () => {
    expect(
      formatCacheSummary({
        requests: [],
        cacheComparison: { reusableTokens: 1_000, missedTokens: 0 },
      })
    ).toBe("cache hit (full): 1,000/1,000 reusable tokens read from cache (100% hit)");
  });

  test("never rounds a nonzero miss down to 0%", () => {
    expect(missPercent(1, 100_000)).toBe("<0.1%");
    expect(missPercent(1, 2)).toBe("50%");
    expect(missPercent(2, 2)).toBe("100%");
  });

  test("labels partial and full misses without overstating reuse", () => {
    expect(
      formatCacheSummary({
        requests: [],
        cacheComparison: { reusableTokens: 10_000, missedTokens: 250 },
      })
    ).toBe("cache miss (partial): 250/10,000 reusable tokens re-billed (2.5% miss)");
    expect(
      formatCacheSummary({
        requests: [],
        cacheComparison: { reusableTokens: 10_000, missedTokens: 10_000 },
      })
    ).toBe("cache miss (full): 10,000/10,000 reusable tokens re-billed (100% miss)");
  });
});

/* ------------------------------------------------------------------ */
/* purity and status                                                   */
/* ------------------------------------------------------------------ */

describe("formatLiveExtractionStatus", () => {
  test("renders branch and session accounting with honest unknown handling", () => {
    const branch = withRequests(record(), [
      request(1, usageOf({ input: 100, output: 50, cacheRead: 10, cacheWrite: 5 }), {
        durationMs: 1_200,
      }),
      request(2),
    ]);
    const sessionEntry = customEntry("e1", branch);
    const usage = summary([branch], [sessionEntry]);
    const text = formatLiveExtractionStatus({ sessionId: "s1", usage });
    expect(text).toContain("Hindsight live extraction");
    expect(text).toContain("Session: s1");
    expect(text).toContain("Branch (latest per block)");
    expect(text).toContain("Session (all recorded attempts)");
    expect(text).toContain("2 requests");
    expect(text).toContain("1 reported · 1 unknown");
    expect(text).toContain("total input 115");
    expect(text).toContain("cached input 10");
    expect(text).toContain("output 50");
    expect(text).toContain("cache writes 5");
    expect(text).toContain("$0.0033");
    expect(text).toContain("1.2s");
    expect(text).toContain("generated memory text");
  });

  test("shows attempts per block in the compact totals", () => {
    const branch = withRequests(record({ block_id: "block-1", attempt: 1 }), [
      request(1, usageOf({ input: 100, output: 50, cacheRead: 10, cacheWrite: 5 }), {
        durationMs: 1_200,
      }),
      request(2),
    ]);
    const usage = summary([branch], [customEntry("e1", branch)]);
    const text = formatLiveExtractionStatus({ sessionId: "s1", usage });
    expect(text).toContain("Branch (latest per block): 1 block · 1 attempt");
    // Per-request rows live in the md files, never in the chat report.
    expect(text).not.toContain("Blocks (latest attempt per block)");
    expect(text).not.toContain("request 1: input 115");
  });

  test("says no provider usage was recorded instead of showing a zero bill", () => {
    const entry = customEntry("e1", withRequests(record(), [request(1)]));
    const usage = summary([], [entry]);
    const text = formatLiveExtractionStatus({ sessionId: "s1", usage });
    expect(text).toContain("0 reported · 1 unknown (no provider usage recorded)");
    expect(text).toContain("tokens: unknown");
    expect(text).toContain("cost unknown");
    expect(text).not.toContain("total input 0");
    expect(text).not.toContain("$0.0000");
  });

  test("does not mutate its inputs", () => {
    const branch = withRequests(record(), [request(1, usageOf())]);
    const options = deepFreeze({
      branchRecords: [branch],
      sessionEntries: [customEntry("e1", branch)],
      sessionId: "s1",
    });
    const before = JSON.stringify(options);
    const result = summarizeLiveExtractionUsage(options);
    expect(typeof result.session.attempts).toBe("number");
    expect(JSON.stringify(options)).toBe(before);
  });
});
