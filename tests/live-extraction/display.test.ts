/**
 * Live-extraction anchored rendering, hydration, and formatting.
 *
 * Drives the real registered entry renderer through the mock extension API and
 * real `SessionManager` state, so anchoring and hydration behavior is exercised
 * rather than reimplemented.
 */

import { beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type {
  CustomEntry,
  EntryRenderer,
  ExtensionContext,
  SessionStartEvent,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { initTheme, SessionManager } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { parseSessionFile } from "../../src/document";
import { LIVE_EXTRACTION_METHOD } from "../../src/live-extraction/descriptor";
import {
  isLiveDisplayRecord,
  LIVE_EXTRACTION_ENTRY_TYPE,
  LIVE_EXTRACTION_STATE_VERSION,
  type LiveDisplayRecord,
  type LiveExtractionRequestMetrics,
  type LiveExtractionUsage,
  mergeLiveDisplayRecord,
  normalizeLiveDisplayRecord,
  reserveLiveExtractionRecord,
} from "../../src/live-extraction/display-types";
import { buildDisplayRecord } from "../../src/live-extraction/pipeline";
import { registerLiveExtractionRenderers } from "../../src/live-extraction/render";
import { prepareLiveSourceChunk } from "../../src/live-extraction/source";
import { formatLiveExtractionStats } from "../../src/live-extraction/stats-format";
import { enqueueLiveBlock, getLiveAttemptReportPath } from "../../src/live-extraction/store";
import { displayLine, displayText } from "../../src/live-extraction/terminal-text";
import { summarizeLiveExtractionUsage } from "../../src/live-extraction/usage";
import { createMockPi, setupTempAgentDir, testConfig, writeSessionFile } from "../fixtures";

setupTempAgentDir("live-extraction-display");

/* ------------------------------------------------------------------ */
/* fixtures                                                            */
/* ------------------------------------------------------------------ */

const themeMethods = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
  bold: (text: string) => text,
  italic: (text: string) => text,
};
const theme = themeMethods as unknown as Theme;

/** Required entry-render keybinding hints; keybinding display is not under test. */
const renderHints = { keyText: () => "", keyHint: () => "" };

// Markdown uses Pi's active theme, as it does in the interactive transcript.
beforeAll(() => initTheme("dark", false));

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

function pendingRecord(): LiveDisplayRecord {
  return record({ status: "queued" });
}

function completeRecord(overrides: Partial<LiveDisplayRecord> = {}): LiveDisplayRecord {
  return record({ status: "complete", memories: ["memory body"], ...overrides });
}

function entryOf(id: string, data: LiveDisplayRecord): CustomEntry<LiveDisplayRecord> {
  return {
    type: "custom",
    id,
    parentId: null,
    timestamp: "2025-01-01T00:00:00.000Z",
    customType: LIVE_EXTRACTION_ENTRY_TYPE,
    data,
  };
}

function ctxOf(manager: SessionManager): ExtensionContext {
  return { sessionManager: manager } as unknown as ExtensionContext;
}

function userMessage(text: string) {
  return {
    role: "user" as const,
    content: [{ type: "text" as const, text }],
    timestamp: Date.now(),
  };
}

function emptyCtx(): ExtensionContext {
  return {
    sessionManager: { getSessionId: () => "empty", getEntries: () => [], getBranch: () => [] },
  } as unknown as ExtensionContext;
}

interface Captured {
  renderer: EntryRenderer<LiveDisplayRecord>;
  reset: (ctx: ExtensionContext, reason?: SessionStartEvent["reason"]) => void;
  tree: (ctx: ExtensionContext) => void;
  compact: (ctx: ExtensionContext) => void;
  events: string[];
}

function capture(
  loadRecords?: (ctx: ExtensionContext) => readonly LiveDisplayRecord[],
  isPaused?: () => boolean
): Captured {
  const pi = createMockPi();
  registerLiveExtractionRenderers(pi, {
    ...(loadRecords ? { loadRecords } : {}),
    ...(isPaused ? { isPaused } : {}),
  });
  const renderer = pi.entryRenderers.get(
    LIVE_EXTRACTION_ENTRY_TYPE
  ) as EntryRenderer<LiveDisplayRecord>;
  const event = (name: string, payload: Record<string, unknown>, ctx: ExtensionContext) => {
    const handler = pi.handlers.get(name);
    if (!handler) throw new Error(`missing handler: ${name}`);
    handler(payload, ctx);
  };
  return {
    renderer,
    events: [...pi.handlers.keys()],
    reset: (ctx, reason = "startup") =>
      event("session_start", { type: "session_start", reason }, ctx),
    tree: (ctx) => event("session_tree", { type: "session_tree" }, ctx),
    compact: (ctx) => event("session_compact", { type: "session_compact" }, ctx),
  };
}

function text(component: { render(width: number): readonly string[] }, width = 80): string {
  return component.render(width).join("\n");
}

function customEntries(manager: SessionManager): CustomEntry<LiveDisplayRecord>[] {
  return manager
    .buildContextEntries()
    .filter(
      (entry): entry is CustomEntry<LiveDisplayRecord> =>
        entry.type === "custom" && entry.customType === LIVE_EXTRACTION_ENTRY_TYPE
    );
}

/* ------------------------------------------------------------------ */
/* anchored update                                                     */
/* ------------------------------------------------------------------ */

describe("live-extraction anchoring", () => {
  test("registers the entry renderer and reset handlers", () => {
    const { events, renderer } = capture();
    expect(renderer).toBeDefined();
    expect(events).toEqual(["session_start", "session_tree", "session_compact"]);
  });

  test("pending anchor shows the completed memories once the update arrives", () => {
    const { renderer } = capture();
    const anchor = renderer(
      entryOf("e1", pendingRecord()),
      { ...renderHints, expanded: false },
      theme
    );
    expect(anchor).toBeDefined();
    // The completion entry updates the anchor but renders hidden.
    expect(
      renderer(entryOf("e2", completeRecord()), { ...renderHints, expanded: false }, theme)
    ).toBeUndefined();
    const rendered = text(anchor!);
    expect(rendered).toContain("memory body");
    expect(rendered).not.toContain("Extraction queued");
  });

  test("an update entry with no pending anchor still renders its memories", () => {
    const { renderer } = capture();
    const component = renderer(
      entryOf("e1", completeRecord()),
      { ...renderHints, expanded: false },
      theme
    );
    expect(component).toBeDefined();
    expect(text(component!)).toContain("memory body");
  });

  test("a retry update replaces the anchor's displayed record", () => {
    const { renderer } = capture();
    const anchor = renderer(
      entryOf("e1", completeRecord({ memories: ["first attempt"] })),
      { ...renderHints, expanded: false },
      theme
    );
    renderer(
      entryOf("e2", completeRecord({ memories: ["second attempt"], attempt: 2 })),
      { ...renderHints, expanded: false },
      theme
    );
    const rendered = text(anchor!);
    expect(rendered).toContain("second attempt");
    expect(rendered).not.toContain("first attempt");
  });

  test("rebuilding the anchor cannot roll the latest record backward", () => {
    const { renderer } = capture();
    renderer(entryOf("e1", pendingRecord()), { ...renderHints, expanded: false }, theme);
    renderer(entryOf("e2", completeRecord()), { ...renderHints, expanded: false }, theme);
    // Expansion or a theme change rebuilds the original anchor entry.
    const rebuilt = renderer(
      entryOf("e1", pendingRecord()),
      { ...renderHints, expanded: true },
      theme
    );
    expect(rebuilt).toBeDefined();
    const rendered = text(rebuilt!);
    expect(rendered).toContain("memory body");
    expect(rendered).not.toContain("Extraction queued");
  });

  test("reset plus in-order reconstruction restores the latest record", () => {
    const { renderer, reset } = capture();
    renderer(
      entryOf("stale", completeRecord({ block_id: "stale", memories: ["stale body"] })),
      { ...renderHints, expanded: false },
      theme
    );
    reset(emptyCtx());
    const anchor = renderer(
      entryOf("e1", pendingRecord()),
      { ...renderHints, expanded: false },
      theme
    );
    renderer(entryOf("e2", completeRecord()), { ...renderHints, expanded: false }, theme);
    const rendered = text(anchor!);
    expect(rendered).toContain("memory body");
    expect(rendered).not.toContain("stale body");
  });

  test("resume restores a saved completion even when Pi renders only the pending anchor", () => {
    const { renderer, reset } = capture();
    const manager = SessionManager.inMemory("/tmp/work");
    const pendingId = manager.appendCustomEntry(LIVE_EXTRACTION_ENTRY_TYPE, pendingRecord());
    manager.appendCustomEntry(LIVE_EXTRACTION_ENTRY_TYPE, completeRecord());
    manager.branch(pendingId);
    const renderedEntries = customEntries(manager);
    expect(renderedEntries).toHaveLength(1);
    reset(ctxOf(manager), "resume");
    const anchor = renderer(renderedEntries[0]!, { ...renderHints, expanded: false }, theme)!;
    expect(text(anchor)).toContain("memory body");
    expect(text(anchor)).not.toContain("Extraction queued");
  });

  test("new live updates still replace hydrated records after resume", () => {
    const { renderer, reset } = capture();
    const manager = SessionManager.inMemory("/tmp/work");
    const pendingId = manager.appendCustomEntry(LIVE_EXTRACTION_ENTRY_TYPE, pendingRecord());
    reset(ctxOf(manager), "resume");
    const anchor = renderer(
      manager.getEntry(pendingId) as CustomEntry<LiveDisplayRecord>,
      { ...renderHints, expanded: false },
      theme
    )!;
    expect(text(anchor)).toContain("Extraction queued");
    const completeId = manager.appendCustomEntry(
      LIVE_EXTRACTION_ENTRY_TYPE,
      completeRecord({ memories: ["live completion"] })
    );
    expect(
      renderer(
        manager.getEntry(completeId) as CustomEntry<LiveDisplayRecord>,
        { ...renderHints, expanded: false },
        theme
      )
    ).toBeUndefined();
    expect(text(anchor)).toContain("live completion");
    expect(text(anchor)).not.toContain("Extraction queued");
  });

  test("switching sessions clears hydrated completions rather than reusing another archive", () => {
    const { renderer, reset } = capture();
    const first = SessionManager.inMemory("/tmp/work");
    const pendingId = first.appendCustomEntry(LIVE_EXTRACTION_ENTRY_TYPE, pendingRecord());
    first.appendCustomEntry(LIVE_EXTRACTION_ENTRY_TYPE, completeRecord({ memories: ["other"] }));
    first.branch(pendingId);
    reset(ctxOf(first), "resume");
    const old = renderer(
      first.getEntry(pendingId) as CustomEntry<LiveDisplayRecord>,
      { ...renderHints, expanded: false },
      theme
    )!;
    expect(text(old)).toContain("other");
    reset(ctxOf(SessionManager.inMemory("/tmp/other")), "resume");
    const current = renderer(
      entryOf("new-pending", pendingRecord()),
      { ...renderHints, expanded: false },
      theme
    )!;
    expect(text(current)).toContain("Extraction queued");
    expect(text(current)).not.toContain("other");
  });

  test("tree navigation does not discard extraction output", () => {
    const { renderer, tree } = capture();
    const manager = SessionManager.inMemory("/tmp/work");
    const pendingId = manager.appendCustomEntry(LIVE_EXTRACTION_ENTRY_TYPE, pendingRecord());
    manager.appendCustomEntry(LIVE_EXTRACTION_ENTRY_TYPE, completeRecord());
    manager.branch(pendingId);
    const anchor = renderer(
      manager.getEntry(pendingId) as CustomEntry<LiveDisplayRecord>,
      { ...renderHints, expanded: false },
      theme
    )!;
    expect(text(anchor)).toContain("Extraction queued");
    tree(ctxOf(manager));
    expect(text(anchor)).toContain("memory body");
  });

  test("compaction rehydrates without adding a duplicate block", () => {
    const { renderer, compact } = capture();
    const manager = SessionManager.inMemory("/tmp/work");
    const pendingId = manager.appendCustomEntry(LIVE_EXTRACTION_ENTRY_TYPE, pendingRecord());
    const completeId = manager.appendCustomEntry(LIVE_EXTRACTION_ENTRY_TYPE, completeRecord());
    compact(ctxOf(manager));
    const anchor = renderer(
      manager.getEntry(pendingId) as CustomEntry<LiveDisplayRecord>,
      { ...renderHints, expanded: false },
      theme
    )!;
    expect(
      renderer(
        manager.getEntry(completeId) as CustomEntry<LiveDisplayRecord>,
        { ...renderHints, expanded: false },
        theme
      )
    ).toBeUndefined();
    expect(text(anchor)).toContain("memory body");
  });

  test("a live anchor survives reset and still suppresses duplicate blocks", () => {
    const { renderer, compact } = capture();
    const manager = SessionManager.inMemory("/tmp/work");
    const pendingId = manager.appendCustomEntry(LIVE_EXTRACTION_ENTRY_TYPE, pendingRecord());
    const anchor = renderer(
      manager.getEntry(pendingId) as CustomEntry<LiveDisplayRecord>,
      { ...renderHints, expanded: false },
      theme
    )!;
    expect(text(anchor)).toContain("Extraction queued");
    compact(ctxOf(manager));
    const completeId = manager.appendCustomEntry(LIVE_EXTRACTION_ENTRY_TYPE, completeRecord());
    expect(
      renderer(
        manager.getEntry(completeId) as CustomEntry<LiveDisplayRecord>,
        { ...renderHints, expanded: false },
        theme
      )
    ).toBeUndefined();
    expect(text(anchor)).toContain("memory body");
    expect(text(anchor)).not.toContain("Extraction queued");
  });

  test("a reroll after tree navigation reclaims a visible anchor", () => {
    const { renderer, tree } = capture();
    const manager = SessionManager.inMemory("/tmp/work");
    const trigger = manager.appendMessage(userMessage("done"));
    const staleId = manager.appendCustomEntry(
      LIVE_EXTRACTION_ENTRY_TYPE,
      record({ status: "queued", source_anchor_entry_id: trigger })
    );
    expect(
      renderer(
        manager.getEntry(staleId) as CustomEntry<LiveDisplayRecord>,
        { ...renderHints, expanded: false },
        theme
      )
    ).toBeDefined();
    manager.branch(trigger);
    tree(ctxOf(manager));
    const rerollId = manager.appendCustomEntry(
      LIVE_EXTRACTION_ENTRY_TYPE,
      record({ attempt: 2, status: "running", metrics: { requests: [request(1)] } })
    );
    const reroll = renderer(
      manager.getEntry(rerollId) as CustomEntry<LiveDisplayRecord>,
      { ...renderHints, expanded: false },
      theme
    );
    expect(reroll).toBeDefined();
    expect(text(reroll!)).toContain("Extraction running");
  });

  test("a completion after compaction reclaims a visible anchor", () => {
    const { renderer, compact } = capture();
    const manager = SessionManager.inMemory("/tmp/work");
    const staleId = manager.appendCustomEntry(LIVE_EXTRACTION_ENTRY_TYPE, pendingRecord());
    expect(
      renderer(
        manager.getEntry(staleId) as CustomEntry<LiveDisplayRecord>,
        { ...renderHints, expanded: false },
        theme
      )
    ).toBeDefined();
    const kept = manager.appendMessage(userMessage("next"));
    manager.appendCompaction("summary", kept, 1000);
    compact(ctxOf(manager));
    expect(manager.buildContextEntries().some((entry) => entry.id === staleId)).toBe(false);
    const completeId = manager.appendCustomEntry(LIVE_EXTRACTION_ENTRY_TYPE, completeRecord());
    expect(manager.buildContextEntries().some((entry) => entry.id === completeId)).toBe(true);
    const component = renderer(
      manager.getEntry(completeId) as CustomEntry<LiveDisplayRecord>,
      { ...renderHints, expanded: false },
      theme
    );
    expect(component).toBeDefined();
    expect(text(component!)).toContain("memory body");
  });

  test("loadRecords hydrates a terminal record persisted only on local disk", () => {
    const local = completeRecord({
      updated_at: "2025-02-01T00:00:00.000Z",
      memories: ["local disk completion"],
    });
    const { renderer, reset } = capture(() => [local]);
    const manager = SessionManager.inMemory("/tmp/work");
    const pendingId = manager.appendCustomEntry(LIVE_EXTRACTION_ENTRY_TYPE, pendingRecord());
    manager.branch(pendingId);
    reset(ctxOf(manager), "resume");
    const anchor = renderer(
      manager.getEntry(pendingId) as CustomEntry<LiveDisplayRecord>,
      { ...renderHints, expanded: false },
      theme
    )!;
    expect(text(anchor)).toContain("local disk completion");
  });
});

/* ------------------------------------------------------------------ */
/* block formatting                                                    */
/* ------------------------------------------------------------------ */

describe("live-extraction block", () => {
  test("separates the title from subdued stats and cache diagnostics", () => {
    // The attempt transcript exists for this block, so the block links it.
    const attemptPath = getLiveAttemptReportPath("s1", "block-1", 1);
    mkdirSync(dirname(attemptPath), { recursive: true });
    writeFileSync(attemptPath, "# stub\n", "utf8");
    const { renderer } = capture();
    const colors: Array<{ color: string; value: string }> = [];
    const bolded: string[] = [];
    const styledTheme = {
      ...themeMethods,
      fg: (color: string, value: string) => {
        colors.push({ color, value });
        return value;
      },
      bold: (value: string) => {
        bolded.push(value);
        return value;
      },
    } as unknown as Theme;
    const rec = completeRecord({
      metrics: {
        requests: [request(1, usageOf(), { durationMs: 6_000 })],
        cacheComparison: { reusableTokens: 9_840, missedTokens: 240 },
        estimatedMemoryTokens: 974,
        contextWindow: 1_000,
      },
    });
    const component = renderer(
      entryOf("layout", rec),
      { ...renderHints, expanded: false },
      styledTheme
    )!;
    // Size the viewport to the fixture's real attempt path: a nested TMPDIR
    // can push the link line past 200 columns, and wrapping would test the
    // wrapper instead of the layout.
    const viewport = Math.max(200, visibleWidth(`Attempt: ${attemptPath}`) + 16);
    const lines = component
      .render(viewport)
      .map((line) => line.trim())
      .filter(Boolean);
    // Provider totals, cache-inclusive: input 100 + cache write 5 + cache read 10;
    // that sum is also the largest prompt, sized against the 1,000-token window.
    const accounting = "in 115 (10 cached) · out 50 · max context 115/1,000 (12%) · est. $0.0033";
    const speed = "1 request · 0 memory ops · 6.0s · 8.3 tps";
    const cache = "cache miss (partial): 240/9,840 reusable tokens re-billed (2.4% miss)";
    const tally = "1 memory created · 0 updated · 0 removed";
    const review = lines.find((line) => line.startsWith("Review: "));
    const attempt = lines.find((line) => line.startsWith("Attempt: "));
    expect(review).toBeDefined();
    expect(attempt).toBeDefined();
    expect(lines).toEqual([
      "🧠 Hindsight live extraction",
      tally,
      speed,
      accounting,
      cache,
      review as string,
      attempt as string,
      "• memory body",
    ]);
    expect(colors).toContainEqual({ color: "dim", value: tally });
    expect(colors).toContainEqual({ color: "toolTitle", value: "🧠 Hindsight live extraction" });
    expect(colors).toContainEqual({ color: "dim", value: accounting });
    expect(colors).toContainEqual({ color: "dim", value: speed });
    expect(colors).toContainEqual({ color: "dim", value: cache });
    expect(bolded).toEqual(["🧠 Hindsight live extraction", "memory body"]);
  });

  test("blocks show their extract target number when the queue knows them", () => {
    // A real queue makes the source-order positions concrete.
    const sessionPath = writeSessionFile(process.cwd(), "s-pos", {
      messages: [
        { role: "user", content: [{ type: "text", text: "First turn" }] },
        { role: "user", content: [{ type: "text", text: "Second turn" }] },
      ],
    });
    const parsed = parseSessionFile(sessionPath);
    const entryIds = parsed.entries
      .filter((entry) => entry.type === "message" && entry.message)
      .map((entry) => entry.id);
    for (const [index, blockId] of ["block-p1", "block-p2"].entries()) {
      const entryId = entryIds[index] as string;
      const chunk = prepareLiveSourceChunk({
        entries: parsed.entries,
        entryIds: [entryId],
        config: testConfig,
        boundaryId: entryId,
      });
      enqueueLiveBlock("s-pos", {
        method: LIVE_EXTRACTION_METHOD,
        session_id: "s-pos",
        source_session_file: sessionPath,
        block_id: blockId,
        extraction_id: "2026-01-01T00-00-00.000Z-deadbeef",
        start_entry_id: entryId,
        end_entry_id: entryId,
        current_anchor_entry_id: entryId,
        native_entry_ids: [entryId],
        cwd: parsed.header.cwd,
        bank_id: testConfig.bankId,
        source_chunk: chunk,
        request: { model: "faux-model", provider: "faux", api: "faux" },
        created_at: new Date().toISOString(),
      });
    }
    const { renderer } = capture();
    const title = (blockId: string): string => {
      const rec = record({ session_id: "s-pos", block_id: blockId });
      return text(renderer(entryOf(blockId, rec), { ...renderHints, expanded: true }, theme)!);
    };
    expect(title("block-p1")).toContain("🧠 Hindsight live extraction #1");
    expect(title("block-p2")).toContain("🧠 Hindsight live extraction #2");
    // A block the queue does not know keeps the plain title.
    expect(title("block-unknown")).not.toContain("live extraction #");
  });

  test("italicizes the memory type and separates memories with a blank line", () => {
    const { renderer } = capture();
    const italics: string[] = [];
    const styled = {
      ...themeMethods,
      italic: (value: string) => {
        italics.push(value);
        return value;
      },
    } as unknown as Theme;
    const rec = completeRecord({
      memories: ["[world] First fact\nsource_refs: [0]", "[experience] Second fact"],
    });
    const lines = renderer(
      entryOf("style2", rec),
      { ...renderHints, expanded: true },
      styled
    )!.render(200);
    const texts = lines.map((line) => line.trim());
    expect(italics).toContain("[world]");
    expect(italics).toContain("[experience]");
    // One blank line separates the two memories.
    const firstAt = texts.findIndex((line) => line.includes("First fact"));
    const secondAt = texts.findIndex((line) => line.includes("Second fact"));
    expect(firstAt).toBeGreaterThanOrEqual(0);
    expect(secondAt).toBeGreaterThan(firstAt);
    expect(texts.slice(firstAt + 1, secondAt)).toContain("");
  });

  test("memory lines that shadow prototype names render as their own text", () => {
    const { renderer } = capture();
    const rec = completeRecord({
      memories: ["[world] Parser API\nconstructor: factory\n__proto__: literal"],
    });
    const rendered = text(
      renderer(entryOf("proto-names", rec), { ...renderHints, expanded: true }, theme)!
    );
    expect(rendered).toContain("constructor: factory");
    expect(rendered).toContain("__proto__: literal");
    expect(rendered).not.toContain("native code");
  });

  test("stats report the decode-window rate and mean ttft when the stream was timed", () => {
    const rec = record({
      metrics: {
        requests: [
          request(1, usageOf({ output: 50 }), {
            durationMs: 6_000,
            decodeMs: 4_000,
            ttftMs: 1_200,
            toolCalls: 2,
          }),
        ],
      },
    });
    const stats = formatLiveExtractionStats(rec).join(" · ");
    expect(stats).toContain("12.5 tps");
    expect(stats).toContain("ttft 1.2s");
    // The extraction loop's own activity rides on the timing line.
    expect(stats).toContain("1 request · 2 memory ops · 6.0s");
  });

  test("wrapped fields and bullets use a hanging indent", () => {
    const { renderer } = capture();
    const rec = completeRecord({
      memories: [
        `[world] ${"alpha ".repeat(12).trim()}\nsignificance: ${"beta ".repeat(12).trim()}`,
      ],
    });
    const lines = renderer(entryOf("wrap", rec), { ...renderHints, expanded: true }, theme)!.render(
      40
    );
    const indent = (line: string): number => line.length - line.trimStart().length;
    const factFirst = lines.find((line) => line.includes("[world]"));
    const factCont = lines.find((line) => line.includes("alpha") && !line.includes("[world]"));
    const fieldFirst = lines.find((line) => line.includes("significance:"));
    const fieldCont = lines.find(
      (line) => line.includes("beta") && !line.includes("significance:")
    );
    if (!factFirst || !factCont || !fieldFirst || !fieldCont) {
      throw new Error("expected the fact and its field to wrap");
    }
    // A wrapped bullet aligns under the fact text; a wrapped field hangs under
    // its value — further indented than the field itself.
    expect(indent(factCont)).toBe(indent(factFirst) + 2);
    expect(indent(fieldCont)).toBeGreaterThan(indent(fieldFirst));
  });

  test("blocks link the attempt transcript only when it exists", () => {
    const { renderer } = capture();
    const rec = completeRecord({ block_id: "block-norun" });
    const rendered = text(
      renderer(entryOf("norun", rec), { ...renderHints, expanded: true }, theme)!
    );
    expect(rendered).toContain("Review:");
    expect(rendered).not.toContain("Attempt:");
  });

  test("queued blocks show the paused state instead of a placeholder", () => {
    const { renderer } = capture(undefined, () => true);
    const rec = record({ status: "queued" });
    const rendered = text(
      renderer(entryOf("paused", rec), { ...renderHints, expanded: true }, theme)!
    );
    expect(rendered).toContain("Extraction paused — /hindsight extract-resume to continue");
    expect(rendered).not.toContain("extracting memories");
  });

  test("a running reroll never contradicts the paused state", () => {
    const { renderer } = capture(undefined, () => true);
    const rec = record({ status: "running" });
    const rendered = text(
      renderer(entryOf("running-paused", rec), { ...renderHints, expanded: true }, theme)!
    );
    expect(rendered).toContain("Extraction running");
    expect(rendered).not.toContain("Extraction paused");
    expect(rendered).toContain("extracting memories");
  });

  test("partial sums are labeled when a request reported no usage", () => {
    // One failed request (no usage) followed by a successful retry: the sums
    // cover only the retry, so they must not read as the whole run.
    const partial = formatLiveExtractionStats(
      record({ metrics: { requests: [request(1), request(2, usageOf())] } })
    ).join("\n");
    expect(partial).toContain("in 115");
    expect(partial).toContain("(partial; 1 of 2 requests unknown)");

    // A fully reported run stays unqualified.
    const complete = formatLiveExtractionStats(
      record({ metrics: { requests: [request(1, usageOf())] } })
    ).join("\n");
    expect(complete).not.toContain("partial");
    expect(complete).not.toContain("unknown");
  });

  test("usage without a price reports an unknown cost, never a zero", () => {
    // `cost` is optional: known token buckets can arrive with no price at all.
    const { cost: _unpriced, ...unpriced } = usageOf();
    const normalized = normalizeLiveDisplayRecord(
      record({ metrics: { requests: [request(1, unpriced)] } })
    );
    expect(normalized?.metrics?.requests[0]?.usage?.input).toBe(100);
    const stats = formatLiveExtractionStats(normalized!).join("\n");
    expect(stats).toContain("in 115");
    expect(stats).toContain("cost unknown");
    expect(stats).not.toContain("est. $");
  });

  test("a partly priced subtotal is labeled partial, not the whole cost", () => {
    const { cost: _unpriced, ...unpriced } = usageOf();
    const normalized = normalizeLiveDisplayRecord(
      record({
        metrics: { requests: [request(1, usageOf({ cost: 0.1 })), request(2, unpriced)] },
      })
    );
    const stats = formatLiveExtractionStats(normalized!).join("\n");
    // Both requests still contribute their provider-reported token buckets.
    expect(stats).toContain("in 230");
    expect(stats).toContain("est. $0.1000 (partial; 1 of 2 requests unpriced)");
    // The unpriced request is not a missing-usage one, so token sums stay whole.
    expect(stats).not.toContain("requests unknown");
  });

  test("an explicitly reported zero cost stays a known zero", () => {
    const normalized = normalizeLiveDisplayRecord(
      record({ metrics: { requests: [request(1, usageOf({ cost: 0 }))] } })
    );
    const stats = formatLiveExtractionStats(normalized!).join("\n");
    expect(stats).toContain("est. $0.0000");
    expect(stats).not.toContain("partial");
  });

  test("failed attempts show the error, stop reason, and unknown cost", () => {
    const { renderer } = capture();
    const rec = record({
      status: "failed",
      error: "response truncated",
      attempt: 2,
      metrics: {
        requests: [request(1, undefined, { durationMs: 6_000, stopReason: "length" })],
      },
    });
    const rendered = text(
      renderer(entryOf("failed", rec), { ...renderHints, expanded: false }, theme)!
    );
    expect(rendered).toContain("Extraction failed: response truncated");
    // The accounting line reports the unknown cost; the timing line the time.
    expect(rendered).toContain("cost unknown");
    expect(rendered).toContain("6.0s");
    expect(rendered).toContain("attempt 2 · stopped: length");
    expect(rendered).toContain("cache unknown");
    expect(rendered).not.toContain("$0.0000");
  });

  test("edits and removals render below the extracted memories", () => {
    const { renderer } = capture();
    const rec = completeRecord({
      memories: ["new memory"],
      updated: ["corrected memory"],
      removed: ["hallucinated memory"],
    });
    const rendered = text(
      renderer(entryOf("edits", rec), { ...renderHints, expanded: true }, theme)!
    );
    expect(rendered).toContain("new memory");
    expect(rendered).toContain("Updates");
    expect(rendered).toContain("corrected memory");
    expect(rendered).toContain("Removals");
    expect(rendered).toContain("hallucinated memory");
  });

  test("pending attempts show a generating placeholder", () => {
    const { renderer } = capture();
    const rendered = text(
      renderer(entryOf("e1", pendingRecord()), { ...renderHints, expanded: false }, theme)!
    );
    expect(rendered).toContain("Extraction queued");
    expect(rendered).toContain("extracting memories…");
  });

  test("themed background reflects pending, success, and failure", () => {
    const { renderer } = capture();
    const bgTokens = (rec: LiveDisplayRecord): Set<string> => {
      const tokens: string[] = [];
      const styled = {
        ...themeMethods,
        bg: (color: string, value: string) => {
          tokens.push(color);
          return value;
        },
      } as unknown as Theme;
      const distinct = { ...rec, block_id: `block-${rec.status}` };
      renderer(
        entryOf(`bg-${rec.status}`, distinct),
        { ...renderHints, expanded: false },
        styled
      )?.render(80);
      return new Set(tokens);
    };
    expect(bgTokens(pendingRecord())).toEqual(new Set(["toolPendingBg"]));
    expect(bgTokens(completeRecord())).toEqual(new Set(["toolSuccessBg"]));
    expect(bgTokens(record({ status: "failed", error: "boom" }))).toEqual(new Set(["toolErrorBg"]));
  });

  test("collapsed preview is bounded and expandable", () => {
    const { renderer } = capture();
    const many = completeRecord({
      memories: Array.from({ length: 12 }, (_, index) => `- line ${index}`),
    });
    const collapsed = text(
      renderer(entryOf("e1", many), { ...renderHints, expanded: false }, theme)!,
      100
    );
    const expanded = text(
      renderer(entryOf("e1", many), { ...renderHints, expanded: true }, theme)!,
      100
    );
    expect(collapsed).toContain("more lines");
    expect(collapsed).not.toContain("line 11");
    expect(expanded).toContain("line 11");
    expect(expanded).not.toContain("more lines");
  });

  test("strips terminal controls and fits narrow widths", () => {
    const { renderer } = capture();
    const dirty = completeRecord({ memories: ["\x00\x1b[2Jhello\x9b"] });
    for (const width of [5, 20, 80]) {
      const lines = renderer(
        entryOf("dirty", dirty),
        { ...renderHints, expanded: true },
        theme
      )!.render(width);
      expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true);
      // biome-ignore lint/suspicious/noControlCharactersInRegex: assert terminal control sanitization
      expect(lines.join("\n")).not.toMatch(/[\x00\x07\x1b\x9b]/);
    }
  });

  test("displayText removes terminal controls", () => {
    expect(displayText("a\x1b[2Jb\x9bc")).toBe("a[2Jbc");
  });

  test("displayLine normalizes line breaks for a single-line field", () => {
    expect(displayLine("a\r\nb\tc")).toBe("a b c");
  });
});

