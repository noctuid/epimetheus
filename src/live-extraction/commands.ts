/**
 * Read-only `/hindsight extract-status` report for main-agent-live extraction.
 *
 * Local only: it reads the durable queue, the committed snapshot, and the
 * active-branch/session display records. It performs no health check, network
 * call, model work, or state mutation, so it stays available in degraded mode.
 */

import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { Subcommand } from "../commands/types";
import type { HindsightConfig } from "../config";
import { getRecordedExtractionMethodResult, resolveExtractionMethod } from "../extraction/method";
import { formatLocalTime } from "../extraction-usage";
import { copiedEntryIdsThrough, liveCoveredEntryIds, uncoveredOwnedEntries } from "./coverage";
import { LIVE_EXTRACTION_METHOD } from "./descriptor";
import {
  loadLiveDisplayRecords,
  readLiveDisplayRecords,
  writeLiveDisplayRecord,
} from "./display-store";
import { LIVE_EXTRACTION_ENTRY_TYPE, liveExtractionRecordsFromEntries } from "./display-types";
import { formatLiveReceiptStatus, refreshLiveReview } from "./import-publish";
import { writeExtractionPauseFlag } from "./pause";
import { getActiveLiveRuntime } from "./runtime";
import { sourceEntryIdsAfterBoundary } from "./source";
import { formatLiveExtractionStatus } from "./status";
import {
  getLiveMethodDir,
  getLiveReviewPath,
  invalidateLiveBlocks,
  type LiveBlockStatus,
  type LiveOperationMode,
  LiveStoreError,
  liveAcceptedBlockIds,
  liveBlockOwesWork,
  liveInvalidatedBlockIds,
  loadLatestLiveAttemptData,
  loadLiveQueue,
  readLiveDescriptor,
  readLiveForkBaseline,
  readLiveSourceChunk,
  readLiveStateFile,
  resolveLiveExtractionId,
  resolveLiveOperationMode,
} from "./store";
import { displayLine, displayText } from "./terminal-text";
import { summarizeLiveExtractionUsage } from "./usage";

/** `2026-11-12T00-01-07.538Z-cdbb6237` → `started 2026-11-12 00:01:07Z · id cdbb6237`. */
function formatExtractionId(extractionId: string): string {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})(\.\d+)?Z?-([0-9a-f]+)$/.exec(
    extractionId
  );
  if (!match) return extractionId;
  const [, date, hh, mm, ss, frac, id] = match;
  return `started ${formatLocalTime(`${date}T${hh}:${mm}:${ss}${frac ?? ""}Z`)} · id ${id}`;
}

function queueSnapshot(sessionId: string): string[] {
  let extractionId: string | null = null;
  try {
    extractionId = resolveLiveExtractionId(sessionId);
  } catch {
    extractionId = null;
  }
  if (!extractionId) return ["Queue: no live extraction"];
  try {
    const queue = loadLiveQueue(sessionId, extractionId);
    // Counts are queue statuses only. A soft-invalidated block is still
    // `complete` (bookkeeping on an accepted result), so it never counts as
    // failed and never gates; `extract-status` reports its count separately.
    const counts = { reserved: 0, running: 0, complete: 0, failed: 0, blocked: 0 };
    for (const block of queue.blocks) counts[block.status] += 1;
    const pending = counts.reserved + counts.running;
    const shortened = queue.blocks.filter((block) => block.shortened_context === true).length;
    const lines = [
      `Extraction: ${formatExtractionId(extractionId)}`,
      `Queue: ${pending} pending · ${counts.complete} complete · ${counts.failed} failed · ${counts.blocked} blocked`,
    ];
    if (shortened > 0) {
      lines.push(
        `Shortened context: ${shortened} block${shortened === 1 ? "" : "s"} extracted with dropped prefix context`
      );
    }
    // Surface the actionable queue error text, not just counts, so a paused
    // block can be diagnosed without reading artifacts by hand.
    for (const block of queue.blocks) {
      if ((block.status === "failed" || block.status === "blocked") && block.error) {
        lines.push(`  ${block.status}: ${block.block_id}: ${displayLine(block.error)}`);
      }
    }
    return lines;
  } catch {
    return ["Queue: unreadable (saved work is preserved)"];
  }
}

