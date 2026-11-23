/**
 * Extraction usage contract: normalization, report aggregation, and markdown
 * formatting. Exercises the production functions directly; no production
 * filtering or summing logic is reimplemented here.
 */

import { describe, expect, test } from "bun:test";
import {
  buildExtractionUsageReport,
  type ExtractionUsageActor,
  type ExtractionUsageModel,
  type ExtractionUsageRequest,
  type ExtractionUsageValue,
  formatExtractionUsageReport,
  formatLocalTime,
  normalizeExtractionUsage,
} from "../src/extraction-usage";

/* ------------------------------------------------------------------ */
/* fixtures                                                            */
/* ------------------------------------------------------------------ */

function model(provider: string, id: string, api?: string): ExtractionUsageModel {
  return api === undefined ? { provider, id } : { provider, id, api };
}

function usage(overrides: Partial<ExtractionUsageValue> = {}): ExtractionUsageValue {
  return { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, ...overrides };
}

function request(
  requestId: string,
  overrides: Partial<ExtractionUsageRequest> = {}
): ExtractionUsageRequest {
  return { requestId, ...overrides };
}

function actor(
  actorId: string,
  role: ExtractionUsageActor["role"],
  requests: ExtractionUsageRequest[]
): ExtractionUsageActor {
  return { actorId, role, requests };
}

function build(actors: ExtractionUsageActor[], method: "main-agent-live" = "main-agent-live") {
  return buildExtractionUsageReport({ method, sessionId: "s1", extractionId: "run-1", actors });
}

/* ------------------------------------------------------------------ */
/* normalizeExtractionUsage                                            */
/* ------------------------------------------------------------------ */

describe("normalizeExtractionUsage", () => {
  test("keeps the SDK input buckets disjoint and reads cost.total", () => {
    const normalized = normalizeExtractionUsage({
      input: 100,
      output: 50,
      cacheRead: 10,
      cacheWrite: 5,
      totalTokens: 165,
      cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.0033 },
    });
    expect(normalized).toEqual({
      input: 100,
      output: 50,
      cacheRead: 10,
      cacheWrite: 5,
      cost: 0.0033,
    });
  });

  test("accepts a live record whose cost is a plain number", () => {
    const normalized = normalizeExtractionUsage({
      input: 100,
      output: 50,
      cacheRead: 10,
      cacheWrite: 5,
      cost: 0.01,
    });
    expect(normalized).toEqual({
      input: 100,
      output: 50,
      cacheRead: 10,
      cacheWrite: 5,
      cost: 0.01,
    });
  });

  test("leaves cost undefined when no price is available", () => {
    const normalized = normalizeExtractionUsage({
      input: 1,
      output: 2,
      cacheRead: 0,
      cacheWrite: 0,
    });
    expect(normalized).toEqual({ input: 1, output: 2, cacheRead: 0, cacheWrite: 0 });
    expect(normalized?.cost).toBeUndefined();
  });

  test("returns undefined for missing or malformed usage", () => {
    expect(normalizeExtractionUsage(undefined)).toBeUndefined();
    expect(normalizeExtractionUsage(null)).toBeUndefined();
    expect(normalizeExtractionUsage({})).toBeUndefined();
    expect(normalizeExtractionUsage({ input: 1 })).toBeUndefined();
    expect(normalizeExtractionUsage({ input: 1, output: Number.NaN })).toBeUndefined();
    expect(normalizeExtractionUsage({ input: 1, output: 1, cacheWrite: 0 })).toBeUndefined();
    expect(normalizeExtractionUsage({ input: 1, output: 1, cacheRead: 0 })).toBeUndefined();
    expect(
      normalizeExtractionUsage({ input: 1, output: 1, cacheRead: 0, cacheWrite: Number.NaN })
    ).toBeUndefined();
  });

  test("keeps missing cache buckets unknown but accepts explicit zero", () => {
    expect(normalizeExtractionUsage({ input: 5, output: 1 })).toBeUndefined();
    expect(normalizeExtractionUsage({ input: 5, output: 1, cacheRead: 0, cacheWrite: 0 })).toEqual({
      input: 5,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
    });
  });

  test("treats explicit zero usage as a known result", () => {
    expect(
      normalizeExtractionUsage({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 })
    ).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 });
  });
});

/* ------------------------------------------------------------------ */
/* buildExtractionUsageReport                                          */
/* ------------------------------------------------------------------ */