describe("reserved anchor attempt identity", () => {
  test("reserves a never-started block at attempt 0 and accepts it through hydration", () => {
    const reserved = reserveLiveExtractionRecord({
      sessionId: "s",
      blockId: "i",
      sourceAnchorEntryId: "a",
    });
    expect(reserved.attempt).toBe(0);
    expect(reserved.status).toBe("queued");
    expect(isLiveDisplayRecord(reserved)).toBe(true);
    expect(normalizeLiveDisplayRecord(reserved)?.attempt).toBe(0);
  });

  test("a real started attempt 1 updates the reserved attempt-0 anchor in place", () => {
    const { renderer } = capture();
    const anchor = renderer(
      entryOf("e0", record({ attempt: 0, status: "queued" })),
      { ...renderHints, expanded: false },
      theme
    );
    expect(anchor).toBeDefined();
    // Running/completed attempt 1 entries render hidden but update the anchor.
    expect(
      renderer(
        entryOf("e1", record({ attempt: 1, status: "running" })),
        { ...renderHints, expanded: false },
        theme
      )
    ).toBeUndefined();
    expect(text(anchor!)).toContain("Extraction running");
    expect(
      renderer(
        entryOf("e2", completeRecord({ attempt: 1, memories: ["completed memory"] })),
        { ...renderHints, expanded: false },
        theme
      )
    ).toBeUndefined();
    expect(text(anchor!)).toContain("completed memory");
    // A genuine retry is attempt 2 and still updates the same anchor.
    expect(
      renderer(
        entryOf("e3", record({ attempt: 2, status: "failed", error: "boom" })),
        { ...renderHints, expanded: false },
        theme
      )
    ).toBeUndefined();
    expect(text(anchor!)).toContain("boom");
  });

  test("a never-started reservation does not claim cache data", () => {
    const { renderer } = capture();
    const rendered = text(
      renderer(
        entryOf("e0", record({ attempt: 0, status: "queued" })),
        { ...renderHints, expanded: false },
        theme
      )!
    );
    expect(rendered).toContain("Extraction queued");
    expect(rendered).not.toContain("cache unknown");
  });

  test("grounds a legacy queued record with no started work but not a real failed attempt", () => {
    const legacyQueued = {
      version: LIVE_EXTRACTION_STATE_VERSION,
      session_id: "s",
      block_id: "i",
      source_anchor_entry_id: "a",
      status: "queued",
      memories: [],
      updated: [],
      removed: [],
    };
    expect(normalizeLiveDisplayRecord(legacyQueued)?.attempt).toBe(0);
    // A real terminal attempt is never remapped to a never-started 0.
    expect(normalizeLiveDisplayRecord({ ...legacyQueued, status: "failed" })).toBeUndefined();
    expect(
      normalizeLiveDisplayRecord({ ...legacyQueued, status: "failed", attempt: 1 })?.attempt
    ).toBe(1);
  });
});