function publishingStatus(sessionId: string): string {
  try {
    if (resolveLiveExtractionId(sessionId) === null) {
      return formatLiveReceiptStatus(null);
    }
    return formatLiveReceiptStatus(readLiveStateFile(sessionId).receipt);
  } catch {
    return "unreadable (saved work is preserved)";
  }
}

function invalidatedCount(sessionId: string): number {
  try {
    return liveInvalidatedBlockIds(sessionId).length;
  } catch {
    return 0;
  }
}

/** Create the local read-only live-extraction status subcommand. */
export function createLiveExtractStatusSubcommand(config: HindsightConfig): Subcommand {
  return {
    description: "Show local live-extraction queue and usage overview (read-only, no network).",
    handler: async (_args: string, ctx: ExtensionContext) => {
      const sessionId = ctx.sessionManager.getSessionId();
      if (!sessionId) {
        ctx.ui.notify("No active session", "warning");
        return;
      }
      const branch = ctx.sessionManager.getBranch() ?? [];
      const branchRecords = liveExtractionRecordsFromEntries(branch);
      const sessionEntries = ctx.sessionManager.getEntries();
      const coverageLines: string[] = ["Coverage: unknown (source or fork boundary unusable)"];
      try {
        const eligible = new Set(
          sourceEntryIdsAfterBoundary(
            sessionEntries,
            branch.map((entry) => entry.id)
          )
        );
        const baseline = readLiveForkBaseline(sessionId)?.baseline_entry_id ?? null;
        // A fork with no recorded copy point owns nothing: the runtime blocks
        // it, so its history is unknown here, never a coverage gap.
        if (baseline === null && ctx.sessionManager.getHeader?.()?.parentSession) {
          throw new LiveStoreError("not-found", "fork copy boundary is missing");
        }
        const uncovered = uncoveredOwnedEntries({
          branch,
          eligible,
          covered: liveCoveredEntryIds(sessionId),
          copied: copiedEntryIdsThrough(sessionEntries, baseline),
        });
        if (uncovered.count === 0) {
          coverageLines[0] = "Coverage: complete";
        } else {
          coverageLines[0] =
            `Coverage: ${uncovered.count} earlier turn${uncovered.count === 1 ? "" : "s"} ` +
            "not covered — run /hindsight extract-backfill";
          for (const item of uncovered.items.slice(0, UNCOVERED_LIST_LIMIT)) {
            const entry = branch[item.index];
            if (entry) coverageLines.push(`  ${uncoveredEntryLine(entry)}`);
          }
          const rest = uncovered.items.length - UNCOVERED_LIST_LIMIT;
          if (rest > 0) coverageLines.push(`  … and ${rest} more`);
        }
      } catch {
        // An invalid boundary blocks ingestion elsewhere; say so here.
      }
      const display = readLiveDisplayRecords(sessionId);
      const usage = summarizeLiveExtractionUsage({
        branchRecords,
        sessionEntries,
        sessionId,
        loadRecords: display.records,
      });
      const report = [
        ...queueSnapshot(sessionId),
        `Publishing: ${publishingStatus(sessionId)}`,
        config.extractionPause
          ? "Paused: no extraction requests start (/hindsight extract-resume to continue)"
          : "Paused: false",
        ...coverageLines,
        `Artifacts: ${getLiveMethodDir(sessionId)}` +
          " (per-block prompts, outputs, and memories under blocks/)",
        // Unreadable saved history is unknown, never an absent/zero count.
        ...(display.problem
          ? [
              `Display history: partial/unknown — saved display records could not be read ${display.problem}; the usage below may omit saved blocks`,
            ]
          : []),
        "",
        formatLiveExtractionStatus({
          sessionId,
          usage,
          invalidatedCount: invalidatedCount(sessionId),
        }),
        "",
        `Review: ${getLiveReviewPath(sessionId)}`,
      ];
      ctx.ui.notify(displayText(report.join("\n")), "info");
    },
  };
}

