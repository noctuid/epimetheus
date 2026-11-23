import { existsSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { HindsightClientWrapper } from "../client";
import type { Subcommand } from "../commands/types";
import type { HindsightConfig } from "../config";
import { updateSessionMetadata } from "../meta";
import { parseAndUpsertSession } from "../retention";
import { EXTRACTION_METHODS, type ExtractionMethod, getDefaultExtractionMethod } from "./config";
import type { ExtractionMetadataWriter } from "./enrollment";
import { getRecordedExtractionMethodResult } from "./method";
import { getActiveClaimDir, getActiveClaimPath } from "./store";

export function parseFreshOption(
  args: string,
  ctx: ExtensionContext,
  command: string
): boolean | null {
  const argument = args.trim();
  if (!argument) return false;
  if (argument === "--fresh") return true;
  ctx.ui.notify(`Usage: /hindsight ${command} [--fresh]`, "warning");
  return null;
}

/** Extract a retained custom session for local review, never importing. */
export function createExtractSessionSubcommand(
  client: HindsightClientWrapper | null,
  config: HindsightConfig,
  metadataWriter?: ExtractionMetadataWriter
): Subcommand {
  return {
    description: "Extract session memories for local review without importing; optional --fresh",
    handler: async (args: string, ctx: ExtensionContext) => {
      const fresh = parseFreshOption(args, ctx, "extract-session");
      if (fresh === null) return;
      if (!client) {
        ctx.ui.notify("Hindsight not configured", "error");
        return;
      }
      const sessionId = ctx.sessionManager.getSessionId();
      const sessionPath = ctx.sessionManager.getSessionFile();
      if (!sessionId || !sessionPath) {
        ctx.ui.notify("No session file found", "error");
        return;
      }
      await parseAndUpsertSession(sessionPath, sessionId, config, client, ctx, ctx.signal, {
        requirePending: false,
        extractOnly: true,
        fresh,
        metadataWriter,
      });
    },
  };
}

const EXTRACTION_METHOD_DESCRIPTIONS: Record<ExtractionMethod, string> = {
  retain: "Ordinary Hindsight Retain (server-side extraction)",
  "main-agent-live": "Main-agent live extraction (experimental)",
};

/**
 * Create the extraction-method subcommand.
 *
 * With no argument, shows the session's recorded method and the configured
 * default without enrolling the session or creating pending work. With a
 * method argument, persists an explicit selection (including switching back to
 * `retain`). Selection is refused while an extraction run owns the session so
 * late results cannot publish under the new selection.
 *
 * The selection is a session policy, not just an active-request lock. Every
 * extraction entry point must honor it; a selected custom method must never
 * silently fall back to ordinary Retain, including while `main-agent-live` is
 * idle or failed and on resume. Enforcing that dispatch is owned by the
 * extraction/gating code, not this command.
 */
export function createExtractionMethodSubcommand(
  pi: ExtensionAPI,
  config: HindsightConfig
): Subcommand {
  return {
    description: "Show or select the session extraction method",
    getArgumentCompletions: async (argumentPrefix: string) => {
      const prefix = argumentPrefix.trim();
      return EXTRACTION_METHODS.filter((method) => method.startsWith(prefix)).map((method) => ({
        label: method,
        value: method,
        description: EXTRACTION_METHOD_DESCRIPTIONS[method],
      }));
    },
    handler: async (args: string, ctx: ExtensionContext) => {
      const entries = ctx.sessionManager.getEntries();
      const sessionId = ctx.sessionManager.getSessionId();
      const defaultMethod = getDefaultExtractionMethod(config);
      const recorded = getRecordedExtractionMethodResult(entries);
      const requested = args.trim();

      if (!requested) {
        const recordedLabel =
          recorded.status === "valid"
            ? recorded.method
            : recorded.status === "invalid"
              ? `invalid (${JSON.stringify(recorded.value)})`
              : "none";
        const effectiveLabel =
          recorded.status === "valid"
            ? recorded.method
            : recorded.status === "invalid"
              ? "unresolved (invalid recorded value; extraction is blocked)"
              : `${defaultMethod} (default)`;
        ctx.ui.notify(
          [
            `Extraction method: ${effectiveLabel}`,
            `Recorded selection: ${recordedLabel}`,
            `Configured default: ${defaultMethod}`,
          ].join("\n"),
          recorded.status === "invalid" ? "warning" : "info"
        );
        return;
      }

      const valid = EXTRACTION_METHODS as readonly string[];
      if (!valid.includes(requested)) {
        ctx.ui.notify(
          `Unknown extraction method "${requested}". Valid: ${EXTRACTION_METHODS.join(", ")}.`,
          "error"
        );
        return;
      }
      const method = requested as ExtractionMethod;

      if (!sessionId) {
        ctx.ui.notify("Cannot select an extraction method: no session ID", "error");
        return;
      }

      if (recorded.status === "valid" && recorded.method === method) {
        ctx.ui.notify(`Extraction method already set to "${method}"`, "info");
        return;
      }

      if (existsSync(getActiveClaimDir(sessionId))) {
        ctx.ui.notify(
          `Cannot switch extraction method while an extraction run is active for this session. Claim: ${getActiveClaimPath(sessionId)}`,
          "warning"
        );
        return;
      }

      await updateSessionMetadata(pi, sessionId, entries, { extractionMethod: method }, config);

      const note =
        method === "retain"
          ? ""
          : " This method is experimental and may be unimplemented; extraction will fail explicitly rather than fall back to Retain until it is available.";
      ctx.ui.notify(`Extraction method set to "${method}".${note}`, "info");
    },
  };
}
