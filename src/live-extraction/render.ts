/**
 * Live extraction — model-invisible, dynamic-anchor transcript rendering.
 *
 * The parent reserves a pending custom entry synchronously at `agent_settled`,
 * then appends updates under the same `block_id`. Native entry components are
 * rebuilt for the entry they were created with, so the first native entry for an
 * block keeps a dynamic component that reads the latest record while later
 * entries render as `undefined` (hidden). Per-session maps track the latest
 * record per block and the earliest native entry id, so rebuilding an old anchor
 * can never roll the displayed data backward or add a duplicate block.
 *
 * Records are reconstructed on session start, tree navigation, and compaction
 * from the active branch plus terminal updates that physically follow the active
 * leaf in the same session. Tree navigation does not discard extraction output.
 * An optional `loadRecords` callback hydrates terminal records persisted only on
 * local disk.
 *
 * Public extension/renderer APIs only; no monkeypatching.
 */

import { existsSync } from "node:fs";
import type {
  CustomEntry,
  EntryRenderOptions,
  ExtensionAPI,
  ExtensionContext,
  SessionEntry,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { Box, type Component, Text, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import {
  isNeverStartedLiveRecord,
  LIVE_EXTRACTION_ENTRY_TYPE,
  type LiveDisplayRecord,
  mergeLiveDisplayRecord,
  normalizeLiveDisplayRecord,
} from "./display-types";
import { formatLiveExtractionStats } from "./stats-format";
import {
  getLiveAttemptReportPath,
  getLiveLegacyAttemptReportPath,
  getLiveReviewPath,
  liveBlockPosition,
} from "./store";
import { displayLine, displayText } from "./terminal-text";
import { formatCacheSummary } from "./usage";

/** Collapsed preview length; expansion reveals the complete memory text. */
const PREVIEW_LINES = 5;

/**
 * Expansion hint from the host's injected keybinding helpers. An imported
 * `keyHint` may resolve an extension-owned pi-coding-agent that cannot see the
 * host's keybindings, so the render options are the only reliable source.
 */
function expandHint(keyHint: EntryRenderOptions["keyHint"]): string {
  try {
    return keyHint("app.tools.expand", "to expand");
  } catch {
    return "to expand";
  }
}

function lastStopReason(record: Pick<LiveDisplayRecord, "metrics">): string | undefined {
  const requests = record.metrics?.requests ?? [];
  for (let index = requests.length - 1; index >= 0; index -= 1) {
    const reason = requests[index]?.stopReason;
    if (reason) return reason;
  }
  return undefined;
}

/** Diagnostics lines rendered above the memory text. */
function liveExtractionDetails(
  record: LiveDisplayRecord
): Array<{ text: string; warning?: boolean }> {
  const lines: Array<{ text: string; warning?: boolean }> = [];
  if (record.invalidated) {
    lines.push({ text: "INVALIDATED — excluded from imports (nothing deleted)" });
  }
  // A recovery run spent tokens and produced records, but adopted none of them:
  // say so instead of presenting the kept accepted body as this run's work.
  if (record.adopted_nothing) {
    lines.push({
      text: "Recovery run completed and adopted nothing — the accepted result was kept",
    });
  }
  if (record.status === "failed") {
    lines.push({ text: `Extraction failed: ${record.error ?? "unknown error"}` });
  } else if (record.status === "blocked") {
    lines.push({ text: `Extraction blocked: ${record.error ?? "waiting for retry"}` });
  } else if (record.status === "queued") {
    lines.push({ text: "Extraction queued" });
  } else if (record.status === "running") {
    lines.push({ text: "Extraction running" });
  }
  const created = record.memories.length;
  const updated = record.updated.length;
  const removed = record.removed.length;
  // Always state the tally on a finished run, so the count is never ambiguous.
  if (record.status === "complete") {
    lines.push({
      text: `${created} memor${created === 1 ? "y" : "ies"} created · ${updated} updated · ${removed} removed`,
    });
  }
  const stats = formatLiveExtractionStats(record);
  if (stats.length > 0) for (const line of stats) lines.push({ text: line });
  else if (record.status === "complete") lines.push({ text: "Extraction complete" });
  // The cache line sits with the stats; links and metadata come after.
  if (!isNeverStartedLiveRecord(record)) lines.push({ text: formatCacheSummary(record.metrics) });
  try {
    lines.push({ text: `Review: ${getLiveReviewPath(record.session_id)}` });
    // Link the transcript only when it exists: blocks extracted before attempt
    // transcripts were recorded have none to show. Per-attempt transcripts are
    // never overwritten; the legacy block-level file covers older artifacts.
    const attemptPath = getLiveAttemptReportPath(
      record.session_id,
      record.block_id,
      record.attempt
    );
    const legacyPath = getLiveLegacyAttemptReportPath(record.session_id, record.block_id);
    const transcript = existsSync(attemptPath)
      ? attemptPath
      : existsSync(legacyPath)
        ? legacyPath
        : undefined;
    if (transcript) lines.push({ text: `Attempt: ${transcript}` });
  } catch {
    // An unsafe session id has no local review file to point at.
  }

  const metadata: string[] = [];
  if (record.attempt > 1) metadata.push(`attempt ${record.attempt}`);
  const stopReason = lastStopReason(record);
  if (stopReason && (record.status === "failed" || record.status === "blocked")) {
    metadata.push(`stopped: ${stopReason}`);
  }
  if (metadata.length > 0) lines.push({ text: metadata.join(" · ") });
  return lines;
}

/**
 * One body row: a styled prefix, its visible width (the hanging indent used
 * when the row wraps), and styled content. Input is sanitized display text;
 * the colors come from the theme, never from the record.
 */
interface MemoryRow {
  prefix: string;
  hang: number;
  content: string;
}

/** Field labels stored before the `why` → `significance` rename render renamed. */
const LEGACY_FIELD_LABELS: Readonly<Record<string, string>> = { why: "significance" };

function factRow(line: string, theme: Theme): MemoryRow {
  const match = /^\[([a-z]+)\]\s*([\s\S]*)$/.exec(line);
  const content = match
    ? `${theme.italic(theme.fg("accent", `[${match[1] as string}]`))} ${theme.bold(
        theme.fg("accent", match[2] ?? "")
      )}`
    : theme.bold(theme.fg("accent", line));
  return { prefix: theme.fg("dim", "• "), hang: 2, content };
}

function fieldRow(line: string, theme: Theme): MemoryRow {
  const match = /^([a-z_]+):\s*([\s\S]*)$/.exec(line);
  if (!match) return { prefix: "  ", hang: 2, content: theme.fg("text", line) };
  const rawLabel = match[1] as string;
  // Own keys only: a memory line like `constructor: factory` is literal text,
  // not an inherited property of the alias dictionary.
  const label = Object.hasOwn(LEGACY_FIELD_LABELS, rawLabel)
    ? (LEGACY_FIELD_LABELS[rawLabel] as string)
    : rawLabel;
  const value = match[2] ?? "";
  if (label === "was") {
    return { prefix: "  ", hang: 2, content: theme.fg("dim", `${label}: ${value}`) };
  }
  return {
    prefix: `  ${theme.fg("accent", `${label}:`)} `,
    hang: label.length + 4,
    content: theme.fg("text", value),
  };
}

/** Body rows: recorded memories followed by updates and removals. */
function memoryRows(record: LiveDisplayRecord, theme: Theme): MemoryRow[] {
  const rows: MemoryRow[] = [];
  if (record.invalidated) {
    rows.push({
      prefix: "",
      hang: 0,
      content: theme.bold(theme.fg("error", "INVALIDATED — excluded from import")),
    });
  }
  const spacer = (): MemoryRow => ({ prefix: "", hang: 0, content: "" });
  const entries = (list: readonly string[], heading?: string): void => {
    if (heading !== undefined && list.length > 0) {
      if (rows.length > 0) rows.push(spacer());
      rows.push({ prefix: "", hang: 0, content: theme.bold(theme.fg("muted", heading)) });
    }
    for (const entry of list) {
      // One blank line between memories keeps them scannable.
      if (rows.length > 0) rows.push(spacer());
      const lines = displayText(entry)
        .split("\n")
        .filter((line) => line.trim().length > 0);
      for (const [index, line] of lines.entries()) {
        rows.push(index === 0 ? factRow(line, theme) : fieldRow(line, theme));
      }
    }
  };
  entries(record.memories);
  entries(record.updated, "Updates");
  entries(record.removed, "Removals");
  return rows;
}

/**
 * Wrap each row at the width left of its hanging indent, so a wrapped field
 * line indents further than its field and a wrapped bullet aligns under its
 * fact text.
 */
function renderMemoryRows(rows: readonly MemoryRow[], width: number): string[] {
  const lines: string[] = [];
  for (const row of rows) {
    if (row.content.length === 0) {
      lines.push("");
      continue;
    }
    if (row.hang >= width) {
      // Extremely narrow terminal: no room for a hanging indent, so wrap the
      // prefix and content together.
      for (const line of wrapTextWithAnsi(row.prefix + row.content, Math.max(1, width))) {
        lines.push(line);
      }
      continue;
    }
    const wrapped = wrapTextWithAnsi(row.content, width - row.hang);
    for (const [index, line] of wrapped.entries()) {
      lines.push(index === 0 ? row.prefix + line : " ".repeat(row.hang) + line);
    }
  }
  return lines;
}

/** The block's target number (`#N`) when its queue position is known. */
function blockPositionLabel(sessionId: string, blockId: string): string {
  try {
    const position = liveBlockPosition(sessionId, blockId);
    return position === null ? "" : ` #${position}`;
  } catch {
    return "";
  }
}

function recordBg(record: LiveDisplayRecord): "toolErrorBg" | "toolPendingBg" | "toolSuccessBg" {
  if (record.invalidated) return "toolErrorBg";
  if (record.status === "failed" || record.status === "blocked") return "toolErrorBg";
  if (record.status === "complete") return "toolSuccessBg";
  return "toolPendingBg";
}

/**
 * Build the Wake-style block: diagnostics above a bounded safe preview of the
 * extracted memories, with the complete text revealed by expansion.
 */
function buildLiveExtractionBox(
  record: LiveDisplayRecord,
  expanded: boolean,
  theme: Theme,
  paused: boolean,
  keyHint: EntryRenderOptions["keyHint"]
): Box {
  const box = new Box(1, 1, (value) => theme.bg(recordBg(record), value));
  box.addChild(
    new Text(
      theme.bold(
        theme.fg(
          "toolTitle",
          `🧠 Hindsight live extraction${blockPositionLabel(record.session_id, record.block_id)}` +
            (record.invalidated ? " (INVALIDATED)" : "")
        )
      ),
      0,
      0
    )
  );
  for (const line of liveExtractionDetails(record)) {
    box.addChild(
      new Text(theme.fg(line.warning ? "warning" : "dim", displayLine(line.text)), 0, 0)
    );
  }
  const active = record.status === "queued" || record.status === "running";
  // The paused hint explains why nothing moves; it must not contradict an
  // exempt reroll that is actually running right now.
  const waiting = paused && record.status === "queued";
  if (waiting) {
    box.addChild(
      new Text(
        theme.fg("dim", displayLine("Extraction paused — /hindsight extract-resume to continue")),
        0,
        0
      )
    );
  }
  const rows = memoryRows(record, theme);
  if (rows.length > 0) {
    box.addChild({
      render(width) {
        const lines = renderMemoryRows(rows, width);
        if (expanded || lines.length <= PREVIEW_LINES) return lines;
        const hint = new Text(
          theme.fg(
            "muted",
            `  ... (${lines.length - PREVIEW_LINES} more lines, ${expandHint(keyHint)})`
          ),
          0,
          0
        );
        return [...lines.slice(0, PREVIEW_LINES), ...hint.render(width)];
      },
      invalidate: () => {},
    });
  } else if (active && !waiting) {
    box.addChild(new Text(theme.fg("dim", "  extracting memories…"), 0, 0));
  }
  return box;
}

/**
 * Dynamic anchor component: reads the latest record each render and rebuilds the
 * underlying box only when that record changes. `fallback` keeps the anchor's
 * own persisted record visible if the shared map is reset before reconstruction
 * repopulates it.
 */
class LiveExtractionEntryComponent implements Component {
  private box: Box | undefined;
  private record: LiveDisplayRecord | undefined;
  private paused: boolean | undefined;

  constructor(
    private readonly fallback: LiveDisplayRecord,
    private readonly expanded: boolean,
    private readonly theme: Theme,
    private readonly read: () => LiveDisplayRecord | undefined,
    private readonly isPaused: () => boolean,
    private readonly keyHint: EntryRenderOptions["keyHint"]
  ) {}

  render(width: number): string[] {
    const record = this.read() ?? this.fallback;
    const paused = this.isPaused();
    if (!this.box || record !== this.record || paused !== this.paused) {
      this.record = record;
      this.paused = paused;
      this.box = buildLiveExtractionBox(record, this.expanded, this.theme, paused, this.keyHint);
    }
    return [...this.box.render(width)];
  }

  invalidate(): void {
    this.box = undefined;
    this.record = undefined;
    this.paused = undefined;
  }
}

/* ------------------------------------------------------------------ */
/* renderer-owned per-session state                                    */
/* ------------------------------------------------------------------ */

interface Observed {
  /** Whether this entry owns the visible block (earliest native entry for its block). */
  anchor: boolean;
  record: LiveDisplayRecord;
}

function isOurEntry(entry: SessionEntry): entry is CustomEntry<LiveDisplayRecord> {
  return entry.type === "custom" && entry.customType === LIVE_EXTRACTION_ENTRY_TYPE;
}

interface ResetOptions {
  preserveAnchors?: boolean;
  preserveLatest?: boolean;
}

/**
 * Per-session anchor/latest tracking. The first native entry seen for an block
 * becomes its anchor; later entries update the latest record but stay hidden.
 * Rebuilding a known entry never rewrites the latest record, so expansion or a
 * theme change cannot revert a completed block to its pending data.
 */
class LiveExtractionRenderState {
  private readonly latest = new Map<string, LiveDisplayRecord>();
  private readonly anchor = new Map<string, string>();
  private readonly seen = new Set<string>();
  private sessionId: string | null | undefined;

  constructor(
    private readonly loadRecords?: (ctx: ExtensionContext) => readonly LiveDisplayRecord[]
  ) {}

  observe(entry: CustomEntry<LiveDisplayRecord>): Observed | undefined {
    const record = normalizeLiveDisplayRecord(entry.data);
    if (!record) return undefined;
    const id = record.block_id;
    if (!this.anchor.has(id)) this.anchor.set(id, entry.id);
    if (!this.seen.has(entry.id)) {
      this.seen.add(entry.id);
      this.mergeLatest(record);
    } else if (!this.latest.has(id)) {
      this.mergeLatest(record);
    }
    return { anchor: this.anchor.get(id) === entry.id, record };
  }

  getLatest(id: string): LiveDisplayRecord | undefined {
    return this.latest.get(id);
  }

  private mergeLatest(record: LiveDisplayRecord): void {
    const existing = this.latest.get(record.block_id);
    const merged = mergeLiveDisplayRecord(record, existing);
    if (merged !== existing) this.latest.set(record.block_id, merged);
  }

  /** Merge a stored record; no live-only state survives hydration. */
  private hydrate(record: LiveDisplayRecord): void {
    this.mergeLatest(record);
  }

  reset(ctx: ExtensionContext, options: ResetOptions = {}): void {
    let { preserveAnchors = false, preserveLatest = false } = options;
    // A different physical session must never inherit another session's anchors
    // or hydrated completions, even on a reload/resume-style reset.
    const currentSessionId = ctx.sessionManager.getSessionId();
    if (
      typeof this.sessionId === "string" &&
      typeof currentSessionId === "string" &&
      currentSessionId !== this.sessionId
    ) {
      preserveAnchors = false;
      preserveLatest = false;
    }
    if (typeof currentSessionId === "string") this.sessionId = currentSessionId;
    if (!preserveLatest) this.latest.clear();
    if (!preserveAnchors) this.anchor.clear();
    this.seen.clear();

    const manager = ctx.sessionManager;
    const allEntries = manager.getEntries();
    const branch = manager.getBranch() ?? [];
    // Anchors are only displayable while their native entry is in the render
    // set. Compaction can retain pre-compaction ancestors on the branch but
    // stop rendering them, so liveness must come from buildContextEntries().
    const renderEntries =
      typeof manager.buildContextEntries === "function" ? manager.buildContextEntries() : branch;
    const renderedIds = new Set(renderEntries.map((entry) => entry.id));
    for (const [blockId, entryId] of this.anchor) {
      if (!renderedIds.has(entryId)) this.anchor.delete(blockId);
    }

    // Mark every persisted update as already replayed so reconstruction cannot
    // roll a completed block back to an older pending record.
    for (const entry of allEntries) {
      if (isOurEntry(entry)) this.seen.add(entry.id);
    }
    // Active-branch records seed visibility first.
    for (const entry of branch) {
      if (!isOurEntry(entry)) continue;
      const record = normalizeLiveDisplayRecord(entry.data);
      if (record) this.hydrate(record);
    }
    // Terminal updates may physically follow the active leaf but still belong to
    // this same physical session; recover them without discarding branch output.
    for (const entry of allEntries) {
      if (!isOurEntry(entry)) continue;
      const record = normalizeLiveDisplayRecord(entry.data);
      if (record) this.hydrate(record);
    }
    // Records persisted only on local disk (no native entry) hydrate by block id.
    for (const record of this.loadRecords?.(ctx) ?? []) {
      const normalized = normalizeLiveDisplayRecord(record);
      if (normalized) this.hydrate(normalized);
    }
  }
}

/* ------------------------------------------------------------------ */
/* registration                                                        */
/* ------------------------------------------------------------------ */

/** Options for {@link registerLiveExtractionRenderers}. */
export interface RegisterLiveExtractionRenderersOptions {
  /**
   * Optional hydration source for terminal records persisted only on local disk
   * (not as native session entries). Called on session start/tree/compact.
   */
  loadRecords?: (ctx: ExtensionContext) => readonly LiveDisplayRecord[];
  /** Whether extraction requests are currently paused (shown on active blocks). */
  isPaused?: () => boolean;
}

/**
 * Register the model-invisible live-extraction entry renderer and its
 * hydration handlers. Safe to call on Pi without entry-renderer support: the
 * function returns without registering anything.
 */
export function registerLiveExtractionRenderers(
  pi: ExtensionAPI,
  options: RegisterLiveExtractionRenderersOptions = {}
): void {
  if (typeof pi.registerEntryRenderer !== "function") return;

  const state = new LiveExtractionRenderState(options.loadRecords);
  const isPaused = options.isPaused ?? (() => false);
  pi.registerEntryRenderer<LiveDisplayRecord>(
    LIVE_EXTRACTION_ENTRY_TYPE,
    (entry, renderOptions, theme) => {
      const observed = state.observe(entry);
      if (!observed?.anchor) return undefined;
      const { record } = observed;
      const component = new LiveExtractionEntryComponent(
        record,
        renderOptions.expanded,
        theme,
        () => state.getLatest(record.block_id),
        isPaused,
        renderOptions.keyHint
      );
      return component;
    }
  );

  // Reload/resume rebuild the transcript before session_start on a fresh
  // extension instance. Hydrate dynamic blocks without losing anchors already
  // claimed during that rebuild. A brand-new startup starts clean.
  pi.on("session_start", (event, ctx) => {
    state.reset(ctx, {
      preserveAnchors: event.reason !== "startup",
      preserveLatest: event.reason !== "startup",
    });
  });
  pi.on("session_tree", (_event, ctx) => {
    state.reset(ctx, { preserveAnchors: true, preserveLatest: true });
  });
  pi.on("session_compact", (_event, ctx) => {
    state.reset(ctx, { preserveAnchors: true, preserveLatest: true });
  });
}