/** How many uncovered entries the status names before collapsing the rest. */
const UNCOVERED_LIST_LIMIT = 5;

/** One uncovered entry as a compact, terminal-safe identification line. */
function uncoveredEntryLine(entry: SessionEntry): string {
  const message = (entry as { message?: { role?: unknown; content?: unknown } }).message;
  const role = typeof message?.role === "string" ? message.role : entry.type;
  const content = Array.isArray(message?.content) ? message.content : [];
  const text = content
    .map((block) =>
      block && typeof block === "object" ? (block as { text?: unknown }).text : undefined
    )
    .find((value): value is string => typeof value === "string" && value.length > 0);
  const when = entry.timestamp ? ` · ${formatLocalTime(entry.timestamp)}` : "";
  const snippet = text ? ` · ${displayLine(text.slice(0, 60))}` : "";
  return `${displayLine(entry.id)}${when} · ${displayLine(role)}${snippet}`;
}

/** Session id when the effective method selects main-agent-live; notifies otherwise. */
function liveSessionId(
  ctx: ExtensionContext,
  config: Pick<HindsightConfig, "defaultExtractionMethod"> = {}
): string | null {
  const sessionId = ctx.sessionManager.getSessionId();
  if (!sessionId) {
    ctx.ui.notify("No active session", "warning");
    return null;
  }
  const resolution = resolveExtractionMethod(ctx.sessionManager.getEntries(), config);
  if (resolution.status !== "resolved" || resolution.method !== LIVE_EXTRACTION_METHOD) {
    ctx.ui.notify("This session does not select main-agent-live extraction", "warning");
    return null;
  }
  return sessionId;
}

/** Retry all failed runs oldest-first; blocked runs await an actionable recovery. */
export function createLiveExtractRetrySubcommand(
  config: Pick<HindsightConfig, "defaultExtractionMethod"> = {}
): Subcommand {
  return {
    description:
      "Retry all failed main-agent-live runs, oldest first (network). " +
      "With --shortened, drop the older prefix context and retry.",
    handler: async (args: string, ctx: ExtensionContext) => {
      const sessionId = liveSessionId(ctx, config);
      if (!sessionId) return;
      const runtime = getActiveLiveRuntime();
      if (!runtime) {
        ctx.ui.notify("main-agent-live runtime is not available in this process", "error");
        return;
      }
      const shortened = args.split(/\s+/).includes("--shortened");
      if (shortened) {
        const confirmed = await ctx.ui.confirm(
          "Retry failed runs with shortened context?",
          "The run's own source stays in full, and the most recent prior runs that fit a " +
            "configured share of the model's context window are kept. Older conversation " +
            "context is dropped.\n\n" +
            "Consequences: guaranteed cache miss at full input price, and generic references " +
            "may stay unresolved because the dropped context cannot ground them.\n\n" +
            "If this keeps happening, compact earlier: extraction cost and size grow with " +
            "the uncompacted prefix."
        );
        if (!confirmed) {
          ctx.ui.notify("Shortened retry cancelled", "info");
          return;
        }
      }
      runtime.requestProcessing(sessionId, ctx, true, shortened);
      ctx.ui.notify(
        shortened
          ? "Retrying failed main-agent-live runs with shortened context, oldest first"
          : "Retrying failed main-agent-live runs, oldest first",
        "info"
      );
    },
  };
}

/** Opt-in recovery: queue the session's uncovered history as one backfill block. */
export function createLiveExtractBackfillSubcommand(
  config: Pick<HindsightConfig, "defaultExtractionMethod"> = {}
): Subcommand {
  return {
    description: "Queue this session's uncovered history for extraction as one block (network)",
    handler: async (_args: string, ctx: ExtensionContext) => {
      const sessionId = liveSessionId(ctx, config);
      if (!sessionId) return;
      const runtime = getActiveLiveRuntime();
      if (!runtime) {
        ctx.ui.notify("main-agent-live runtime is not available in this process", "error");
        return;
      }
      const confirmed = await ctx.ui.confirm(
        "Backfill uncovered history?",
        "Turns from before live extraction activated are never extracted by normal runs. " +
          "If nothing is extracted yet, the next settled run covers them in its own block " +
          "(riding that run's captured prefix); otherwise they are queued as a separate " +
          "block whose prefix is rebuilt from source (identical content, so provider cache " +
          "may still apply). Already-covered ranges are never re-extracted."
      );
      if (!confirmed) {
        ctx.ui.notify("Backfill cancelled", "info");
        return;
      }
      runtime.requestBackfill(sessionId, ctx);
    },
  };
}

