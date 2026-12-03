/**
 * Live import publishing: build the replacement archive, keep the human review
 * artifact current, and submit the lazy completion-barrier import.
 *
 * Nothing here extracts. The archive is the session's complete live document,
 * rebuilt from committed state; submission is gated on a drained queue, an
 * owned claim, and a resolved previous operation receipt. Pending markers are
 * claimed and cleared only by the same accepted import that covered them.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { HindsightClientWrapper } from "../client";
import type { HindsightConfig } from "../config";
import { expandSessionObservationScopes } from "../config";
import { buildDocumentTags, type parseSessionFile, type SessionEntry } from "../document";
import { hashTransferArchive, serializeTransferArchive } from "../extraction/archive";
import type { EntityLabelGroup } from "../extraction/labels";
import { normalizeEntityLabels } from "../extraction/labels";
import type { ExtractionClaim } from "../extraction/store";
import {
  acquireClaim,
  atomicWriteFileSync,
  createExtractionId,
  releaseClaim,
} from "../extraction/store";
import { resolveParsedSessionMetadata } from "../parsed-store";
import {
  claimCoveredPendingFlags,
  completeClaim,
  getPendingMarkerIdsCreatedBefore,
  restoreClaim,
} from "../queue";
import { buildLiveTransferArchive } from "./archive";
import type { LiveDisplayRecord } from "./display-types";
import { assertLiveSourceReady, liveBankIdentity } from "./guards";
import { formatLiveRef } from "./memory-model";
import { formatLiveReview } from "./review";
import {
  getLiveImportZipPath,
  getLiveReviewPath,
  type LiveArchiveReceipt,
  type LiveExtractionState,
  type LiveRunSnapshot,
  liveBlockOwesWork,
  liveInvalidatedMemoryRefs,
  loadLiveQueue,
  loadLiveUsageReport,
  logLiveExtraction,
  markLiveBlockReady,
  readLivePendingBlocks,
  readLiveSnapshot,
  readLiveStateFile,
  resolveLiveExtractionId,
  setLiveCoveredMarkerIds,
  updateLiveArchiveReceipt,
} from "./store";
import type { LiveMemory, LiveMemoryRef } from "./types";

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Inputs for the complete replacement archive assembled at import time. */
export interface AssembleLiveImportArchiveOptions {
  sessionId: string;
  snapshot: LiveRunSnapshot;
  config: HindsightConfig;
  header: ReturnType<typeof parseSessionFile>["header"];
  entries: SessionEntry[];
  labelGroups: readonly EntityLabelGroup[];
  projectName: string;
  /** Memories excluded by block invalidation; their causal links are dropped. */
  invalidatedRefs?: readonly LiveMemoryRef[];
}

/**
 * Drop invalidated memories and every causal link that targets one. The links
 * are returned so review/logs can record the explicit repair.
 */
export function prepareLiveImportMemories(
  memories: readonly LiveMemory[],
  invalidatedRefs: readonly LiveMemoryRef[]
): { memories: LiveMemory[]; droppedCausalLinks: string[] } {
  if (invalidatedRefs.length === 0) return { memories: [...memories], droppedCausalLinks: [] };
  const excluded = new Set(invalidatedRefs.map((ref) => `${ref.chunk_id}\u0000${ref.memory_id}`));
  const droppedCausalLinks: string[] = [];
  const kept: LiveMemory[] = [];
  for (const memory of memories) {
    if (excluded.has(`${memory.ref.chunk_id}\u0000${memory.ref.memory_id}`)) continue;
    const causal = memory.causal_relations.filter((relation) => {
      const target = relation.target_memory_ref;
      const excludedTarget = excluded.has(`${target.chunk_id}\u0000${target.memory_id}`);
      if (excludedTarget) {
        droppedCausalLinks.push(
          `${formatLiveRef(memory.ref)} -> ${formatLiveRef(target)} (invalidated target)`
        );
      }
      return !excludedTarget;
    });
    kept.push(
      causal.length === memory.causal_relations.length
        ? memory
        : { ...memory, causal_relations: causal }
    );
  }
  return { memories: kept, droppedCausalLinks };
}