describe("optional metrics hardening", () => {
  test("strips malformed request metrics but keeps the display body", () => {
    const normalized = normalizeLiveDisplayRecord({
      ...record({ memories: ["fact"] }),
      metrics: {
        requests: [
          null,
          { request_seq: "one" },
          request(1, usageOf(), { durationMs: 12 }),
          { request_seq: 2, durationMs: "slow", usage: { input: 1 } },
        ],
        cacheComparison: { reusableTokens: "many", missedTokens: 1 },
        prefixReuse: "invented",
        estimatedMemoryTokens: "big",
      },
    });
    expect(normalized?.memories).toEqual(["fact"]);
    expect(normalized?.metrics?.requests).toEqual([
      request(1, usageOf(), { durationMs: 12 }),
      { request_seq: 2 },
    ]);
    expect(normalized?.metrics?.cacheComparison).toBeUndefined();
    expect(normalized?.metrics?.prefixReuse).toBeUndefined();
    expect(normalized?.metrics?.estimatedMemoryTokens).toBeUndefined();
  });

  test("keeps usable metrics scalars when the requests list is not an array", () => {
    const normalized = normalizeLiveDisplayRecord({
      ...record({ memories: ["fact"] }),
      metrics: { requests: "nope", estimatedMemoryTokens: 12 },
    });
    expect(normalized?.metrics).toEqual({ requests: [], estimatedMemoryTokens: 12 });
  });

  test("usage summarization survives a persisted record with malformed metrics", () => {
    const stored = { ...record(), metrics: { requests: [null] } };
    const summary = summarizeLiveExtractionUsage({
      sessionId: "s1",
      branchRecords: [stored] as unknown as LiveDisplayRecord[],
      sessionEntries: [],
    });
    expect(summary.branch.blocks).toBe(1);
    expect(summary.branch.requests).toBe(0);
  });
});