/** One block row for targeting: 1-based source-order position over the queue. */
interface ExtractBlockRow {
  blockId: string;
  position: number;
  status: LiveBlockStatus;
  attempt: number;
  redoPending?: "redo" | "recovery";
  /** The operation submitting this block performs, resolved from durable state. */
  operation: LiveOperationMode;
  error?: string;
}

/** The confirmation's description of the target block and its consequences. */
function extractTargetLines(
  sessionId: string,
  block: ExtractBlockRow,
  reroll: boolean,
  invalidated: ReadonlySet<string>
): string {
  const summary = blockSummary(sessionId, block.blockId);
  return (
    `- #${block.position} ${block.blockId}: ` +
    (reroll
      ? `${summary.count} created memor${summary.count === 1 ? "y" : "ies"} — ${displayLine(summary.first)}`
      : `${block.status}${block.error ? ` — ${displayLine(block.error)}` : ""}`) +
    (summary.source ? `\n  source: ${displayLine(summary.source).slice(0, 160)}` : "") +
    (invalidated.has(block.blockId)
      ? "\n  This block is INVALIDATED; the fresh result becomes active again."
      : "")
  );
}

function extractConfirmation(
  block: ExtractBlockRow,
  reroll: boolean,
  targetLines: string
): { title: string; body: string } {
  return {
    title: reroll
      ? `Reroll block #${block.position} (${block.blockId})?`
      : `Extract block #${block.position} (${block.blockId}) now?`,
    body: reroll
      ? `${targetLines}\n\nThe block is re-extracted with the current prompt, retain mission, ` +
        "and entity labels; its committed memories are replaced and the superseded attempt " +
        "stays in artifacts. The source range and the captured request settings are unchanged."
      : `${targetLines}\n\nThis queued run is extracted now and nothing else runs: its memories ` +
        "are created and nothing existing is replaced. Every other queued run stays queued " +
        "and paused until /hindsight extract-resume. The block is extracted with the current " +
        "prompt, retain mission, and entity labels.",
  };
}

function extractBlockRows(sessionId: string): ExtractBlockRow[] {
  try {
    // One state read for the whole listing: the accepted ranges decide which
    // submissions recover an accepted commit instead of extracting.
    const accepted = liveAcceptedBlockIds(sessionId);
    return loadLiveQueue(sessionId).blocks.map((block, index) => ({
      blockId: block.block_id,
      position: index + 1,
      status: block.status,
      attempt: block.attempt,
      ...(block.redo_pending ? { redoPending: block.redo_pending } : {}),
      operation: resolveLiveOperationMode(block, accepted),
      ...(block.error ? { error: block.error } : {}),
    }));
  } catch {
    return [];
  }
}

/**
 * Run exactly one block per command, shared by `/hindsight extract-redo` and
 * `/hindsight extract-step`. The commands differ only in their default target
 * (the run that last failed — else the newest extracted block — vs the oldest
 * unextracted run); with an explicit target — block id or 1-based block
 * position — both do the same work: a block holding committed memories is
 * rerolled and replaced, a run whose commit was already accepted before a crash
 * is re-run without adopting anything, and an unextracted run is extracted
 * once. A block with earlier unextracted runs is refused: runs extract in
 * source order so dedupe and causal targets see the full picture. The confirmed
 * operation mode travels with the submission, so processing refuses a block
 * whose mode changed while the dialog was open.
 */