/**
 * Build the complete replacement archive from committed runs. Pure with respect
 * to disk: the import flow owns writing `import.zip`.
 */
export function assembleLiveImportArchive(options: AssembleLiveImportArchiveOptions): {
  bytes: Uint8Array;
  archiveHash: string;
  factCount: number;
  droppedCausalLinks: string[];
} {
  const metadata = resolveParsedSessionMetadata(
    options.header,
    options.entries,
    null,
    options.config
  );
  const forcedEntities = options.config.entities
    .map((entity) => entity.text)
    .filter((text): text is string => typeof text === "string" && text.length > 0);
  const baseTags = buildDocumentTags(options.header, options.config, {
    sessionUserTags: metadata.sessionUserTags,
    ...(metadata.parentSessionId ? { parentSessionId: metadata.parentSessionId } : {}),
    projectName: options.projectName,
  });
  const scopes = expandSessionObservationScopes(
    options.config,
    options.sessionId,
    metadata.parentSessionId,
    options.header.cwd,
    options.projectName
  );
  const prepared = prepareLiveImportMemories(
    options.snapshot.memories,
    options.invalidatedRefs ?? []
  );
  const built = buildLiveTransferArchive({
    documentId: options.sessionId,
    sourceBankId: options.config.bankId,
    sourceChunks: options.snapshot.chunks,
    memories: prepared.memories,
    baseTags,
    forcedEntities,
    labelGroups: [...options.labelGroups],
    ...(scopes === undefined ? {} : { observationScopes: scopes }),
  });
  if (!built.ok) {
    throw new Error(`failed to build live transfer archive: ${built.errors.join("; ")}`);
  }
  const bytes = serializeTransferArchive(built.archive);
  return {
    bytes,
    archiveHash: hashTransferArchive(bytes),
    factCount: built.archive.manifest.fact_count,
    droppedCausalLinks: prepared.droppedCausalLinks,
  };
}

/** Write the assembled replacement archive for the import flow. */
export function writeLiveImportArchive(sessionId: string, bytes: Uint8Array): void {
  mkdirSync(join(getLiveImportZipPath(sessionId), ".."), { recursive: true });
  writeFileSync(getLiveImportZipPath(sessionId), bytes);
}

/** Human-readable import/receipt status for review and status commands. */
export function formatLiveReceiptStatus(receipt: LiveArchiveReceipt | null | undefined): string {
  if (!receipt || receipt.status === "not-submitted") {
    return "not submitted yet (nothing has been sent to Hindsight)";
  }
  const operation = receipt.operation_id ?? "unknown operation";
  switch (receipt.status) {
    case "accepted":
      return `accepted (operation ${operation}); waiting for Hindsight to complete the import`;
    case "committed":
      return `committed (operation ${operation})`;
    case "failed":
      return `failed (operation ${operation}); not auto-retried`;
    case "cancelled":
      return `cancelled (operation ${operation}); not auto-retried`;
    default:
      return `unresolved (operation ${operation}); the next flush checks it once`;
  }
}

/**
 * Regenerate `review.md` from committed state and the durable usage report.
 * Cheap and idempotent; the file is a human view, never recovery state. An
 * unreadable history leaves the last review in place rather than publishing an
 * empty one: the read raises and this best-effort refresh only logs it.
 */