describe("buildExtractionUsageReport", () => {
  test("reports per-extractor model rows and aggregates extractors", () => {
    const report = build([
      actor("extractor-a", "extractor", [
        request("a1", {
          model: model("openai", "gpt-5"),
          usage: usage({ input: 100, output: 10, cost: 0.01 }),
        }),
      ]),
      actor("extractor-b", "extractor", [
        request("b1", {
          model: model("anthropic", "claude", "messages"),
          usage: usage({ input: 200, output: 20, cost: 0.02 }),
        }),
      ]),
    ]);
    expect(report.version).toBe(1);
    expect(report.actors.map((a) => a.actorId)).toEqual(["extractor-a", "extractor-b"]);
    expect(report.actors[0]?.models[0]?.model).toEqual(model("openai", "gpt-5"));
    expect(report.actors[1]?.models[0]?.model).toEqual(model("anthropic", "claude", "messages"));
    expect(report.extractorsTotal.requests).toBe(2);
    expect(report.extractorsTotal.totalInputTokens).toBe(300);
  });

  test("adds cached read/write to total input while reporting them separately", () => {
    const normalized = normalizeExtractionUsage({
      input: 100,
      output: 50,
      cacheRead: 10,
      cacheWrite: 5,
    });
    const report = build([actor("worker", "extractor", [request("r1", { usage: normalized })])]);
    expect(report.extractorsTotal.totalInputTokens).toBe(115);
    expect(report.extractorsTotal.cachedInputTokens).toBe(10);
    expect(report.extractorsTotal.outputTokens).toBe(50);
  });

  test("counts distinct retry ids separately", () => {
    const report = build([
      actor("worker", "extractor", [
        request("r1", { usage: usage({ input: 10 }) }),
        request("r2", { usage: usage({ input: 20 }) }),
      ]),
    ]);
    expect(report.extractorsTotal.requests).toBe(2);
    expect(report.extractorsTotal.totalInputTokens).toBe(30);
  });

  test("dedupes replayed updates for one request id", () => {
    const report = build([
      actor("worker", "extractor", [
        request("r1"),
        request("r1", { usage: usage({ input: 10 }) }),
        request("r1", { usage: usage({ input: 10 }) }),
      ]),
    ]);
    expect(report.extractorsTotal.requests).toBe(1);
    expect(report.extractorsTotal.reported).toBe(1);
    expect(report.extractorsTotal.totalInputTokens).toBe(10);
    expect(report.actors[0]?.requests).toHaveLength(1);
  });

  test("keeps an earlier usage update when a later duplicate drops it", () => {
    const report = build([
      actor("worker", "extractor", [request("r1", { usage: usage({ input: 10 }) }), request("r1")]),
    ]);
    expect(report.extractorsTotal.reported).toBe(1);
    expect(report.extractorsTotal.totalInputTokens).toBe(10);
  });

  test("merges complementary model and usage updates for one request id", () => {
    const report = build([
      actor("worker", "extractor", [
        request("r1", { usage: usage({ input: 10, cost: 0.01 }) }),
        request("r1", { model: model("openai", "gpt-5") }),
      ]),
    ]);
    const merged = report.actors[0]?.requests[0];
    expect(report.extractorsTotal.requests).toBe(1);
    expect(merged?.model).toEqual(model("openai", "gpt-5"));
    expect(merged?.usage).toEqual(usage({ input: 10, cost: 0.01 }));
    expect(report.extractorsTotal.cost).toBe(0.01);
    expect(report.actors[0]?.models[0]?.model).toEqual(model("openai", "gpt-5"));
  });

  test("retains a known model when a later update omits it", () => {
    const report = build([
      actor("worker", "extractor", [
        request("r1", { model: model("openai", "gpt-5"), usage: usage({ input: 10 }) }),
        request("r1", { usage: usage({ input: 20 }) }),
      ]),
    ]);
    expect(report.actors[0]?.requests[0]?.model).toEqual(model("openai", "gpt-5"));
  });

  test("uses the latest explicit model when both updates define one", () => {
    const report = build([
      actor("worker", "extractor", [
        request("r1", { model: model("openai", "gpt-5"), usage: usage({ input: 10 }) }),
        request("r1", { model: model("anthropic", "claude"), usage: usage({ input: 10 }) }),
      ]),
    ]);
    expect(report.actors[0]?.requests[0]?.model).toEqual(model("anthropic", "claude"));
  });

  test("preserves a known cost when a later update omits cost", () => {
    const report = build([
      actor("worker", "extractor", [
        request("r1", { usage: usage({ input: 10, cost: 0.01 }) }),
        request("r1", { usage: usage({ input: 20 }) }),
      ]),
    ]);
    const merged = report.actors[0]?.requests[0];
    expect(report.extractorsTotal.requests).toBe(1);
    expect(merged?.usage?.input).toBe(20);
    expect(merged?.usage?.cost).toBe(0.01);
    expect(report.extractorsTotal.totalInputTokens).toBe(20);
    expect(report.extractorsTotal.cost).toBe(0.01);
    expect(report.extractorsTotal.costUnknown).toBe(0);
  });

  test("keeps distinct retry ids separate when merging metadata", () => {
    const report = build([
      actor("worker", "extractor", [
        request("r1", { model: model("openai", "gpt-5"), usage: usage({ input: 10, cost: 0.01 }) }),
        request("r2", { usage: usage({ input: 20 }) }),
      ]),
    ]);
    expect(report.extractorsTotal.requests).toBe(2);
    expect(report.extractorsTotal.cost).toBe(0.01);
    expect(report.extractorsTotal.costUnknown).toBe(1);
  });

  test("marks a partially known cost as partial without fabricating the rest", () => {
    const report = build([
      actor("worker", "extractor", [
        request("r1", { usage: usage({ input: 10, cost: 0.01 }) }),
        request("r2", { usage: usage({ input: 20 }) }),
      ]),
    ]);
    expect(report.extractorsTotal.reported).toBe(2);
    expect(report.extractorsTotal.cost).toBe(0.01);
    expect(report.extractorsTotal.costUnknown).toBe(1);
    expect(formatExtractionUsageReport(report)).toContain("(partial)");
  });

  test("reports unknown accounting as null, never zero", () => {
    const report = build([actor("worker", "extractor", [request("r1")])]);
    expect(report.extractorsTotal.requests).toBe(1);
    expect(report.extractorsTotal.reported).toBe(0);
    expect(report.extractorsTotal.unknown).toBe(1);
    expect(report.extractorsTotal.totalInputTokens).toBeNull();
    expect(report.extractorsTotal.cachedInputTokens).toBeNull();
    expect(report.extractorsTotal.outputTokens).toBeNull();
    expect(report.extractorsTotal.cost).toBeNull();
  });

  test("reports no provider calls as zero, not unknown", () => {
    const report = build([actor("worker", "extractor", [])]);
    expect(report.extractorsTotal.requests).toBe(0);
    expect(report.extractorsTotal.reported).toBe(0);
    expect(report.extractorsTotal.unknown).toBe(0);
    expect(report.extractorsTotal.totalInputTokens).toBe(0);
    expect(report.extractorsTotal.cost).toBe(0);
  });

  test("treats explicit zero usage as reported and known", () => {
    const report = build([
      actor("worker", "extractor", [
        request("r1", {
          usage: usage({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }),
        }),
      ]),
    ]);
    expect(report.extractorsTotal.reported).toBe(1);
    expect(report.extractorsTotal.unknown).toBe(0);
    expect(report.extractorsTotal.totalInputTokens).toBe(0);
    expect(report.extractorsTotal.cost).toBe(0);
    expect(report.extractorsTotal.costUnknown).toBe(0);
  });

  test("groups one actor's requests into a row per model", () => {
    const report = build([
      actor("worker", "extractor", [
        request("r1", { model: model("openai", "gpt-5"), usage: usage({ input: 10 }) }),
        request("r2", { model: model("anthropic", "claude"), usage: usage({ input: 20 }) }),
        request("r3", { model: model("openai", "gpt-5"), usage: usage({ input: 30 }) }),
      ]),
    ]);
    const worker = report.actors[0];
    expect(worker?.models).toHaveLength(2);
    expect(worker?.models[0]?.model).toEqual(model("openai", "gpt-5"));
    expect(worker?.models[0]?.requests).toBe(2);
    expect(worker?.models[0]?.totalInputTokens).toBe(40);
    expect(worker?.models[1]?.model).toEqual(model("anthropic", "claude"));
  });

  test("merges duplicate actor rows for the same role and id", () => {
    const report = build([
      actor("worker", "extractor", [request("r1", { usage: usage({ input: 10 }) })]),
      actor("worker", "extractor", [request("r2", { usage: usage({ input: 20 }) })]),
    ]);
    expect(report.actors).toHaveLength(1);
    expect(report.actors[0]?.requests).toHaveLength(2);
    expect(report.extractorsTotal.totalInputTokens).toBe(30);
  });

  test("keeps the same actor id merged within the extractor role", () => {
    const report = build([
      actor("worker", "extractor", [request("r1", { usage: usage({ input: 10 }) })]),
      actor("worker", "extractor", [request("r2", { usage: usage({ input: 20 }) })]),
    ]);
    expect(report.actors).toHaveLength(1);
    expect(report.extractorsTotal.totalInputTokens).toBe(30);
  });

  test("exposes actor totals and can rebuild from its own actors", () => {
    const report = build([
      actor("worker", "extractor", [request("r1", { usage: usage({ input: 10 }) })]),
    ]);
    expect(report.actors[0]?.totals.requests).toBe(1);
    const rebuilt = buildExtractionUsageReport({
      method: report.method,
      sessionId: report.sessionId,
      extractionId: report.extractionId,
      actors: report.actors,
    });
    expect(rebuilt.extractorsTotal).toEqual(report.extractorsTotal);
  });
});