function createExtractOneSubcommand(
  mode: "redo" | "step",
  config: Pick<HindsightConfig, "defaultExtractionMethod"> = {}
): Subcommand {
  return {
    description:
      mode === "redo"
        ? "Reroll one main-agent-live block (network). Target: block position N or block id; " +
          "default is the run that last failed, else the newest extracted block."
        : "Extract one main-agent-live block (network). Target: block position N or block id; " +
          "default is the oldest unextracted run. Everything else stays queued and paused.",
    handler: async (args: string, ctx: ExtensionContext) => {
      const sessionId = liveSessionId(ctx, config);
      if (!sessionId) return;
      const runtime = getActiveLiveRuntime();
      if (!runtime) {
        ctx.ui.notify("main-agent-live runtime is not available in this process", "error");
        return;
      }
      const token = args.split(/\s+/).find((part) => part.length > 0 && !part.startsWith("--"));
      const blocks = extractBlockRows(sessionId);
      let target: ExtractBlockRow | undefined;
      if (token) {
        const byPosition = /^\d+$/.test(token);
        target = byPosition
          ? blocks[Number(token) - 1]
          : blocks.find((block) => block.blockId === token);
        if (!target) {
          ctx.ui.notify(
            byPosition
              ? `No block at position ${token} (${blocks.length} blocks; 1 = oldest)`
              : `Not a main-agent-live block: ${token}`,
            "warning"
          );
          return;
        }
      } else {
        // A bare redo means "the run that just failed": a terminal failure, or
        // a block that still owes a re-drive after a failed or interrupted
        // reroll. Only when none exists does the newest committed block stand in.
        // Both picks are scoped to the current branch — on a forked session the
        // newest run overall may belong to an abandoned branch, and a reroll
        // replaces that block's contribution.
        const branchEntries = ctx.sessionManager.getBranch?.() ?? [];
        const onBranch = (block: ExtractBlockRow): boolean => {
          if (branchEntries.length === 0) return true; // no branch info: never filter
          try {
            const endEntryId = readLiveDescriptor(sessionId, block.blockId).end_entry_id;
            return branchEntries.some((entry) => entry.id === endEntryId);
          } catch {
            return true; // An unreadable descriptor never hides a candidate.
          }
        };
        const branchBlocks = mode === "redo" ? blocks.filter(onBranch) : blocks;
        target =
          mode === "redo"
            ? ([...branchBlocks]
                .reverse()
                .find(
                  (block) =>
                    (block.redoPending === "redo" && block.status !== "running") ||
                    (block.status === "failed" && block.redoPending !== "recovery")
                ) ?? [...branchBlocks].reverse().find((block) => block.status === "complete"))
            : branchBlocks.find(liveBlockOwesWork);
        if (!target) {
          ctx.ui.notify(
            mode === "redo"
              ? "No failed run to redo and no extracted main-agent-live block to reroll on this branch"
              : "No unextracted main-agent-live run to extract",
            "info"
          );
          return;
        }
      }
      const chosen = target;
      const earlier = blocks.filter(
        (block) => block.position < chosen.position && liveBlockOwesWork(block)
      );
      if (earlier.length > 0) {
        ctx.ui.notify(
          `Block #${chosen.position} cannot run: ${earlier.length} earlier run(s) are still ` +
            `unextracted (#${earlier.map((block) => block.position).join(", #")}); ` +
            "extract them first with /hindsight extract-step.",
          "warning"
        );
        return;
      }
      const reroll = chosen.operation === "reroll";
      const invalidated = new Set(liveInvalidatedBlockIds(sessionId));
      const targetLines = extractTargetLines(sessionId, chosen, reroll, invalidated);
      const prompt = extractConfirmation(chosen, reroll, targetLines);
      const confirmed = await ctx.ui.confirm(prompt.title, prompt.body);
      if (!confirmed) {
        ctx.ui.notify("Extract cancelled", "info");
        return;
      }
      // The confirmation binds the operation, but a background attempt can
      // finish while the dialog is open. Re-read the block and never submit an
      // operation whose mode (extract vs reroll/replace) changed underneath it.
      const current = extractBlockRows(sessionId).find((block) => block.blockId === chosen.blockId);
      if (!current) {
        ctx.ui.notify(
          `Block ${chosen.blockId} is no longer in the live queue; nothing was run`,
          "warning"
        );
        return;
      }
      const currentReroll = current.operation === "reroll";
      if (current.operation !== chosen.operation) {
        if (mode === "step") {
          // extract-step promises that nothing existing is replaced, so abort
          // instead of reconfirming: replacing a freshly committed result needs
          // an explicit extract-redo, not a dialog opened for an extract-only run.
          ctx.ui.notify(
            `Block #${chosen.position} changed while you were confirming (now ${current.status}); ` +
              "nothing was replaced. Re-run " +
              (currentReroll ? "/hindsight extract-redo" : "/hindsight extract-step") +
              " to review its current state.",
            "warning"
          );
          return;
        }
        // extract-redo already agreed to a replacement, so reconfirm with the
        // state the block is now in rather than silently applying either class.
        const currentPrompt = extractConfirmation(
          current,
          currentReroll,
          extractTargetLines(sessionId, current, currentReroll, invalidated)
        );
        const reconfirmed = await ctx.ui.confirm(
          `Block #${chosen.position} changed while confirming — ` +
            (currentReroll ? "reroll it?" : "extract it?"),
          `This block was ${chosen.status} when you confirmed but is now ${current.status}; ` +
            `nothing has been replaced yet.\n\n${currentPrompt.body}`
        );
        if (!reconfirmed) {
          ctx.ui.notify("Extract cancelled", "info");
          return;
        }
      }
      // Carry the confirmed mode (and the attempt it was confirmed on) to
      // processing so a race after this re-read is refused instead of silently
      // turning an extract into a replacement or the reverse.
      runtime.requestExtractOne(sessionId, ctx, chosen.blockId, {
        mode: current.operation,
        attempt: current.attempt,
      });
    },
  };
}

