/**
 * Main-agent-live runtime integration.
 *
 * Owns the settled-run lifecycle for the `main-agent-live` extraction method:
 * fresh-session enrollment, request-time capture, settled-range freezing, the
 * model-invisible UI anchor, the durable serial FIFO queue, the shared
 * per-source claim, and graceful pause/resume across session switches.
 *
 * No fallback: a session that selects `main-agent-live` never falls back to
 * Retain. Model/capture work only runs while the
 * extension is enabled, healthy, and the session still selects this method.
 */

import type {
  ExtensionAPI,
  ExtensionContext,
  SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import type { HindsightClientWrapper } from "../client";
import type { HindsightConfig } from "../config";
import { parseSessionFile, type SessionEntry, type SessionHeader } from "../document";
import { type ExtractionMethod, getDefaultExtractionMethod } from "../extraction/config";
import {
  enrollExtractionMethod,
  getRecordedExtractionMethodResult,
  resolveExtractionMethod,
} from "../extraction/method";
import {
  acquireClaim,
  createExtractionId,
  type ExtractionClaim,
  releaseClaim,
} from "../extraction/store";
import { getHindsightMeta, shouldSessionBeRetained, updateSessionMetadata } from "../meta";
import { resolveProjectName } from "../project-config";
import {
  createLiveCapture,
  type LiveCapture,
  type LiveCaptureOptions,
  type LiveFrozenCapture,
  nativeAssistantMatches,
} from "./capture";
import { copiedEntryIdsThrough, liveCoveredEntryIds, uncoveredOwnedEntries } from "./coverage";
import {
  LIVE_EXTRACTION_METHOD,
  type LiveBlockDescriptor,
  type LiveRequestMetadata,
} from "./descriptor";
import { writeLiveDisplayRecord } from "./display-store";
import {
  LIVE_EXTRACTION_ENTRY_TYPE,
  type LiveDisplayRecord,
  reserveLiveExtractionRecord,
} from "./display-types";
import { sessionLiveBankId } from "./guards";
import { type LiveExplicitBlockExpectation, liveBlockIdFor, processLiveQueue } from "./pipeline";
import {
  clearLivePreparedCapture,
  getLivePreparedCaptureStatus,
  installLivePreparedCapture,
  type LivePreparedCaptureInstallResult,
  type LivePreparedPrefixSnapshot,
  setLivePreparedCaptureEnabled,
  takeLivePreparedPrefix,
} from "./prepared-capture";
import {
  reconcileLivePreparedSnapshots,
  validateLivePreparedSnapshot,
  writeLivePreparedSnapshot,
} from "./prepared-snapshots";
import {
  clearLiveResolvedOptions,
  installLiveResolvedOptionsCapture,
  type LiveResolvedOptionsInstallResult,
} from "./resolved-options";
import { writeLiveRoutingRecord } from "./routing-store";
import {
  isCitableSourceEntry,
  isProviderErrorEntry,
  isUserAbortEntry,
  prepareLiveSourceChunk,
  sourceEntryIdsAfterBoundary,
} from "./source";
import {
  enqueueLiveBlock,
  ensureLiveRun,
  LiveStoreError,
  latestCommittedLiveBlockId,
  liveBlockOwesWork,
  loadLiveQueue,
  logLiveExtraction,
  markLiveBlockBlocked,
  readLiveDescriptor,
  readLiveForkBaseline,
  readLivePendingBlocks,
  readLiveStateFile,
  reconcileLiveQueue,
  removeLivePendingBlock,
  setLiveBackfillPending,
  stashLivePendingBlock,
  writeLiveForkBaseline,
} from "./store";

/** Public runtime surface registered on the extension. */
export interface LiveExtractionRuntime {
  readonly capture: LiveCapture;
  /** Process queued/failed work for a session (explicit retry / dispatch). */
  requestProcessing(
    sessionId: string,
    ctx: ExtensionContext,
    retryFailed?: boolean,
    shortenedContext?: boolean
  ): void;
  /** Queue the session's eligible uncovered history as one backfill block. */
  requestBackfill(sessionId: string, ctx: ExtensionContext): void;
  /**
   * Run exactly one block (`/hindsight extract-redo`, `/hindsight extract-step`):
   * a block with committed memories is rerolled and replaced (clearing its
   * invalidation mark), a run whose commit was already accepted before a crash
   * recovers without adopting anything, and an unextracted run is extracted
   * once. Explicit work bypasses the pause and leaves every other queued run
   * untouched. Defaults to the newest extracted block. `expectedBlock` carries
   * the operation mode and attempt the user confirmed; processing refuses if
   * the block no longer fulfills it.
   */
  requestExtractOne(
    sessionId: string,
    ctx: ExtensionContext,
    blockId?: string,
    expectedBlock?: LiveExplicitBlockExpectation
  ): void;
  /** Stop in-flight work for a session without discarding queued blocks. */
  pauseSession(sessionId: string): void;
  dispose(): void;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function methodFor(entries: Array<{ type: string; customType?: string; data?: unknown }>): {
  method?: ExtractionMethod;
  invalid: boolean;
} {
  const recorded = getRecordedExtractionMethodResult(entries);
  if (recorded.status === "invalid") return { invalid: true };
  if (recorded.status === "valid") return { method: recorded.method, invalid: false };
  return { invalid: false };
}

/**
 * Whether extraction was on record from the session's first entry. A session
 * live from birth extracts as it goes; one that picked the method up mid-history
 * (or follows the config default unrecorded) may only extract from that
 * history's beginning after /hindsight extract-backfill covers it.
 */
function liveRecordedFromBirth(
  entries: ReadonlyArray<{ type: string; customType?: string; data?: unknown }>
): boolean {
  const firstMessage = entries.findIndex(
    (entry) => entry.type === "message" && (entry as { message?: unknown }).message
  );
  const recordedIndex = entries.findIndex(
    (entry) =>
      entry.type === "custom" &&
      entry.customType === "hindsight-meta" &&
      (entry.data as { extractionMethod?: unknown } | undefined)?.extractionMethod !== undefined
  );
  return recordedIndex >= 0 && (firstMessage < 0 || recordedIndex < firstMessage);
}

function isFreshSession(ctx: ExtensionContext): boolean {
  return !ctx.sessionManager
    .getEntries()
    .some((entry) => entry.type === "message" && entry.message);
}

/** Whether an end entry id is already covered by a queued/committed block. */
function endEntryCovered(sessionId: string, endEntryId: string): boolean {
  let queue: ReturnType<typeof loadLiveQueue>;
  try {
    queue = loadLiveQueue(sessionId);
  } catch {
    return false;
  }
  for (const block of queue.blocks) {
    try {
      if (readLiveDescriptor(sessionId, block.block_id).end_entry_id === endEntryId) return true;
    } catch {
      // Ignore unreadable descriptors; the store fails closed on commit.
    }
  }
  return false;
}

/** Options for {@link registerLiveExtraction}. */
export interface RegisterLiveExtractionOptions {
  pi: ExtensionAPI;
  config: HindsightConfig;
  client: HindsightClientWrapper;
  /** Root operational readiness (healthy startup); guards scheduling. */
  isReady: () => boolean;
  /** Safe request options (e.g. cache retention) captured for every request. */
  captureOptions?: LiveCaptureOptions;
  /** Outcome of the guarded resolved-options boundary install. */
  resolvedOptionsInstall?: LiveResolvedOptionsInstallResult;
}

class Runtime implements LiveExtractionRuntime {
  readonly capture: LiveCapture;
  private readonly pi: ExtensionAPI;
  private readonly config: HindsightConfig;
  private readonly client: HindsightClientWrapper;
  private readonly isReady: () => boolean;
  private readonly runBaselines = new Map<string, string | null>();
  private readonly sessionBaselines = new Map<string, string | null>();
  private readonly frozenCaptures = new Map<string, LiveFrozenCapture>();
  /** Source session that owns each frozen capture's block. */
  private readonly captureSessions = new Map<string, string>();
  private readonly claims = new Map<string, ExtractionClaim>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly running = new Set<string>();
  private readonly pending = new Set<string>();
  private readonly activeRuns = new Set<string>();
  private readonly manualRetry = new Set<string>();
  /** Sessions whose next pass retries failed runs with shortened context. */
  private readonly manualShortened = new Set<string>();
  /** Sessions that must run /hindsight extract-backfill before extraction starts. */
  private readonly backfillRequired = new Set<string>();
  private readonly manualBlock = new Map<
    string,
    { blockId: string; expectedBlock?: LiveExplicitBlockExpectation }
  >();
  private readonly captureOwners = new Set<string>();
  private readonly notifiedCaptureIssues = new Set<string>();
  private readonly notifiedBoundaryIssues = new Set<string>();
  private readonly captureInstall: LivePreparedCaptureInstallResult;
  private readonly resolvedInstall: LiveResolvedOptionsInstallResult;
  private disposed = false;

  constructor(
    options: RegisterLiveExtractionOptions,
    captureInstall: LivePreparedCaptureInstallResult
  ) {
    this.pi = options.pi;
    this.config = options.config;
    this.client = options.client;
    this.isReady = options.isReady;
    this.captureInstall = captureInstall;
    this.resolvedInstall = options.resolvedOptionsInstall ?? { installed: false };
    this.capture = createLiveCapture(options.pi, options.captureOptions);
    this.registerHandlers();
  }

  private registerHandlers(): void {
    this.pi.on("session_start", (event, ctx) => this.handleSessionStart(event, ctx));
    this.pi.on("before_agent_start", (_event, ctx) => this.handleBeforeAgentStart(ctx));
    this.pi.on("agent_settled", (_event, ctx) => this.handleAgentSettled(ctx));
    // Lifecycle transitions never abort an in-flight extraction: queued and
    // running blocks finish against their frozen ranges. Only an explicit
    // extraction pause (config/commands) stops new requests.
    this.pi.on("session_tree", (_event, ctx) => {
      const sessionId = ctx.sessionManager.getSessionId();
      const sessionPath = ctx.sessionManager.getSessionFile();
      if (sessionId && sessionPath && this.liveSelected(ctx)) {
        this.recoverSession(sessionId, sessionPath);
      }
    });
    this.pi.on("session_shutdown", (_event, ctx) => {
      const sessionId = ctx.sessionManager.getSessionId() ?? "";
      if (sessionId) this.sealOpenRunOnShutdown(sessionId, ctx);
    });
  }

  private liveSelected(ctx: ExtensionContext): boolean {
    // The effective method governs: a recorded choice wins, and an unselected
    // session follows the config default. Ranges stay baseline-bounded, so a
    // session that becomes live mid-life never re-extracts its tail.
    const resolution = resolveExtractionMethod(ctx.sessionManager.getEntries(), this.config);
    return resolution.status === "resolved" && resolution.method === LIVE_EXTRACTION_METHOD;
  }

  private handleSessionStart(event: SessionStartEvent, ctx: ExtensionContext): void {
    if (this.disposed || !this.config.enabled) return;
    this.activeContext = ctx;
    const sessionId = ctx.sessionManager.getSessionId();
    if (!sessionId) return;
    const sessionPath = ctx.sessionManager.getSessionFile();
    if (!sessionPath) return;

    // A fork/clone inherits the selected method but must not re-extract copied
    // history; only turns appended after this baseline are eligible. The
    // boundary is durable so a reload or new process still owns only its own
    // turns.
    if (event.reason === "fork") {
      const branch = ctx.sessionManager.getBranch();
      const baselineId = branch.at(-1)?.id ?? null;
      this.sessionBaselines.set(sessionId, baselineId);
      try {
        writeLiveForkBaseline(sessionId, baselineId);
      } catch (error) {
        logLiveExtraction(sessionId, "WARN", `Fork boundary not persisted: ${errorText(error)}`);
      }
    }

    // Only the effective live method qualifies; a Retain session has no live
    // backfill to run, whatever the configured default says. A live session
    // that starts with un-covered history may only extract from its beginning:
    // the user must opt in with /hindsight extract-backfill first.
    try {
      const covered = this.coveredEntryIds(sessionId);
      const entries = ctx.sessionManager.getEntries();
      const eligible = sourceEntryIdsAfterBoundary(
        entries,
        ctx.sessionManager.getBranch().map((entry) => entry.id)
      );
      const firstUncovered = this.firstUncoveredOwnedIndex(
        sessionId,
        ctx.sessionManager.getBranch(),
        new Set(eligible),
        covered,
        entries,
        ctx.sessionManager.getHeader?.()
      );
      if (
        this.liveSelected(ctx) &&
        firstUncovered >= 0 &&
        !isFreshSession(ctx) &&
        !liveRecordedFromBirth(ctx.sessionManager.getEntries())
      ) {
        this.backfillRequired.add(sessionId);
        ctx.ui.notify(
          "Live extraction is waiting: this session has earlier turns that are not covered. " +
            "Run /hindsight extract-backfill to extract it from its beginning.",
          "warning"
        );
      }
    } catch {
      // A malformed boundary blocks ingestion later; nothing to decide here.
    }

    const recorded = methodFor(ctx.sessionManager.getEntries());
    if (recorded.invalid) return;

    if (recorded.method === undefined) {
      // Only a genuinely fresh session is auto-enrolled. Resuming a historical
      // session never starts live extraction from its tail.
      if (!this.isReady() || !isFreshSession(ctx)) return;
      if (getDefaultExtractionMethod(this.config) !== LIVE_EXTRACTION_METHOD) return;
      const meta = getHindsightMeta(ctx.sessionManager.getEntries());
      const header = ctx.sessionManager.getHeader();
      const project = resolveProjectName(header?.cwd ?? ctx.cwd, meta?.usesProjectConfig);
      if (!project.ok) return;
      // Record the selection without forcing retention: the normal retention
      // guard (config default or an explicit toggle) still decides eligibility.
      void updateSessionMetadata(
        this.pi,
        sessionId,
        ctx.sessionManager.getEntries(),
        { extractionMethod: LIVE_EXTRACTION_METHOD },
        this.config
      );
      return;
    }

    if (recorded.method !== LIVE_EXTRACTION_METHOD) return;
    this.enablePreparedCapture(ctx, sessionId);
    if (!this.isReady()) return;
    this.recoverSession(sessionId, sessionPath);
  }

  private recoverSession(sessionId: string, sessionPath: string): void {
    const claim = this.ensureClaim(sessionId);
    if (!claim) return;
    try {
      // Reconcile abandoned running blocks back to queued (preserving the
      // interrupted attempt) under the owned claim.
      reconcileLiveQueue(sessionId, { claim });
    } catch {
      // Recovery is best-effort; queued blocks remain durable.
    }
    try {
      // Drop sidecars whose block is no longer in the queue; owner-guarded so
      // another process's snapshots are never touched.
      reconcileLivePreparedSnapshots(sessionId, { claim });
    } catch {
      // Orphan cleanup is best-effort.
    }
    // Preserved settled runs are work: enqueue them before the no-work
    // decision, or a resume after an ownership race would strand them.
    try {
      this.drainPendingBlocks(sessionId, claim);
    } catch (error) {
      logLiveExtraction(
        sessionId,
        "ERROR",
        `Preserved live runs are unreadable: ${errorText(error)}`
      );
      this.releaseSessionClaim(sessionId);
      return;
    }
    let hasWork = false;
    try {
      const pending = readLivePendingBlocks(sessionId);
      hasWork =
        loadLiveQueue(sessionId).blocks.some(liveBlockOwesWork) ||
        pending.blocks.length > 0 ||
        pending.failures.length > 0;
    } catch {
      hasWork = false;
    }
    const ctx = this.contextForSession(sessionPath);
    if (hasWork && ctx) {
      this.requestProcessing(sessionId, ctx, false);
      return;
    }
    this.releaseSessionClaim(sessionId);
  }

  /**
   * Reconstruct a minimal context handle for a recovered session. The active
   * foreground context is used when it is the same physical session; otherwise
   * recovery waits for that session to be foregrounded.
   */
  private contextForSession(sessionPath: string): ExtensionContext | undefined {
    const active = this.activeContext;
    if (!active) return undefined;
    if (active.sessionManager.getSessionFile() === sessionPath) return active;
    return undefined;
  }

  private activeContext: ExtensionContext | undefined;

  private handleBeforeAgentStart(ctx: ExtensionContext): void {
    if (this.disposed) return;
    this.activeContext = ctx;
    const sessionId = ctx.sessionManager.getSessionId();
    if (!sessionId) return;
    if (!this.config.enabled) return;
    if (!this.liveSelected(ctx)) return;
    // Capture is enabled for a live-eligible foreground owner before the main
    // request runs, even when scheduling is gated by readiness. The baseline is
    // still recorded so a later settlement can freeze the exact range.
    this.enablePreparedCapture(ctx, sessionId);
    // Keep the first before_agent_start baseline for the whole logical run so
    // steer/tool/retry rounds stay in one settled range.
    if (this.activeRuns.has(sessionId)) return;
    this.activeRuns.add(sessionId);
    const branch = ctx.sessionManager.getBranch();
    this.runBaselines.set(sessionId, branch.at(-1)?.id ?? null);
  }

  private handleAgentSettled(ctx: ExtensionContext): void {
    if (this.disposed) return;
    this.activeContext = ctx;
    const sessionId = ctx.sessionManager.getSessionId();
    const sessionPath = ctx.sessionManager.getSessionFile();
    if (!sessionId || !sessionPath) return;
    if (!this.config.enabled || !this.liveSelected(ctx)) {
      this.clearRunState(sessionId);
      return;
    }
    this.sealSettledRun(ctx, sessionId, sessionPath, false);
  }

  /** Seal an open run when the session ends; extract it as it stands. */
  private sealOpenRunOnShutdown(sessionId: string, ctx: ExtensionContext): void {
    if (!this.activeRuns.has(sessionId)) return;
    if (this.disposed || !this.config.enabled || !this.liveSelected(ctx)) {
      this.clearRunState(sessionId);
      return;
    }
    const sessionPath = ctx.sessionManager.getSessionFile();
    if (!sessionPath) return;
    try {
      this.sealSettledRun(ctx, sessionId, sessionPath, true);
    } catch {
      // Shutdown must not throw.
    }
  }

  /** Drop an open run's baseline and latch. */
  private clearRunState(sessionId: string): void {
    this.runBaselines.delete(sessionId);
    this.activeRuns.delete(sessionId);
  }

  /**
   * Freeze the settled run and enqueue exactly one extraction. A provider-error
   * final assistant keeps the run open — a provider error or user abort never
   * triggers extraction on its own (unless `force` seals an open run at session
   * end) — and error entries are never stored as source.
   */
  private sealSettledRun(
    ctx: ExtensionContext,
    sessionId: string,
    sessionPath: string,
    force: boolean
  ): void {
    const branch = ctx.sessionManager.getBranch();
    if (branch.length === 0) {
      this.clearRunState(sessionId);
      return;
    }
    // A run always ends on a conversational turn: background execution records
    // at the tail are never a turn's end.
    const endEntry = [...branch]
      .reverse()
      .find((entry) => isCitableSourceEntry(entry as unknown as SessionEntry));
    if (!endEntry) {
      this.clearRunState(sessionId);
      return;
    }
    if (
      !force &&
      (isProviderErrorEntry(endEntry as unknown as SessionEntry) ||
        isUserAbortEntry(endEntry as unknown as SessionEntry))
    ) {
      // Keep the run open: a provider error or a user abort never triggers
      // extraction on its own — the next content folds into the same range.
      return;
    }
    const header = ctx.sessionManager.getHeader?.();
    const physicalEntries = ctx.sessionManager.getEntries();
    let startIndex: number;
    try {
      const baseline = this.runBaselines.get(sessionId) ?? this.forkBoundary(sessionId) ?? null;
      startIndex = this.rangeStartIndex(sessionId, branch, baseline, physicalEntries, header);
    } catch (error) {
      // A recorded boundary that cannot be read is not an absent one: this run
      // may hold copied history, so nothing is queued or inferred.
      this.warnForkBoundaryIssue(ctx, sessionId, error);
      return;
    }
    this.clearRunState(sessionId);
    // Citable entries this session owns that are neither extracted nor queued.
    let firstUncovered = -1;
    let covered = new Set<string>();
    try {
      covered = this.coveredEntryIds(sessionId);
      const eligible = new Set(
        sourceEntryIdsAfterBoundary(
          physicalEntries,
          branch.map((entry) => entry.id)
        )
      );
      firstUncovered = this.firstUncoveredOwnedIndex(
        sessionId,
        branch,
        eligible,
        covered,
        physicalEntries,
        header
      );
    } catch (error) {
      logLiveExtraction(sessionId, "WARN", `Coverage check skipped: ${errorText(error)}`);
    }
    // A pending backfill absorbs the session's uncovered history into this
    // run's block (the run's captured prefix carries it), but only when that
    // history is contiguous with the run — never over already-covered ranges.
    // A run that already starts at the first uncovered entry satisfies the
    // intent without a merge. The flag is cleared only once the claim below is
    // held.
    let backfillAbsorbed = false;
    try {
      if (readLiveStateFile(sessionId).backfill_pending === true) {
        const mergeable =
          firstUncovered >= 0 &&
          firstUncovered < startIndex &&
          !branch.slice(firstUncovered, startIndex).some((entry) => covered.has(entry.id));
        if (mergeable) {
          startIndex = firstUncovered;
          backfillAbsorbed = true;
        } else if (firstUncovered >= 0 && firstUncovered === startIndex) {
          // No earlier gap: this run covers the pending range itself, so the
          // intent is consumed once its block is enqueued.
          backfillAbsorbed = true;
        } else {
          // Partially covered history cannot merge; queue it as its own block.
          this.requestBackfill(sessionId, ctx);
        }
      }
    } catch (error) {
      logLiveExtraction(sessionId, "WARN", `Backfill merge skipped: ${errorText(error)}`);
    }
    // Extraction only starts from the beginning of the session: a run never
    // enqueues while earlier citable turns are neither extracted nor queued,
    // so a session that activated mid-history waits for /hindsight
    // extract-backfill. Its block (merged or separate) then counts as covered.
    if (
      firstUncovered >= 0 &&
      firstUncovered < startIndex &&
      !liveRecordedFromBirth(ctx.sessionManager.getEntries())
    ) {
      const entry = branch[firstUncovered];
      const accountedFor = entry ? this.coveredEntryIds(sessionId).has(entry.id) : true;
      if (!accountedFor) {
        this.backfillRequired.add(sessionId);
        logLiveExtraction(
          sessionId,
          "INFO",
          "Extraction waiting: earlier turns are not covered yet (backfill required)"
        );
        return;
      }
    }
    // Provider-error turns are never source; drop them from the range.
    const rangeEntries = branch
      .slice(startIndex)
      .filter((entry) => !isProviderErrorEntry(entry as unknown as SessionEntry));

    // Source eligibility is file-wide: a native boundary marker on any branch
    // cuts off everything physically before it. The raw active branch still
    // supplies model/tool-call matching; excluded entries never become citable
    // chunk entry ids. An invalid marker blocks new work instead of extracting
    // the whole copied prefix.
    let nativeEntryIds: string[];
    try {
      nativeEntryIds = sourceEntryIdsAfterBoundary(
        ctx.sessionManager.getEntries(),
        rangeEntries.map((entry) => entry.id)
      );
    } catch (error) {
      this.warnSourceBoundaryIssue(ctx, errorText(error));
      return;
    }
    if (nativeEntryIds.length === 0 || !nativeEntryIds.includes(endEntry.id)) return;
    if (endEntryCovered(sessionId, endEntry.id)) return;

    // Freeze before appending the anchor so the captured leaf is the final
    // assistant response, not the anchor itself.
    let frozen: ReturnType<LiveCapture["freezeAtSettlement"]>;
    try {
      frozen = this.capture.freezeAtSettlement(ctx);
    } catch {
      return;
    }

    // Take the exact prepared prefix captured for this physical owner. It is
    // attached to the in-RAM capture and written durably before the block is
    // published, but only when it provably belongs to this settled run.
    const prepared = this.takeValidatedPreparedSnapshot(
      ctx,
      sessionId,
      nativeEntryIds,
      endEntry.id
    );
    if (prepared) {
      // Pair the allowlisted conversation header with the snapshot so cold
      // replays (after a reload) keep the provider's prompt-cache namespace.
      if (frozen.routingHeader) prepared.conversationId = frozen.routingHeader.value;
      frozen.preparedPrefix = prepared;
    }

    const parsed = parseSessionFile(sessionPath);
    if (parsed.header.id !== sessionId) return;
    if (!shouldSessionBeRetained(parsed.entries, this.config)) return;

    let chunk: ReturnType<typeof prepareLiveSourceChunk>;
    try {
      chunk = prepareLiveSourceChunk({
        entries: branch as unknown as SessionEntry[],
        entryIds: nativeEntryIds,
        config: this.config,
        boundaryId: endEntry.id,
        // Re-apply the file-wide cutoff inside chunk construction as well.
        fullFileEntries: ctx.sessionManager.getEntries() as unknown as SessionEntry[],
      });
    } catch {
      return;
    }

    const blockId = liveBlockIdFor(sessionId, endEntry.id);
    // Persist the observed allowlisted routing value beside the block at
    // settlement: it must outlive the in-RAM capture and sidecar expiry, and it
    // still runs before an ownership failure can preserve the block.
    if (frozen.routingHeader) {
      try {
        writeLiveRoutingRecord(sessionId, blockId, frozen.routingHeader);
      } catch (error) {
        logLiveExtraction(
          sessionId,
          "WARN",
          `Failed to persist routing record for ${blockId}: ${errorText(error)}`
        );
      }
    }
    // The session's live document is bound to the bank of its first descriptor.
    // A later bank switch freezes new work on that same bank: the block is
    // written (never discarded) and immediately blocked, so work from two banks
    // can never be merged into one import. An unknown saved bank (no work yet,
    // or an unreadable descriptor) falls back to the configured bank for this
    // new descriptor only; the flush refuses to import while saved descriptors
    // are unreadable, so no committed work can change banks.
    const sessionBankId = sessionLiveBankId(sessionId);
    const descriptor: LiveBlockDescriptor = {
      method: LIVE_EXTRACTION_METHOD,
      session_id: sessionId,
      source_session_file: sessionPath,
      block_id: blockId,
      extraction_id: createExtractionId(new Date()),
      start_entry_id: nativeEntryIds[0] as string,
      end_entry_id: endEntry.id,
      current_anchor_entry_id: endEntry.id,
      native_entry_ids: nativeEntryIds,
      cwd: parsed.header.cwd,
      bank_id: sessionBankId ?? this.config.bankId,
      source_chunk: chunk,
      request: frozen.metadata as LiveRequestMetadata,
      created_at: new Date().toISOString(),
    };

    // Reserve the model-invisible anchor synchronously, immediately after the
    // final agent message and before any async model work.
    try {
      this.pi.appendEntry(
        LIVE_EXTRACTION_ENTRY_TYPE,
        reserveLiveExtractionRecord({
          sessionId,
          blockId,
          sourceAnchorEntryId: endEntry.id,
          ...(ctx.sessionManager.getSessionId()
            ? { generationSessionId: ctx.sessionManager.getSessionId() as string }
            : {}),
          status: "queued",
          updatedAt: new Date().toISOString(),
        })
      );
    } catch {
      // The queue block still carries the anchor id for hydration.
    }

    const claim = this.ensureClaim(sessionId);
    if (!claim) {
      // Ownership contention must never discard a settled range: preserve it
      // durably and enqueue it once the claim frees up. The absorbed backfill
      // intent rides the preserved block; its flag stays set until that block
      // is drained under a claim.
      this.preservePendingBlock(sessionId, descriptor, prepared, backfillAbsorbed);
      return;
    }
    // The flag is claim-owned state: clear it only now that this process holds
    // the claim and the absorbed range is captured in this block.
    if (backfillAbsorbed) {
      try {
        setLiveBackfillPending(sessionId, false, { claim });
      } catch (error) {
        logLiveExtraction(sessionId, "WARN", `Backfill flag clear skipped: ${errorText(error)}`);
      }
    }
    // Preserved settled runs go in first so ranges stay in source order. When
    // one cannot be enqueued, this run waits behind it instead of jumping it.
    let drained = false;
    try {
      drained = this.drainPendingBlocks(sessionId, claim);
    } catch (error) {
      logLiveExtraction(
        sessionId,
        "ERROR",
        `Preserved live runs are unreadable: ${errorText(error)}`
      );
    }
    if (!drained) {
      this.preservePendingBlock(sessionId, descriptor, prepared, backfillAbsorbed);
      return;
    }
    let extractionId: string | undefined;
    let toEnqueue = descriptor;
    if (prepared) {
      try {
        // Resolve the durable run first so the sidecar lands beside the block's
        // descriptor/source artifacts, then set the flag only after the write.
        extractionId = ensureLiveRun(sessionId, { claim }).extractionId;
        const effectiveDescriptor: LiveBlockDescriptor = {
          ...descriptor,
          extraction_id: extractionId,
        };
        writeLivePreparedSnapshot(effectiveDescriptor, prepared);
        toEnqueue = { ...effectiveDescriptor, prepared_snapshot: true };
      } catch (error) {
        extractionId = undefined;
        this.warnPreparedSnapshotFailure(ctx, error);
      }
    }
    try {
      enqueueLiveBlock(sessionId, toEnqueue, { claim, ...(extractionId ? { extractionId } : {}) });
    } catch (error) {
      logLiveExtraction(
        sessionId,
        "ERROR",
        `Failed to enqueue live block ${blockId}: ${errorText(error)}`
      );
      // The range is still preserved; a later pass retries the enqueue.
      this.preservePendingBlock(sessionId, toEnqueue, prepared);
      // Never release a claim that an in-flight pass is still using.
      if (!this.running.has(sessionId)) this.releaseSessionClaim(sessionId);
      return;
    }
    // Rejecting at write time keeps the frozen bank honest without losing the
    // settled run; the guard blocks it as an actionable, retryable blocker.
    if (this.config.bankId !== toEnqueue.bank_id) {
      const reason = `The target bank changed from ${toEnqueue.bank_id} to ${this.config.bankId}; saved live work is blocked`;
      try {
        markLiveBlockBlocked(sessionId, blockId, reason, { claim });
      } catch {
        // The queued block keeps its own descriptor bank; the guard re-blocks it.
      }
      logLiveExtraction(sessionId, "WARN", `Live block ${blockId} blocked: ${reason}`);
    }
    this.frozenCaptures.set(blockId, frozen);
    this.captureSessions.set(blockId, sessionId);
    if (this.isReady()) this.requestProcessing(sessionId, ctx, false);
  }

  /**
   * First eligible branch index for a run. A run never reaches before the
   * session's own history, and without a usable baseline it starts at the last
   * entry already covered by a queued or committed block so shared/copied
   * history is never re-covered.
   */
  private rangeStartIndex(
    sessionId: string,
    branch: readonly { id: string }[],
    baseline: string | null,
    physicalEntries: readonly { id: string }[],
    header?: SessionHeader | null
  ): number {
    const ownedStart = this.ownedStartIndex(sessionId, branch, physicalEntries, header);
    if (baseline) {
      const baselineIndex = branch.findIndex((entry) => entry.id === baseline);
      if (baselineIndex >= 0) return Math.max(baselineIndex + 1, ownedStart);
    }
    if (ownedStart > 0) return ownedStart;
    const covered = this.coveredEntryIds(sessionId);
    let start = 0;
    for (let index = 0; index < branch.length; index += 1) {
      const entry = branch[index];
      if (entry && covered.has(entry.id)) start = index + 1;
    }
    return start;
  }

  /**
   * The last entry copied from a fork's parent: a known id, null when the fork
   * copied nothing, or undefined when this session has no recorded boundary.
   * Restored from disk once per process so a reload keeps the fork's ownership.
   * An unreadable or corrupt record throws; callers must fail closed instead of
   * inferring ownership.
   */
  private forkBoundary(sessionId: string): string | null | undefined {
    if (this.sessionBaselines.has(sessionId)) return this.sessionBaselines.get(sessionId);
    const stored = readLiveForkBaseline(sessionId);
    if (!stored) return undefined;
    this.sessionBaselines.set(sessionId, stored.baseline_entry_id);
    return stored.baseline_entry_id;
  }

  /**
   * Entry ids this session does not own. The stored copy point is the only
   * source of truth: a fork whose copy point is missing (no record, or an id
   * gone from a rebuilt file) throws so callers fail closed rather than
   * inferring ownership or claiming copied history. Null means the whole
   * history is owned, which only a session without a fork parent is.
   */
  private copiedEntryIds(
    sessionId: string,
    physicalEntries: readonly { id: string }[],
    header?: SessionHeader | null
  ): Set<string> | null {
    const boundary = this.forkBoundary(sessionId);
    if (boundary === undefined && header?.parentSession) {
      throw new LiveStoreError("not-found", "fork copy boundary is missing");
    }
    return copiedEntryIdsThrough(physicalEntries, boundary ?? null);
  }

  /** Index of the first branch entry this session owns, or the branch end. */
  private ownedStartIndex(
    sessionId: string,
    branch: readonly { id: string }[],
    physicalEntries: readonly { id: string }[],
    header?: SessionHeader | null
  ): number {
    const copied = this.copiedEntryIds(sessionId, physicalEntries, header);
    if (!copied) return 0;
    const index = branch.findIndex((entry) => !copied.has(entry.id));
    return index >= 0 ? index : branch.length;
  }

  /**
   * Index of the first citable entry this session owns that is neither
   * extracted nor queued, or -1 when coverage is complete.
   */
  private firstUncoveredOwnedIndex(
    sessionId: string,
    branch: readonly { id: string }[],
    eligible: ReadonlySet<string>,
    covered: ReadonlySet<string>,
    physicalEntries: readonly { id: string }[],
    header?: SessionHeader | null
  ): number {
    const copied = this.copiedEntryIds(sessionId, physicalEntries, header);
    const owned = copied ? new Set([...eligible].filter((id) => !copied.has(id))) : eligible;
    return uncoveredOwnedEntries({ branch, eligible: owned, covered }).firstIndex;
  }

  /** Entry ids already covered by a committed range or a queued block. */
  private coveredEntryIds(sessionId: string): Set<string> {
    return liveCoveredEntryIds(sessionId);
  }

  /**
   * Consume the prepared prefix captured for this physical owner and attach the
   * settled scope, but only when its final assistant is the run's raw last
   * native assistant. A mismatch means a stale tool round and is dropped.
   */
  private takeValidatedPreparedSnapshot(
    ctx: ExtensionContext,
    sessionId: string,
    nativeEntryIds: readonly string[],
    endEntryId: string
  ): LivePreparedPrefixSnapshot | undefined {
    let snapshot: LivePreparedPrefixSnapshot | undefined;
    try {
      snapshot = takeLivePreparedPrefix(sessionId);
    } catch {
      return undefined;
    }
    if (!snapshot) return undefined;
    if (!nativeAssistantMatches(snapshot.finalAssistant, ctx)) return undefined;
    snapshot.scope = {
      sessionId,
      startEntryId: nativeEntryIds[0] as string,
      endEntryId,
      nativeEntryIds: [...nativeEntryIds],
    };
    return snapshot;
  }

  /** Enable capture for a live-eligible owner and surface install issues once. */
  private enablePreparedCapture(ctx: ExtensionContext, sessionId: string): void {
    if (!this.captureInstall.installed) {
      this.warnCaptureIssue(ctx, this.captureInstall.reason);
    }
    // A missing resolved-options boundary is never fatal: a cold restore then
    // replays only the descriptor-carried request settings. Report it in the
    // log (not a notification) so the degraded fidelity is still visible.
    if (!this.resolvedInstall.installed) {
      logLiveExtraction(
        sessionId,
        "WARN",
        `resolved request options are not observable (${this.resolvedInstall.reason ?? "unknown"}); cold restores keep descriptor settings`
      );
    }
    if (!this.captureOwners.has(sessionId)) {
      try {
        setLivePreparedCaptureEnabled(sessionId, true);
        this.captureOwners.add(sessionId);
      } catch {
        this.warnCaptureIssue(ctx, "prepared capture enable failed");
        return;
      }
    }
    const status = getLivePreparedCaptureStatus(sessionId);
    if (!status.available) this.warnCaptureIssue(ctx, status.reason);
  }

  /** Warn at most once per content-free capture cause. */
  private warnCaptureIssue(ctx: ExtensionContext, reason: string | undefined): void {
    if (!reason || this.notifiedCaptureIssues.has(reason)) return;
    this.notifiedCaptureIssues.add(reason);
    try {
      ctx.ui.notify(`Live extraction prepared-prefix capture unavailable: ${reason}`, "warning");
    } catch {
      // UI disposal must not affect capture or persistence.
    }
  }

  /**
   * Surface an invalid file-wide boundary once. New source work pauses and
   * queued work is preserved; the pipeline reports the same blocker per block.
   */
  private warnSourceBoundaryIssue(ctx: ExtensionContext, message: string): void {
    if (this.notifiedBoundaryIssues.has(message)) return;
    this.notifiedBoundaryIssues.add(message);
    try {
      ctx.ui.notify(`Live extraction source boundary is invalid: ${message}`, "warning");
    } catch {
      // UI disposal must not affect the blocked state.
    }
  }

  /**
   * A missing, unreadable, or corrupt fork boundary blocks every ownership
   * decision: copied history is never inferred from dates or claimed wholesale.
   * Reported once per distinct fault so repeated settles cannot spam the user.
   */
  private warnForkBoundaryIssue(ctx: ExtensionContext, sessionId: string, error: unknown): void {
    const message = errorText(error);
    logLiveExtraction(
      sessionId,
      "ERROR",
      `Fork copy boundary is unusable; extraction blocked: ${message}`
    );
    const key = `fork-boundary:${message}`;
    if (this.notifiedBoundaryIssues.has(key)) return;
    this.notifiedBoundaryIssues.add(key);
    try {
      ctx.ui.notify(`Live extraction cannot use the fork copy boundary: ${message}`, "warning");
    } catch {
      // UI disposal must not affect the blocked state.
    }
  }

  /** A failed sidecar write preserves the block for source reconstruction. */
  private warnPreparedSnapshotFailure(ctx: ExtensionContext, _error: unknown): void {
    try {
      ctx.ui.notify(
        "Live extraction: prepared-prefix snapshot could not be saved; the block will reconstruct from source.",
        "warning"
      );
    } catch {
      // UI disposal must not affect persistence.
    }
  }

  requestProcessing(
    sessionId: string,
    ctx: ExtensionContext,
    retryFailed = false,
    shortenedContext = false
  ): void {
    if (this.disposed || !sessionId) return;
    this.activeContext = ctx;
    if (retryFailed) this.manualRetry.add(sessionId);
    if (shortenedContext) this.manualShortened.add(sessionId);
    if (this.running.has(sessionId)) {
      this.pending.add(sessionId);
      return;
    }
    this.running.add(sessionId);
    void this.runPass(sessionId, ctx);
  }

  requestExtractOne(
    sessionId: string,
    ctx: ExtensionContext,
    target?: string,
    expectedBlock?: LiveExplicitBlockExpectation
  ): void {
    if (this.disposed || !sessionId) return;
    this.activeContext = ctx;
    let blockId: string | null = null;
    try {
      if (target !== undefined) {
        blockId = loadLiveQueue(sessionId).blocks.some((block) => block.block_id === target)
          ? target
          : null;
        if (!blockId) {
          ctx.ui.notify(`Not a main-agent-live block: ${target}`, "warning");
          return;
        }
      } else {
        blockId = latestCommittedLiveBlockId(sessionId);
      }
    } catch {
      blockId = null;
    }
    if (!blockId) {
      try {
        ctx.ui.notify("No extracted main-agent-live block to reroll", "warning");
      } catch {
        // UI disposal must not affect the command result.
      }
      return;
    }
    // One manual request at a time: overwriting the pending slot would silently
    // drop a request the user already confirmed.
    const pendingManual = this.manualBlock.get(sessionId);
    if (pendingManual) {
      try {
        ctx.ui.notify(
          `A manual request for block ${pendingManual.blockId} is already pending; ` +
            `wait for it to run before requesting ${blockId}.`,
          "warning"
        );
      } catch {
        // UI disposal must not affect the command result.
      }
      return;
    }
    this.manualBlock.set(sessionId, {
      blockId,
      ...(expectedBlock !== undefined ? { expectedBlock } : {}),
    });
    this.requestProcessing(sessionId, ctx, false);
  }

  /**
   * Preserve a settled block durably when it cannot be enqueued yet. This is
   * claim-free: ownership contention must never discard a settled range.
   */
  private preservePendingBlock(
    sessionId: string,
    descriptor: LiveBlockDescriptor,
    prepared: LivePreparedPrefixSnapshot | undefined,
    backfill = false
  ): void {
    try {
      const usable =
        prepared !== undefined && validateLivePreparedSnapshot(prepared, descriptor).ok
          ? prepared
          : undefined;
      stashLivePendingBlock(sessionId, {
        descriptor,
        ...(usable !== undefined ? { prepared: usable } : {}),
        ...(backfill ? { backfill: true } : {}),
      });
      this.activeContext?.ui.notify(
        "Live extraction ownership is busy; the settled run is preserved and will be " +
          "queued at the next scheduling pass (resume, retry, or the next settled run).",
        "warning"
      );
    } catch (error) {
      logLiveExtraction(
        sessionId,
        "ERROR",
        `Failed to preserve settled run ${descriptor.block_id}: ${errorText(error)}`
      );
    }
  }

  /**
   * Enqueue preserved settled runs while this process owns the claim. Stops at
   * the first failure and reports it: nothing may jump a preserved run.
   */
  private drainPendingBlocks(sessionId: string, claim: ExtractionClaim): boolean {
    const sameBlockSource = (left: LiveBlockDescriptor, right: LiveBlockDescriptor): boolean =>
      left.block_id === right.block_id &&
      left.session_id === right.session_id &&
      left.source_session_file === right.source_session_file &&
      left.start_entry_id === right.start_entry_id &&
      left.end_entry_id === right.end_entry_id &&
      left.native_entry_ids.length === right.native_entry_ids.length &&
      left.native_entry_ids.every((id, index) => id === right.native_entry_ids[index]);
    let queuedIds = new Set<string>();
    try {
      queuedIds = new Set(loadLiveQueue(sessionId).blocks.map((block) => block.block_id));
    } catch {
      // An unreadable queue fails closed below when the enqueue is attempted.
    }
    const pending = readLivePendingBlocks(sessionId);
    for (const item of pending.items) {
      if (item.kind === "failure") {
        // The file still holds work nobody can read yet: keep it, and stop
        // here so nothing stashed after it can jump it in the queue.
        logLiveExtraction(
          sessionId,
          "ERROR",
          `Preserved block is unreadable: ${item.error.message}`
        );
        return false;
      }
      const block = item.block;
      const descriptor = block.descriptor;
      try {
        // A crash between the enqueue and the stash removal leaves the block in
        // both places. An identical queued copy means the drain already
        // succeeded and only the stash copy remains to clear; a conflicting
        // copy fails closed — nothing may jump it.
        if (queuedIds.has(descriptor.block_id)) {
          const existing = readLiveDescriptor(sessionId, descriptor.block_id);
          if (!sameBlockSource(existing, descriptor)) return false;
          removeLivePendingBlock(sessionId, descriptor.block_id);
          if (block.backfill) setLiveBackfillPending(sessionId, false, { claim });
          continue;
        }
        let extractionId: string | undefined;
        let toEnqueue = descriptor;
        if (block.prepared !== undefined) {
          try {
            extractionId = ensureLiveRun(sessionId, { claim }).extractionId;
            const effectiveDescriptor: LiveBlockDescriptor = {
              ...descriptor,
              extraction_id: extractionId,
            };
            writeLivePreparedSnapshot(
              effectiveDescriptor,
              block.prepared as LivePreparedPrefixSnapshot
            );
            toEnqueue = { ...effectiveDescriptor, prepared_snapshot: true };
          } catch {
            // Without a usable sidecar the block reconstructs from source.
            extractionId = undefined;
          }
        }
        enqueueLiveBlock(sessionId, toEnqueue, {
          claim,
          ...(extractionId ? { extractionId } : {}),
        });
        removeLivePendingBlock(sessionId, descriptor.block_id);
        if (block.backfill) setLiveBackfillPending(sessionId, false, { claim });
      } catch (error) {
        // Keep it preserved and stop: a later pass retries the enqueue.
        logLiveExtraction(
          sessionId,
          "ERROR",
          `Failed to enqueue preserved block ${descriptor.block_id}: ${errorText(error)}`
        );
        return false;
      }
    }
    return true;
  }

  /**
   * Opt-in recovery: enqueue the session's eligible uncovered history as one
   * backfill block. Normal runs are baseline-bounded and never extract turns
   * from before live extraction activated; this is the explicit way to recover
   * them, one block, with no overlap with already-covered ranges.
   */
  requestBackfill(sessionId: string, ctx: ExtensionContext): void {
    if (this.disposed || !sessionId) return;
    this.activeContext = ctx;
    const sessionPath = ctx.sessionManager.getSessionFile();
    if (!sessionPath) {
      ctx.ui.notify("No session file to backfill", "warning");
      return;
    }
    if (!this.config.enabled || !this.liveSelected(ctx)) {
      ctx.ui.notify("This session does not select main-agent-live extraction", "warning");
      return;
    }
    const parsed = parseSessionFile(sessionPath);
    if (parsed.header.id !== sessionId) {
      ctx.ui.notify("Cannot backfill: the session file does not match this session", "error");
      return;
    }
    if (!shouldSessionBeRetained(parsed.entries, this.config)) {
      ctx.ui.notify("Cannot backfill: this session does not allow retention", "warning");
      return;
    }
    const branch = ctx.sessionManager.getBranch();
    let eligibleIds: string[];
    try {
      eligibleIds = sourceEntryIdsAfterBoundary(
        ctx.sessionManager.getEntries(),
        branch.map((entry) => entry.id)
      );
    } catch (error) {
      ctx.ui.notify(`Cannot backfill: ${errorText(error)}`, "error");
      return;
    }
    const covered = this.coveredEntryIds(sessionId);
    const afterBoundary = new Set(eligibleIds);
    // Only entries this session owns: a fork never re-extracts copied history.
    let ownedStart: number;
    try {
      ownedStart = this.ownedStartIndex(
        sessionId,
        branch,
        ctx.sessionManager.getEntries(),
        parsed.header
      );
    } catch (error) {
      // An unreadable copy boundary may hide copied history; refuse the backfill.
      this.warnForkBoundaryIssue(ctx, sessionId, error);
      return;
    }
    const nativeEntryIds = branch
      .slice(ownedStart)
      .filter(
        (entry) =>
          afterBoundary.has(entry.id) &&
          (entry as unknown as SessionEntry).type === "message" &&
          !isProviderErrorEntry(entry as unknown as SessionEntry)
      )
      .map((entry) => entry.id)
      .filter((id) => !covered.has(id));
    if (nativeEntryIds.length === 0) {
      // Nothing to cover: the begin-only gate must not stay latched.
      this.backfillRequired.delete(sessionId);
      ctx.ui.notify("No uncovered history to backfill", "info");
      return;
    }
    this.backfillRequired.delete(sessionId);
    if (covered.size === 0) {
      // Nothing is extracted yet: the next settled run absorbs the history into
      // its own block, so the backfill rides that run's captured prefix.
      const claim = this.ensureClaim(sessionId);
      if (!claim) {
        ctx.ui.notify(
          "Live extraction ownership is busy; run the backfill again once it frees up",
          "warning"
        );
        return;
      }
      ensureLiveRun(sessionId, { claim });
      setLiveBackfillPending(sessionId, true, { claim });
      ctx.ui.notify(
        `Backfill queued: the next settled run will cover these ${nativeEntryIds.length} earlier ` +
          `entr${nativeEntryIds.length === 1 ? "y" : "ies"} in its own block.`,
        "info"
      );
      return;
    }
    const endEntryId = nativeEntryIds[nativeEntryIds.length - 1] as string;
    let chunk: ReturnType<typeof prepareLiveSourceChunk>;
    try {
      chunk = prepareLiveSourceChunk({
        entries: branch as unknown as SessionEntry[],
        entryIds: nativeEntryIds,
        config: this.config,
        boundaryId: endEntryId,
        fullFileEntries: ctx.sessionManager.getEntries() as unknown as SessionEntry[],
      });
    } catch (error) {
      ctx.ui.notify(`Cannot backfill: ${errorText(error)}`, "error");
      return;
    }
    const model = ctx.model;
    if (!model) {
      ctx.ui.notify("Cannot backfill: no model is active for this session", "warning");
      return;
    }
    const descriptor: LiveBlockDescriptor = {
      method: LIVE_EXTRACTION_METHOD,
      session_id: sessionId,
      source_session_file: sessionPath,
      block_id: liveBlockIdFor(sessionId, endEntryId),
      extraction_id: createExtractionId(new Date()),
      start_entry_id: nativeEntryIds[0] as string,
      end_entry_id: endEntryId,
      current_anchor_entry_id: branch.at(-1)?.id ?? endEntryId,
      native_entry_ids: nativeEntryIds,
      cwd: parsed.header.cwd,
      bank_id: sessionLiveBankId(sessionId) ?? this.config.bankId,
      source_chunk: chunk,
      request: {
        model: model.id,
        provider: model.provider,
        ...(model.api ? { api: model.api } : {}),
      },
      created_at: new Date().toISOString(),
    };
    try {
      this.pi.appendEntry(
        LIVE_EXTRACTION_ENTRY_TYPE,
        reserveLiveExtractionRecord({
          sessionId,
          blockId: descriptor.block_id,
          sourceAnchorEntryId: endEntryId,
          ...(ctx.sessionManager.getSessionId()
            ? { generationSessionId: ctx.sessionManager.getSessionId() as string }
            : {}),
          status: "queued",
          updatedAt: new Date().toISOString(),
        })
      );
    } catch {
      // The queue block still carries the anchor id for hydration.
    }
    const claim = this.ensureClaim(sessionId);
    if (!claim) {
      this.preservePendingBlock(sessionId, descriptor, undefined, true);
      return;
    }
    try {
      this.drainPendingBlocks(sessionId, claim);
      enqueueLiveBlock(sessionId, descriptor, { claim });
    } catch (error) {
      this.preservePendingBlock(sessionId, descriptor, undefined, true);
      logLiveExtraction(
        sessionId,
        "ERROR",
        `Failed to enqueue backfill block: ${errorText(error)}`
      );
      return;
    }
    try {
      setLiveBackfillPending(sessionId, false, { claim });
    } catch (error) {
      logLiveExtraction(sessionId, "WARN", `Backfill flag clear skipped: ${errorText(error)}`);
    }
    ctx.ui.notify(
      `Backfill queued: ${nativeEntryIds.length} uncovered entr${nativeEntryIds.length === 1 ? "y" : "ies"} will be extracted as one block.`,
      "info"
    );
    this.requestProcessing(sessionId, ctx, false);
  }

  private ensureClaim(sessionId: string): ExtractionClaim | null {
    const existing = this.claims.get(sessionId);
    if (existing) return existing;
    const acquired = acquireClaim(sessionId, createExtractionId(new Date()));
    if (acquired.status === "acquired") {
      this.claims.set(sessionId, acquired.claim);
      return acquired.claim;
    }
    // Busy or blocked: fail closed and preserve the existing work.
    this.activeContext?.ui.notify(
      acquired.status === "busy"
        ? "Live extraction is already running for this session; queued work is preserved."
        : `Live extraction ownership is blocked: ${acquired.message}`,
      "warning"
    );
    return null;
  }

  private releaseSessionClaim(sessionId: string): void {
    const claim = this.claims.get(sessionId);
    if (!claim) return;
    this.claims.delete(sessionId);
    try {
      releaseClaim(sessionId, claim);
    } catch {
      // The claim may already have been retired by recovery.
    }
  }

  private async runPass(sessionId: string, ctx: ExtensionContext): Promise<void> {
    const sessionPath = ctx.sessionManager.getSessionFile();
    const controller = new AbortController();
    this.controllers.set(sessionId, controller);
    try {
      const claim = this.ensureClaim(sessionId);
      if (!claim || !sessionPath) return;
      if (!this.drainPendingBlocks(sessionId, claim)) return;
      // Enrollment happens only when an attempt is actually eligible, inside
      // the queue pass: a paused or empty pass never records the default. The
      // first attempt enrolls before the guard reads the source, so the
      // selection check judges a real value instead of "unset". An explicit
      // (valid or malformed) selection is never overwritten. The append is
      // built from the CURRENT source file, not a cached manager snapshot, and
      // is skipped entirely when that source cannot be read or belongs to
      // another session. The write goes through `pi.appendEntry`, so it stays
      // inside this pass's protected lifecycle: a failed write aborts the pass
      // and preserves the queued work for a later retry.
      let warnedInvalidSelection = false;
      const enrollBeforeAttempt = (): void => {
        let entries: SessionEntry[];
        try {
          const current = parseSessionFile(sessionPath);
          if (current.header.id !== sessionId) {
            logLiveExtraction(
              sessionId,
              "WARN",
              "Source session identity changed before enrollment; skipping enrollment"
            );
            return;
          }
          entries = current.entries;
        } catch (error) {
          logLiveExtraction(
            sessionId,
            "WARN",
            `Cannot read saved live source before enrollment: ${errorText(error)}; skipping enrollment`
          );
          return;
        }
        const enrolled = enrollExtractionMethod(this.pi, entries, this.config);
        if (enrolled.status === "invalid" && !warnedInvalidSelection) {
          warnedInvalidSelection = true;
          logLiveExtraction(
            sessionId,
            "WARN",
            "Recorded extraction method is invalid; saved live work is blocked"
          );
        }
      };
      do {
        this.pending.delete(sessionId);
        const retryFailed = this.manualRetry.has(sessionId);
        this.manualRetry.delete(sessionId);
        const shortenedContext = this.manualShortened.has(sessionId);
        this.manualShortened.delete(sessionId);
        const explicit = this.manualBlock.get(sessionId);
        this.manualBlock.delete(sessionId);
        await processLiveQueue({
          sessionId,
          sessionPath,
          config: this.config,
          client: this.client,
          ctx,
          claim,
          signal: controller.signal,
          retryFailed,
          shortenedContext,
          ...(explicit ? { explicitBlockId: explicit.blockId } : {}),
          ...(explicit?.expectedBlock !== undefined
            ? { expectedExplicitBlock: explicit.expectedBlock }
            : {}),
          onUpdate: (record) => this.publishRecord(sessionId, record),
          getFrozenCapture: (blockId) => this.frozenCaptures.get(blockId),
          enrollBeforeAttempt,
        });
      } while (this.pending.has(sessionId) && !controller.signal.aborted && !this.disposed);
    } catch (error) {
      logLiveExtraction(sessionId, "ERROR", `Live queue pass failed: ${errorText(error)}`);
    } finally {
      this.controllers.delete(sessionId);
      this.running.delete(sessionId);
      this.releaseSessionClaim(sessionId);
    }
  }

  private publishRecord(sessionId: string, record: LiveDisplayRecord): void {
    // Persist and append the same merged record, so the displayed document does
    // not depend on whether hydration sees the native entry or the saved copy.
    const published = writeLiveDisplayRecord(sessionId, record);
    this.pruneFrozenCaptures(sessionId);
    const activeId = this.activeContext?.sessionManager.getSessionId();
    if (activeId !== sessionId) return;
    try {
      this.pi.appendEntry(LIVE_EXTRACTION_ENTRY_TYPE, published);
    } catch {
      // A late result must never append into a different foreground session.
    }
  }

  /**
   * Keep RAM captures bounded: a capture (cloned context plus the prepared
   * provider body) is only needed while its block is unfinished, or to reroll the
   * newest committed block. Everything else would retain a full prefix copy.
   * Only the publishing session's captures are considered: another session's
   * queued work or pending redo may still need its own warm capture.
   */
  private pruneFrozenCaptures(sessionId: string): void {
    if (this.frozenCaptures.size === 0) return;
    const live = new Set<string>();
    try {
      for (const block of loadLiveQueue(sessionId).blocks) {
        if (block.status !== "complete" || block.redo_pending === "redo") live.add(block.block_id);
      }
      const redoable = latestCommittedLiveBlockId(sessionId);
      if (redoable) live.add(redoable);
    } catch {
      // An unreadable queue may be mid-recovery; keep the captures.
      return;
    }
    for (const blockId of this.frozenCaptures.keys()) {
      if (this.captureSessions.get(blockId) !== sessionId) continue;
      if (live.has(blockId)) continue;
      this.frozenCaptures.delete(blockId);
      this.captureSessions.delete(blockId);
    }
  }

  pauseSession(sessionId: string): void {
    if (!sessionId) return;
    // Drop any in-RAM capture for this owner; the durable sidecar, if written,
    // remains available to a recovered block.
    clearLivePreparedCapture(sessionId);
    clearLiveResolvedOptions(sessionId);
    // Graceful pause leaves an in-flight block `running`; the next recovery
    // reconciles it back to `queued` so it resumes automatically in order.
    this.controllers.get(sessionId)?.abort();
  }

  dispose(): void {
    this.disposed = true;
    for (const sessionId of this.controllers.keys()) {
      this.controllers.get(sessionId)?.abort();
    }
    for (const [sessionId, claim] of this.claims) {
      try {
        releaseClaim(sessionId, claim);
      } catch {
        // Best-effort release.
      }
    }
    this.claims.clear();
    this.controllers.clear();
    this.frozenCaptures.clear();
    this.captureSessions.clear();
    this.runBaselines.clear();
    this.sessionBaselines.clear();
    this.manualBlock.clear();
    for (const sessionId of this.captureOwners) {
      try {
        setLivePreparedCaptureEnabled(sessionId, false);
      } catch {
        // Best-effort capture teardown.
      }
    }
    this.captureOwners.clear();
  }
}

/** Register the live-extraction runtime and return its public handle. */
export function registerLiveExtraction(
  options: RegisterLiveExtractionOptions
): LiveExtractionRuntime {
  // A replacement extension instance must not inherit an older runtime's
  // handlers, in-flight work, or claims.
  activeRuntime?.dispose();
  // Install the host capture broker before any session binding/rebuild so the
  // first main request is observable.
  const captureInstall = installLivePreparedCapture();
  // Install the resolved-options observer on the same narrow boundary so the
  // frozen capture carries the foreground's actual generation controls.
  const resolvedOptionsInstall = installLiveResolvedOptionsCapture();
  const runtime = new Runtime({ ...options, resolvedOptionsInstall }, captureInstall);
  activeRuntime = runtime;
  return runtime;
}

let activeRuntime: LiveExtractionRuntime | null = null;

/** The runtime registered by the active extension instance, if any. */
export function getActiveLiveRuntime(): LiveExtractionRuntime | null {
  return activeRuntime;
}