/* ------------------------------------------------------------------ */
/* formatExtractionUsageReport                                         */
/* ------------------------------------------------------------------ */

test("served-model changes remain separately reviewable under the requested model", () => {
  const report = buildExtractionUsageReport({
    method: "main-agent-live",
    sessionId: "s",
    extractionId: "r",
    actors: [
      {
        actorId: "extractor",
        role: "extractor",
        requests: [
          {
            requestId: "a",
            model: { provider: "proxy", id: "requested", responseModel: "served-a" },
          },
          {
            requestId: "b",
            model: { provider: "proxy", id: "requested", responseModel: "served-b" },
          },
        ],
      },
    ],
  });
  expect(report.actors[0]?.models).toHaveLength(2);
  const text = formatExtractionUsageReport(report);
  expect(text).toContain("proxy/requested (served: served-a)");
  expect(text).toContain("proxy/requested (served: served-b)");
});

describe("formatExtractionUsageReport", () => {
  test("renders a markdown table with totals rows", () => {
    const text = formatExtractionUsageReport(
      build([
        actor("worker", "extractor", [
          request("r1", { model: model("openai", "gpt-5"), usage: usage({ cost: 0.01 }) }),
        ]),
      ])
    );
    expect(text).toContain("| Actor | Attempt | Role | Model |");
    expect(text).toContain("| worker | — | extractor | openai/gpt-5 |");
    expect(text).toContain("**Extractors total**");
    expect(text).not.toContain("**Coordinator total**");
  });

  test("renders a row per attempt with duration and start/end timestamps", () => {
    const report = build([
      actor("worker", "extractor", [
        request("1/1", {
          attempt: 1,
          model: model("openai", "gpt-5"),
          usage: usage({ input: 10, cost: 0.01 }),
          durationMs: 1_500,
          startedAt: "2026-06-01T00:00:00.000Z",
          endedAt: "2026-06-01T00:00:01.500Z",
        }),
        request("2/1", {
          attempt: 2,
          model: model("openai", "gpt-5"),
          usage: usage({ input: 20, cost: 0.02 }),
          durationMs: 500,
          startedAt: "2026-06-01T00:01:00.000Z",
          endedAt: "2026-06-01T00:01:00.500Z",
        }),
      ]),
    ]);
    const text = formatExtractionUsageReport(report);
    expect(text).toContain("| worker | 1 | extractor | openai/gpt-5 |");
    expect(text).toContain("| worker | 2 | extractor | openai/gpt-5 |");
    expect(text).toContain("1.5s");
    expect(text).toContain("500ms");
    // Start/end render in the user's local timezone.
    expect(text).toContain(formatLocalTime("2026-06-01T00:00:00.000Z"));
    expect(text).not.toContain("2026-06-01T00:00:00.000Z");
    expect(report.extractorsTotal.requestDurationMs).toBe(2_000);
    expect(report.extractorsTotal.wallTimeMs).toBe(60_500);
  });

  test("shows unknown for an unrecorded model rather than guessing a config model", () => {
    const text = formatExtractionUsageReport(
      build([actor("worker", "extractor", [request("r1", { usage: usage({ cost: 0.01 }) })])])
    );
    const row = text.split("\n").find((line) => line.startsWith("| worker |"));
    expect(row).toContain("| unknown |");
  });

  test("escapes pipes in actor and model labels", () => {
    const text = formatExtractionUsageReport(
      build([
        actor("actor|one", "extractor", [
          request("r1", { model: model("prov", "m|odel"), usage: usage({ cost: 0.01 }) }),
        ]),
      ])
    );
    expect(text).toContain("actor\\|one");
    expect(text).toContain("prov/m\\|odel");
  });

  test("strips terminal controls from labels", () => {
    const text = formatExtractionUsageReport(
      build([
        actor("bad\u001b[31m", "extractor", [
          request("r1", { model: model("p", "m\u0007"), usage: usage({ cost: 0.01 }) }),
        ]),
      ])
    );
    expect(text).not.toContain("\u001b");
    expect(text).not.toContain("\u0007");
  });

  test("renders only an extractors total row", () => {
    const text = formatExtractionUsageReport(
      build([actor("worker", "extractor", [request("r1", { usage: usage() })])])
    );
    expect(text).not.toContain("**Coordinator total**");
  });
});