/** Reroll one block at a time; the newest extracted block by default. */
export function createLiveExtractRedoSubcommand(
  config: Pick<HindsightConfig, "defaultExtractionMethod"> = {}
): Subcommand {
  return createExtractOneSubcommand("redo", config);
}

/**
 * Extract one queued run at a time while the rest stays paused; the oldest
 * unextracted run by default.
 */
export function createLiveExtractStepSubcommand(
  config: Pick<HindsightConfig, "defaultExtractionMethod"> = {}
): Subcommand {
  return createExtractOneSubcommand("step", config);
}

/**
 * Repaint invalidated blocks: durable display copies always, and the visible
 * UI only for the session in front of the user (a late result must never
 * append into a different session's history).
 */
function republishInvalidatedBlocks(
  sessionId: string,
  blockIds: readonly string[],
  pi: Pick<ExtensionAPI, "appendEntry">,
  currentSessionId: string | null,
  now: string
): void {
  const records = loadLiveDisplayRecords(sessionId);
  for (const blockId of blockIds) {
    const record = records.find((candidate) => candidate.block_id === blockId);
    if (!record) continue;
    const next = {
      ...record,
      invalidated: true,
      invalidated_at: now,
      updated_at: now,
    };
    writeLiveDisplayRecord(sessionId, next);
    if (sessionId === currentSessionId) {
      try {
        pi.appendEntry(LIVE_EXTRACTION_ENTRY_TYPE, next);
      } catch {
        // The durable mark is what matters; a disposed UI need not repaint.
      }
    }
  }
  try {
    refreshLiveReview(sessionId, "invalidated");
  } catch {
    // Review regeneration is best effort.
  }
}

/** Pause starting new extraction requests; the in-flight request finishes. */
export function createLiveExtractPauseSubcommand(config: HindsightConfig): Subcommand {
  return {
    description: "Pause starting new main-agent-live extraction requests (no network)",
    handler: async (_args: string, ctx: ExtensionContext) => {
      config.extractionPause = true;
      writeExtractionPauseFlag(true);
      ctx.ui.notify(
        "Live extraction paused: the in-flight request finishes and queued work is preserved.",
        "info"
      );
    },
  };
}

