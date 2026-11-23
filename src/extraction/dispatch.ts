import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { HindsightClientWrapper } from "../client";
import type { HindsightConfig } from "../config";
import { parseSessionFile } from "../document";
import { writeLiveDisplayRecord } from "../live-extraction/display-store";
import { flushLiveImport } from "../live-extraction/import-publish";
import { getActiveLiveRuntime } from "../live-extraction/runtime";
import { resolveLiveExtractionId } from "../live-extraction/store";
import { hasPendingFlag } from "../queue";
import { readSessionState } from "../session-state";
import type { ExtractionMetadataWriter } from "./enrollment";
import { resolveExtractionMethod } from "./method";

export interface SessionIngestionOptions {
  requirePending?: boolean;
  autoFlush?: boolean;
  surfaceBlocks?: boolean;
  notifySuccess?: boolean;
  fresh?: boolean;
  extractOnly?: boolean;
  metadataWriter?: ExtractionMetadataWriter;
}

export interface SessionIngestionRequest {
  sessionPath: string;
  sessionId: string;
  config: HindsightConfig;
  client: HindsightClientWrapper;
  ctx: ExtensionContext;
  signal?: AbortSignal;
  options?: SessionIngestionOptions;
  retain: (options?: SessionIngestionOptions) => Promise<void>;
}

/** Dispatch authoritative source selection; custom methods never fall back to Retain. */
export async function dispatchSessionIngestion(request: SessionIngestionRequest): Promise<void> {
  const { sessionPath, sessionId, config, ctx, options, retain } = request;
  try {
    // Preserve retention-disable cleanup without opening a missing source or
    // starting any extraction. Committed custom artifacts are untouched.
    if (readSessionState(sessionId)?.retained === false && !options?.extractOnly) {
      await retain(options);
      return;
    }
    if (options?.requirePending && !options.fresh && !hasPendingFlag(sessionId)) {
      // A live session may still need a flush when a previous import receipt
      // needs its single status check.
      let hasLiveState = false;
      try {
        hasLiveState = resolveLiveExtractionId(sessionId) !== null;
      } catch {
        hasLiveState = true;
      }
      if (!hasLiveState) {
        if (!options.autoFlush || config.debug) ctx.ui.notify("No pending changes", "info");
        return;
      }
    }
    const { header, entries } = parseSessionFile(sessionPath);
    if (header.id !== sessionId) {
      throw new Error(
        `Session ID mismatch: expected ${sessionId} but session file header has ${header.id}`
      );
    }
    const resolution = resolveExtractionMethod(entries, config);
    if (resolution.status === "invalid") {
      throw new Error(
        "Invalid recorded extraction method; repair it with /hindsight extraction-method"
      );
    }
    const method = resolution.method;
    if (method === "retain") {
      if (options?.extractOnly) {
        ctx.ui.notify(
          "Select main-agent-live with /hindsight extraction-method before extracting for review",
          "warning"
        );
        return;
      }
      if (options?.requirePending && !options.fresh && !hasPendingFlag(sessionId)) {
        if (!options.autoFlush || config.debug) ctx.ui.notify("No pending changes", "info");
        return;
      }
      await retain({
        ...options,
        requirePending: options?.fresh ? false : options?.requirePending,
      });
      return;
    }
    // Live extraction never falls back to Retain.
    if (options?.fresh) {
      ctx.ui.notify(
        "Live historical replay is unsupported; main-agent-live only processes new settled turns and its saved queue",
        "warning"
      );
      return;
    }
    if (ctx.sessionManager.getSessionId() !== sessionId) {
      ctx.ui.notify(
        "Open the source session before retrying its main-agent-live extraction work",
        "warning"
      );
      return;
    }
    if (options?.extractOnly) {
      const runtime = getActiveLiveRuntime();
      if (!runtime) {
        ctx.ui.notify(
          "main-agent-live is selected but its runtime is not available in this process",
          "error"
        );
        return;
      }
      // Explicit extract-session retries failed/blocked work without importing.
      runtime.requestProcessing(sessionId, ctx, true);
      if (!options.autoFlush || config.debug || options.surfaceBlocks) {
        ctx.ui.notify("Processing saved main-agent-live work for local review (no import)", "info");
      }
      return;
    }
    // Flush/import path. The gate warns and defers when extraction work is
    // outstanding; it never imports an incomplete document.
    await flushLiveImport({
      sessionId,
      sessionPath,
      config,
      client: request.client,
      ctx,
      ...(request.signal ? { signal: request.signal } : {}),
      autoFlush: options?.autoFlush === true,
      onUpdate: (record) => writeLiveDisplayRecord(sessionId, record),
    });
  } catch (error) {
    ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
  }
}