export function refreshLiveReview(sessionId: string, status = "extracting"): void {
  try {
    const snapshot = readLiveSnapshot(sessionId);
    let extractionId: string | null = null;
    try {
      extractionId = resolveLiveExtractionId(sessionId);
    } catch {
      extractionId = null;
    }
    const usageReport = extractionId ? loadLiveUsageReport(sessionId, extractionId) : null;
    let receipt: LiveArchiveReceipt | null = null;
    try {
      receipt = readLiveStateFile(sessionId).receipt;
    } catch {
      // Review is best-effort; a corrupt state is reported by status/queue reads.
    }
    const invalidatedRefs = liveInvalidatedMemoryRefs(sessionId);
    const dropped = prepareLiveImportMemories(
      snapshot?.memories ?? [],
      invalidatedRefs
    ).droppedCausalLinks;
    atomicWriteFileSync(
      getLiveReviewPath(sessionId),
      formatLiveReview({
        documentId: sessionId,
        sourceChunks: snapshot?.chunks ?? [],
        memories: snapshot?.memories ?? [],
        status,
        importStatus: formatLiveReceiptStatus(receipt),
        invalidatedRefs,
        droppedCausalLinks: dropped,
        ...(usageReport ? { usageReport } : {}),
      })
    );
  } catch (error) {
    logLiveExtraction(sessionId, "WARN", `Live review refresh failed: ${errorText(error)}`);
  }
}

/** Outcome of one live flush attempt. */
export interface FlushLiveImportResult {
  imported: boolean;
  deferred: boolean;
  reason?: string;
  operationId?: string;
  factCount?: number;
}

/** Inputs for the live flush/import flow. */
export interface FlushLiveImportOptions {
  sessionId: string;
  sessionPath: string;
  config: HindsightConfig;
  client: HindsightClientWrapper;
  ctx: ExtensionContext;
  signal?: AbortSignal;
  autoFlush?: boolean;
  /** Persists follow-up extraction display updates; the runtime owns live UI appends. */
  onUpdate?: (record: LiveDisplayRecord) => void;
}

/** Sessions already warned about automatic live replacement cost. */
const autoFlushCostWarned = new Set<string>();

function notifyLive(
  ctx: ExtensionContext,
  message: string,
  level: "info" | "warning" | "error"
): void {
  try {
    ctx.ui.notify(message, level);
  } catch {
    // UI disposal must not affect import state.
  }
}

/**
 * Resolve one outstanding receipt with a single status check. Acceptance is
 * not completion: only a terminal completed operation is committed.
 */
async function resolveLiveReceipt(options: {
  sessionId: string;
  receipt: LiveArchiveReceipt | null;
  client: HindsightClientWrapper;
  claim: ExtractionClaim;
  signal?: AbortSignal;
}): Promise<{ resolved: boolean; message?: string }> {
  const { sessionId, receipt, client, claim } = options;
  if (!receipt || receipt.status === "not-submitted" || receipt.status === "committed") {
    return { resolved: true };
  }
  if (!receipt.operation_id) {
    return { resolved: false, message: "the previous import receipt has no operation id" };
  }
  const status = await client.getOperationStatus(receipt.operation_id, options.signal);
  if (!status.success || !status.status) {
    return {
      resolved: false,
      message: `could not resolve previous import ${receipt.operation_id}: ${status.error ?? "unknown status"}`,
    };
  }
  if (status.status === "completed") {
    updateLiveArchiveReceipt(sessionId, { ...receipt, status: "committed" }, { claim });
    return { resolved: true };
  }
  if (status.status === "pending" || status.status === "processing") {
    return {
      resolved: false,
      message: `previous import ${receipt.operation_id} is still ${status.status}`,
    };
  }
  const terminal =
    status.status === "failed" ? "failed" : status.status === "cancelled" ? "cancelled" : "unknown";
  updateLiveArchiveReceipt(sessionId, { ...receipt, status: terminal }, { claim });
  return {
    resolved: false,
    message: `previous import ${receipt.operation_id} is ${status.status}; operations are never auto-retried, so resolve it upstream`,
  };
}

/**
 * Marker cutoff: markers created before the first physical entry after the last
 * extracted range are covered; newer markers (an unextracted tail) stay queued.
 * When no extracted-range end resolves against the parsed entries, nothing is
 * known to be covered, so the cutoff is `NaN` and no marker is cleared.
 * Exported for the marker-cutoff regression test.
 */