/* ------------------------------------------------------------------ */
/* redo keeps the committed body visible                               */
/* ------------------------------------------------------------------ */

describe("redo display", () => {
  const committed = (overrides: Partial<LiveDisplayRecord> = {}) =>
    completeRecord({ attempt: 1, memories: ["OLD memory"], ...overrides });

  test("a running reroll shows the previous committed memories", () => {
    const { renderer } = capture();
    const anchor = renderer(
      entryOf("e1", committed()),
      { ...renderHints, expanded: false },
      theme
    )!;
    expect(text(anchor)).toContain("OLD memory");
    renderer(
      entryOf(
        "e2",
        record({
          attempt: 2,
          status: "running",
          memories: [],
          metrics: { requests: [request(1)] },
        })
      ),
      { ...renderHints, expanded: false },
      theme
    );
    const rendered = text(anchor);
    expect(rendered).toContain("OLD memory");
    expect(rendered).toContain("Extraction running");
    expect(rendered).toContain("attempt 2");
  });

  test("a failed reroll keeps the previous committed memories", () => {
    const { renderer } = capture();
    const anchor = renderer(
      entryOf("e1", committed()),
      { ...renderHints, expanded: false },
      theme
    )!;
    renderer(
      entryOf("e2", record({ attempt: 2, status: "failed", error: "provider exploded" })),
      { ...renderHints, expanded: false },
      theme
    );
    const rendered = text(anchor);
    expect(rendered).toContain("OLD memory");
    expect(rendered).toContain("provider exploded");
  });

  test("only the committing reroll replaces the body", () => {
    const { renderer } = capture();
    const anchor = renderer(
      entryOf("e1", committed()),
      { ...renderHints, expanded: false },
      theme
    )!;
    renderer(
      entryOf("e2", record({ attempt: 2, status: "failed", error: "boom" })),
      { ...renderHints, expanded: false },
      theme
    );
    expect(text(anchor)).toContain("OLD memory");
    renderer(
      entryOf("e3", completeRecord({ attempt: 3, memories: ["NEW memory"] })),
      { ...renderHints, expanded: false },
      theme
    );
    const rendered = text(anchor);
    expect(rendered).toContain("NEW memory");
    expect(rendered).not.toContain("OLD memory");
  });

  test("a committing reroll with no memories still clears the body", () => {
    const { renderer } = capture();
    const anchor = renderer(
      entryOf("e1", committed()),
      { ...renderHints, expanded: false },
      theme
    )!;
    expect(text(anchor)).toContain("OLD memory");
    renderer(
      entryOf("e2", record({ attempt: 2, status: "failed", error: "boom" })),
      { ...renderHints, expanded: false },
      theme
    );
    expect(text(anchor)).toContain("OLD memory");
    // A commit is authoritative even with zero memories: a reroll that really
    // produced nothing must not resurrect the previous body.
    renderer(
      entryOf("e3", record({ attempt: 3, status: "complete", memories: [] })),
      { ...renderHints, expanded: false },
      theme
    );
    const rendered = text(anchor);
    expect(rendered).toContain("Extraction complete");
    expect(rendered).not.toContain("OLD memory");
  });

  test("reload hydration of an in-flight reroll still shows the committed body", () => {
    const { renderer, reset } = capture();
    const manager = SessionManager.inMemory("/tmp/work");
    manager.appendCustomEntry(LIVE_EXTRACTION_ENTRY_TYPE, committed());
    manager.appendCustomEntry(
      LIVE_EXTRACTION_ENTRY_TYPE,
      record({ attempt: 2, status: "running", memories: [], metrics: { requests: [request(1)] } })
    );
    reset(ctxOf(manager), "resume");
    const [entry] = customEntries(manager);
    const anchor = renderer(entry!, { ...renderHints, expanded: false }, theme)!;
    const rendered = text(anchor);
    expect(rendered).toContain("OLD memory");
    expect(rendered).toContain("attempt 2");
  });

  test("reload hydration of a failed reroll still shows the committed body", () => {
    const { renderer, reset } = capture();
    const manager = SessionManager.inMemory("/tmp/work");
    manager.appendCustomEntry(LIVE_EXTRACTION_ENTRY_TYPE, committed());
    manager.appendCustomEntry(
      LIVE_EXTRACTION_ENTRY_TYPE,
      record({ attempt: 2, status: "failed", error: "provider exploded" })
    );
    reset(ctxOf(manager), "resume");
    const [entry] = customEntries(manager);
    const rendered = text(renderer(entry!, { ...renderHints, expanded: false }, theme)!);
    expect(rendered).toContain("OLD memory");
    expect(rendered).toContain("provider exploded");
  });
});