/** Resume extraction requests in source order. */
export function createLiveExtractResumeSubcommand(config: HindsightConfig): Subcommand {
  return {
    description:
      "Resume main-agent-live extraction requests in source order and drain queued work (network)",
    handler: async (_args: string, ctx: ExtensionContext) => {
      config.extractionPause = false;
      writeExtractionPauseFlag(false);
      ctx.ui.notify("Live extraction resumed", "info");
      const sessionId = ctx.sessionManager.getSessionId();
      const runtime = getActiveLiveRuntime();
      const recorded = getRecordedExtractionMethodResult(ctx.sessionManager.getEntries());
      if (
        sessionId &&
        runtime &&
        recorded.status === "valid" &&
        recorded.method === LIVE_EXTRACTION_METHOD
      ) {
        runtime.requestProcessing(sessionId, ctx, false);
      }
    },
  };
}

interface InvalidationCandidate {
  blockId: string;
  endEntryId: string;
  memoryCount: number;
  firstMemory: string;
  sourceExcerpt: string;
}

function isDescendantOf(
  endEntryId: string,
  boundaryId: string,
  byId: ReadonlyMap<string, { id: string; parentId: string | null }>
): boolean {
  let current = byId.get(endEntryId);
  while (current) {
    if (current.id === boundaryId) return true;
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  return false;
}

function blockSummary(
  sessionId: string,
  blockId: string
): { count: number; first: string; source: string } {
  let count = 0;
  let first = "(no new memories)";
  let source = "";
  try {
    const data = loadLatestLiveAttemptData(sessionId, blockId);
    if (data) {
      const created = new Set(
        data.result.changes.created.map((ref) => `${ref.chunk_id}\u0000${ref.memory_id}`)
      );
      const memories = data.result.memories.filter((memory) =>
        created.has(`${memory.ref.chunk_id}\u0000${memory.ref.memory_id}`)
      );
      count = memories.length;
      first = memories[0]?.what ?? first;
    }
  } catch {
    // The confirm list still names the block by id when its artifacts are unreadable.
  }
  try {
    const chunk = readLiveSourceChunk(sessionId, blockId);
    const userEntry = chunk.content.find((entry) => (entry as { kind?: string }).kind === "user") as
      | { text?: string }
      | undefined;
    source = userEntry?.text ?? "";
  } catch {
    // Source excerpt is optional context for the confirm list.
  }
  return { count, first, source };
}

/**
 * The entry just below `boundaryId` on the path to `endEntryId`, or null when
 * the end is not a descendant. This identifies which abandoned lineage a block
 * belongs to.
 */
function lineageChildOf(
  endEntryId: string,
  boundaryId: string,
  byId: ReadonlyMap<string, { id: string; parentId: string | null }>
): string | null {
  let current = byId.get(endEntryId);
  let child: string | null = null;
  while (current) {
    if (current.id === boundaryId) return child;
    child = current.id;
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  return null;
}

function invalidationCandidates(
  sessionId: string,
  ctx: ExtensionContext
): { boundary: string | null; candidates: InvalidationCandidate[] } {
  const state = readLiveStateFile(sessionId);
  const boundary = ctx.sessionManager.getLeafId();
  if (!boundary) return { boundary, candidates: [] };
  const entries = ctx.sessionManager.getEntries();
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const indexById = new Map(entries.map((entry, index) => [entry.id, index]));
  const branch = ctx.sessionManager.getBranch() ?? [];
  const branchIds = new Set(branch.map((entry) => entry.id));
  const already = new Set(state.invalidated_blocks.map((block) => block.block_id));
  const lineageRanges: Array<{
    range: (typeof state.extracted_ranges)[number];
    lineage: string;
    endIndex: number;
  }> = [];
  for (const range of state.extracted_ranges) {
    if (range.end_entry_id === boundary) continue;
    if (branchIds.has(range.end_entry_id)) continue;
    if (!isDescendantOf(range.end_entry_id, boundary, byId)) continue;
    const lineage = lineageChildOf(range.end_entry_id, boundary, byId);
    if (!lineage) continue;
    lineageRanges.push({ range, lineage, endIndex: indexById.get(range.end_entry_id) ?? -1 });
  }
  if (lineageRanges.length === 0) return { boundary, candidates: [] };
  // The just-abandoned branch is the most recently appended lineage after the
  // boundary. Older abandoned sibling lineages stay untouched, and an already
  // invalidated block never redirects selection to an older lineage.
  const latest = lineageRanges.reduce((best, candidate) =>
    candidate.endIndex > best.endIndex ? candidate : best
  );
  const candidates: InvalidationCandidate[] = [];
  for (const { range, lineage } of lineageRanges) {
    if (lineage !== latest.lineage) continue;
    if (already.has(range.block_id)) continue;
    const summary = blockSummary(sessionId, range.block_id);
    candidates.push({
      blockId: range.block_id,
      endEntryId: range.end_entry_id,
      memoryCount: summary.count,
      firstMemory: summary.first,
      sourceExcerpt: summary.source,
    });
  }
  return { boundary, candidates };
}

/**
 * Cursor-form bulk invalidation: after `/tree`-back, the current position is
 * the boundary and every committed block on the abandoned lineage after it is
 * soft-invalidated. Nothing is deleted; import exclusion applies next flush.
 */
export function createLiveExtractInvalidateAfterSubcommand(
  pi: Pick<ExtensionAPI, "appendEntry">,
  config: Pick<HindsightConfig, "defaultExtractionMethod"> = {}
): Subcommand {
  return {
    description:
      "Invalidate memory blocks on the abandoned lineage after the current position (no network)",
    handler: async (_args: string, ctx: ExtensionContext) => {
      const sessionId = liveSessionId(ctx, config);
      if (!sessionId) return;
      let selection: ReturnType<typeof invalidationCandidates>;
      try {
        selection = invalidationCandidates(sessionId, ctx);
      } catch (error) {
        ctx.ui.notify(
          `Cannot read live extraction state: ${error instanceof Error ? error.message : String(error)}`,
          "error"
        );
        return;
      }
      if (!selection.boundary) {
        ctx.ui.notify("No current session position to use as the invalidation boundary", "warning");
        return;
      }
      if (selection.candidates.length === 0) {
        ctx.ui.notify(
          "No committed memory blocks after the current position to invalidate",
          "info"
        );
        return;
      }
      const lines = [
        "The current position is the boundary. These committed blocks on the abandoned lineage after it will be marked INVALIDATED (soft; nothing is deleted):",
        "",
        ...selection.candidates.map(
          (candidate) =>
            `- ${candidate.blockId} (end ${candidate.endEntryId}): ${candidate.memoryCount} created ` +
            `memor${candidate.memoryCount === 1 ? "y" : "ies"} — ${displayLine(candidate.firstMemory)}` +
            (candidate.sourceExcerpt
              ? `\n  source: ${displayLine(candidate.sourceExcerpt).slice(0, 160)}`
              : "")
        ),
      ];
      const confirmed = await ctx.ui.confirm(
        "Invalidate memory blocks after this position?",
        lines.join("\n")
      );
      if (!confirmed) {
        ctx.ui.notify("Invalidation cancelled", "info");
        return;
      }
      let result: ReturnType<typeof invalidateLiveBlocks>;
      try {
        result = invalidateLiveBlocks(
          sessionId,
          selection.candidates.map((candidate) => candidate.blockId),
          { reason: "invalidate-after" }
        );
      } catch (error) {
        ctx.ui.notify(
          `Invalidation failed: ${error instanceof Error ? error.message : String(error)}`,
          "error"
        );
        return;
      }
      republishInvalidatedBlocks(
        sessionId,
        result.invalidated,
        pi,
        ctx.sessionManager.getSessionId() ?? null,
        new Date().toISOString()
      );
      ctx.ui.notify(
        `Invalidated ${result.invalidated.length} memory block(s); they stay visible and are excluded from the next import. Nothing was deleted.`,
        "info"
      );
    },
  };
}