export function coveredMarkerCutoffMs(
  entries: readonly SessionEntry[],
  state: LiveExtractionState
): number {
  const indexById = new Map(entries.map((entry, index) => [entry.id, index]));
  let lastExtractedIndex = -1;
  for (const range of state.extracted_ranges) {
    const index = indexById.get(range.end_entry_id);
    if (index !== undefined && index > lastExtractedIndex) lastExtractedIndex = index;
  }
  if (lastExtractedIndex === -1) return Number.NaN;
  for (let index = lastExtractedIndex + 1; index < entries.length; index += 1) {
    const entry = entries[index];
    // Markers are created on message_end; non-message entries (metadata,
    // extraction anchors) do not bound an unextracted tail.
    if (entry?.type !== "message") continue;
    const timestamp = entry.timestamp;
    if (typeof timestamp !== "string") continue;
    const parsed = Date.parse(timestamp);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}

/**
 * Flush the live session document through the lazy completion barrier.
 *
 * Import is gated on a drained queue, an owned extraction claim, and a
 * resolved previous operation receipt. Live extraction records no open
 * questions (the next turn arbitrates), so questions never gate this import.
 * Warnings defer the import and never consume queued work or coverage.
 */
export async function flushLiveImport(
  options: FlushLiveImportOptions
): Promise<FlushLiveImportResult> {
  const { sessionId, sessionPath, config, client, ctx, autoFlush } = options;
  const deferred = (
    reason: string,
    level: "warning" | "info" = "warning"
  ): FlushLiveImportResult => {
    notifyLive(ctx, `Live flush deferred: ${reason}`, level);
    return { imported: false, deferred: true, reason };
  };

  const identity = liveBankIdentity(sessionId);
  if (identity.state === "unknown") {
    return deferred(
      "the bank of saved live work is unknown because an block descriptor is unreadable; the live document cannot be imported until that state is repaired"
    );
  }
  if (identity.state === "conflict") {
    return deferred(
      "saved live work records more than one target bank; the live document cannot be imported until that disagreement is resolved"
    );
  }
  // Only a queue that references no descriptor may fall back to the config bank.
  const sessionBankId = identity.bankId ?? config.bankId;
  if (config.bankId !== sessionBankId) {
    return deferred(
      `The target bank changed from ${sessionBankId} to ${config.bankId}; saved live work is blocked`
    );
  }
  try {
    assertLiveSourceReady({
      sessionPath,
      sessionId,
      frozenBankId: sessionBankId,
      sessionBankId,
      config,
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (error) {
    return deferred(errorText(error));
  }
  let work: LiveRunSnapshot | null;
  try {
    // Only true absence means "no extracted work"; an unreadable history defers
    // the import instead of reporting the state as carrying nothing.
    work = readLiveSnapshot(sessionId);
  } catch (error) {
    return deferred(`live extraction state is unreadable: ${errorText(error)}`);
  }
  if (!work) {
    let unfinished = 0;
    try {
      // Only a block that still owes work gates the import: a soft-invalidated
      // block keeps `complete` (invalidation is bookkeeping, not a failure).
      unfinished = loadLiveQueue(sessionId).blocks.filter(liveBlockOwesWork).length;
    } catch (error) {
      return deferred(`live extraction state is unreadable: ${errorText(error)}`);
    }
    if (unfinished > 0) {
      return deferred(
        `${unfinished} extraction block(s) are not complete; the import waits for extracted work`
      );
    }
    if (!autoFlush || config.debug) notifyLive(ctx, "No pending changes", "info");
    return { imported: false, deferred: false, reason: "no extracted work" };
  }

  const acquired = acquireClaim(sessionId, createExtractionId(new Date()));
  if (acquired.status !== "acquired") {
    return deferred(`extraction ownership is not available (${acquired.message})`);
  }
  const claim = acquired.claim;
  try {
    // Preserved settled runs are extraction work that has not run yet; the
    // import must wait for them or the document would ship without them.
    const pending = readLivePendingBlocks(sessionId);
    const preserved = pending.blocks.length + pending.failures.length;
    if (preserved > 0) {
      return deferred(
        `${preserved} preserved settled run(s) await extraction; the import waits for extracted work`
      );
    }
    const state = readLiveStateFile(sessionId);
    const receipt = await resolveLiveReceipt({
      sessionId,
      receipt: state.receipt,
      client,
      claim,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (!receipt.resolved) return deferred(receipt.message ?? "previous import is unresolved");

    const queue = loadLiveQueue(sessionId);
    // A committed block whose import never landed owes its publish
    // (`redo_pending: "recovery"`); every other block that still owes work
    // gates the flush. A soft-invalidated block is `complete` and gates
    // nothing: invalidation is bookkeeping on an accepted result, never a
    // failure.
    const unfinished = queue.blocks.filter(
      (block) => liveBlockOwesWork(block) && block.redo_pending !== "recovery"
    );
    if (unfinished.length > 0) {
      return deferred(
        `${unfinished.length} extraction block(s) are queued, running, failed, or blocked; work stays queued until the queue drains`
      );
    }
    const republish = queue.blocks.find((block) => block.redo_pending === "recovery");

    if (autoFlush && !config.suppressAutoFlushCostWarning && !autoFlushCostWarned.has(sessionId)) {
      autoFlushCostWarned.add(sessionId);
      notifyLive(
        ctx,
        "Auto-flush will replace this session's live Hindsight document. Every replacement deletes and rebuilds memories, links, and observations and re-embeds all facts (full reconsolidation). Set suppressAutoFlushCostWarning to silence this warning.",
        "warning"
      );
    }

    const inputs = await client.getBankExtractionInputs(options.signal);
    if (!inputs.success || !inputs.inputs) {
      return deferred(
        `failed to fetch bank extraction inputs (${inputs.error ?? "unknown error"})`
      );
    }
    const normalized = normalizeEntityLabels(inputs.inputs.entityLabels);
    if (!normalized.ok) {
      return deferred(`invalid bank entity labels: ${normalized.errors.join("; ")}`);
    }

    let snapshot: LiveRunSnapshot | null;
    try {
      snapshot = readLiveSnapshot(sessionId);
    } catch (error) {
      return deferred(`committed live history is unreadable: ${errorText(error)}`);
    }
    if (!snapshot) return { imported: false, deferred: false, reason: "no extracted work" };
    const invalidatedRefs = liveInvalidatedMemoryRefs(sessionId);
    // The bank/receipt awaits above can outlive a retention, method, bank, or
    // project change (those toggles do not take this claim). Re-read the
    // authoritative source guards after them and rebuild with current metadata.
    const reloadGuards = (): ReturnType<typeof assertLiveSourceReady> =>
      assertLiveSourceReady({
        sessionPath,
        sessionId,
        frozenBankId: sessionBankId,
        sessionBankId,
        config,
        ...(options.signal ? { signal: options.signal } : {}),
      });
    // Last-word guard for every commit path: the source must still authorize
    // the import and no preserved settled run may have arrived meanwhile (a
    // settle can land during the receipt/bank awaits).
    const assertImportStillCurrent = (): void => {
      reloadGuards();
      const pendingLate = readLivePendingBlocks(sessionId);
      const preservedLate = pendingLate.blocks.length + pendingLate.failures.length;
      if (preservedLate > 0) {
        throw new Error(`${preservedLate} preserved settled run(s) await extraction`);
      }
    };
    let fresh: ReturnType<typeof assertLiveSourceReady>;
    try {
      fresh = reloadGuards();
    } catch (error) {
      return deferred(`source guards changed before import: ${errorText(error)}`);
    }
    let built: ReturnType<typeof assembleLiveImportArchive>;
    try {
      built = assembleLiveImportArchive({
        sessionId,
        snapshot,
        config,
        header: fresh.header,
        entries: fresh.entries,
        labelGroups: normalized.groups,
        projectName: fresh.project,
        invalidatedRefs,
      });
    } catch (error) {
      return deferred(`archive construction failed: ${errorText(error)}`);
    }
    writeLiveImportArchive(sessionId, built.bytes);
    const currentState = readLiveStateFile(sessionId);
    const covered = getPendingMarkerIdsCreatedBefore(
      sessionId,
      coveredMarkerCutoffMs(fresh.entries, currentState)
    );
    // A replacement import deletes and rebuilds every memory, link, and
    // observation upstream, so an archive identical to the committed receipt is
    // not resubmitted. The markers it already covers still clear through the
    // same claim/clear/complete protocol as a submitted import.
    const unchanged =
      currentState.receipt !== null &&
      currentState.receipt.status !== "failed" &&
      currentState.receipt.status !== "cancelled" &&
      currentState.receipt.archive_sha256 === built.archiveHash;
    if (unchanged) {
      try {
        assertImportStillCurrent();
      } catch (error) {
        return deferred(`import is no longer current: ${errorText(error)}`);
      }
      const unchangedClaim = claimCoveredPendingFlags(sessionId, covered);
      try {
        setLiveCoveredMarkerIds(sessionId, covered, { claim });
      } catch (error) {
        if (unchangedClaim) restoreClaim(unchangedClaim);
        return deferred(`marker coverage could not be recorded: ${errorText(error)}`);
      }
      if (unchangedClaim) completeClaim(unchangedClaim);
      if (republish) markLiveBlockReady(sessionId, republish.block_id, { claim });
      refreshLiveReview(sessionId, "up to date");
      logLiveExtraction(
        sessionId,
        "INFO",
        `Live archive ${built.archiveHash} is already committed; skipped the replacement import`
      );
      if (!autoFlush || config.debug) {
        notifyLive(ctx, "Live document is already up to date; nothing to import", "info");
      }
      return {
        imported: false,
        deferred: false,
        reason: "archive is unchanged",
        factCount: built.factCount,
      };
    }
    const coveredClaim = claimCoveredPendingFlags(sessionId, covered);
    try {
      assertImportStillCurrent();
    } catch (error) {
      if (coveredClaim) restoreClaim(coveredClaim);
      return deferred(`import is no longer current: ${errorText(error)}`);
    }
    const submitted = await client.importDocuments(built.bytes, options.signal);
    if (!submitted.success || !submitted.operationId) {
      if (coveredClaim) restoreClaim(coveredClaim);
      return deferred(
        `import submission failed (${submitted.error ?? "unknown error"}); extraction work and markers are preserved`
      );
    }

    updateLiveArchiveReceipt(
      sessionId,
      {
        archive_sha256: built.archiveHash,
        operation_id: submitted.operationId,
        submitted_at: new Date().toISOString(),
        status: "accepted",
      },
      { claim }
    );
    setLiveCoveredMarkerIds(sessionId, covered, { claim });
    if (coveredClaim) completeClaim(coveredClaim);
    if (republish) markLiveBlockReady(sessionId, republish.block_id, { claim });
    refreshLiveReview(sessionId, "import accepted");
    logLiveExtraction(
      sessionId,
      "INFO",
      `Submitted live import ${built.archiveHash} as operation ${submitted.operationId}`
    );
    if (!autoFlush || config.debug) {
      notifyLive(
        ctx,
        `Live import accepted: operation ${submitted.operationId} (${built.factCount} facts). Completion is checked once at the next flush.`,
        "info"
      );
    }
    return {
      imported: true,
      deferred: false,
      operationId: submitted.operationId,
      factCount: built.factCount,
    };
  } finally {
    releaseClaim(sessionId, claim);
  }
}