/* ------------------------------------------------------------------ */
/* a recovery adopts nothing and says so                               */
/* ------------------------------------------------------------------ */

describe("recovery display", () => {
  const committed = (overrides: Partial<LiveDisplayRecord> = {}) =>
    completeRecord({ attempt: 1, memories: ["OLD memory"], ...overrides });

  test("a completed recovery keeps the accepted body and discloses adopting nothing", () => {
    const { renderer } = capture();
    const anchor = renderer(
      entryOf("e1", committed()),
      { ...renderHints, expanded: false },
      theme
    )!;
    expect(text(anchor)).toContain("OLD memory");
    renderer(
      entryOf(
        "e2",
        record({
          attempt: 2,
          status: "complete",
          adopted_nothing: true,
          memories: [],
          metrics: { requests: [request(1, usageOf())] },
        })
      ),
      { ...renderHints, expanded: false },
      theme
    );
    const rendered = text(anchor);
    expect(rendered).toContain("OLD memory");
    expect(rendered).toContain("adopted nothing");
    expect(rendered).toContain("attempt 2");
  });

  test("a bodyless recovery keeps the cached body as the best-effort fallback", () => {
    const merged = mergeLiveDisplayRecord(
      record({ attempt: 2, status: "complete", adopted_nothing: true, memories: [] }),
      completeRecord({ attempt: 1, memories: ["cached body"] })
    );
    expect(merged.memories).toEqual(["cached body"]);
    expect(merged.adopted_nothing).toBe(true);
  });

  test("an authoritative accepted body beats a disagreeing cached body", () => {
    const merged = mergeLiveDisplayRecord(
      record({
        attempt: 2,
        status: "complete",
        adopted_nothing: true,
        body_authoritative: true,
        memories: ["accepted fact"],
      }),
      completeRecord({ attempt: 1, memories: ["stale cached body"] })
    );
    expect(merged.memories).toEqual(["accepted fact"]);
    expect(merged.adopted_nothing).toBe(true);
  });

  test("an authoritative empty accepted body clears a stale cached body", () => {
    // The accepted attempt was readable but produced nothing: its empty set is
    // authoritative, not missing.
    const rebuilt = buildDisplayRecord({
      sessionId: "s1",
      blockId: "block-1",
      sourceAnchorEntryId: "a1",
      attempt: 2,
      status: "complete",
      adoptedNothing: true,
      result: { memories: [], changes: { created: [], updated: [], removed: [] } },
      priorMemories: [],
    });
    expect(rebuilt.body_authoritative).toBe(true);
    const merged = mergeLiveDisplayRecord(
      rebuilt,
      completeRecord({ attempt: 1, memories: ["stale cached body"] })
    );
    expect(merged.memories).toEqual([]);
    expect(merged.updated).toEqual([]);
    expect(merged.removed).toEqual([]);
  });

  test("a recovery whose accepted body could not be rebuilt omits the marker", () => {
    const rebuilt = buildDisplayRecord({
      sessionId: "s1",
      blockId: "block-1",
      sourceAnchorEntryId: "a1",
      attempt: 2,
      status: "complete",
      adoptedNothing: true,
    });
    expect(rebuilt.body_authoritative).toBeUndefined();
    const merged = mergeLiveDisplayRecord(
      rebuilt,
      completeRecord({ attempt: 1, memories: ["cached body"] })
    );
    expect(merged.memories).toEqual(["cached body"]);
  });

  test("normalization keeps the recovery disclosure and strips malformed values", () => {
    const kept = normalizeLiveDisplayRecord({
      ...record({ memories: ["fact"] }),
      adopted_nothing: true,
      body_authoritative: true,
    });
    expect(kept?.adopted_nothing).toBe(true);
    expect(kept?.body_authoritative).toBe(true);
    const stripped = normalizeLiveDisplayRecord({
      ...record({ memories: ["fact"] }),
      adopted_nothing: "yes",
      body_authoritative: "yes",
    });
    expect(stripped?.adopted_nothing).toBeUndefined();
    expect(stripped?.body_authoritative).toBeUndefined();
  });
});
