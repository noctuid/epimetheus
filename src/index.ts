/**
 * epimetheus extension entry point.
 *
 * Integrates Hindsight AI memory with pi coding agent using
 * turn-based flush with Hindsight's replace mode.
 */

import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { Box, type Component, Text } from "@earendil-works/pi-tui";
import type { RecallResponse } from "@vectorize-io/hindsight-client";
import { HindsightClientWrapper } from "./client";
import { registerCommands } from "./commands";
import { flushAllPending } from "./commands/session";
import {
  expandAutoRecallTagGroups,
  expandAutoRecallTags,
  loadConfig,
  type TagGroupInput,
  type TagsMatch,
  validateConfig,
} from "./config";
import { prefixLog, STATUS_ID } from "./constants";
import { getDataDir } from "./data-dir";
import { getLegacyDataDir, migrateDataDir } from "./data-dir-migration";
import { debugError, debugLog, debugWarn } from "./debug-log";
import { liveDisplayRecordsLoader } from "./live-extraction/display-store";
import { readExtractionPauseFlag } from "./live-extraction/pause";
import { registerLiveExtractionRenderers } from "./live-extraction/render";
import { registerLiveExtraction } from "./live-extraction/runtime";
import { getHindsightMeta, shouldSessionBeRetained, updateSessionMetadata } from "./meta";
import { shouldRetainMessage } from "./prepare";
import { evaluateActiveSessionProjectState, resolveProjectName } from "./project-config";
import { touchPendingFlag } from "./queue";
import { flushCurrentSession } from "./retention";
import {
  clearStartupReady,
  DegradedReasonKind,
  getDegradedReason,
  isOperationalReady,
  markStartupReady,
  resetRegisteredHindsightTools,
  resetRuntimeState,
  setActiveSessionProjectReady,
  setDegradedReason,
} from "./runtime-state";
import { refreshToolVisibility, registerTools } from "./tools";
import { clearProjectNameCache, extractParentSessionId, truncate } from "./utils";
import { getHindsightCompatibilityError } from "./version";

// Runtime toggle for recall display (overrides config)
let autoRecallDisplayOverride: boolean | null = null;

// Cache the current formatted recall for context-handler injection.
// Consumed once per turn by the context handler.
let lastRecallMessage: ReturnType<typeof formatRecallMessage> | null = null;

// Last recall details for the popup command — persists across turns
// (not consumed by the context handler like lastRecallMessage is).
let lastRecallDetails: RecallMessageDetails | null = null;

// Track the last compatibility warning so we don't spam session_start events.
let lastCompatibilityMessage: string | null = null;

/**
 * Reset module-level mutable state. Exported for testing only.
 *
 * `toolsRegistered` and `startupReadyPromise` are no longer module-level — they
 * are scoped to each extension-factory invocation (see `default`) so a
 * replacement runtime cannot inherit them. Those reset naturally when the
 * factory invocation ends; the shared runtime-state recorded here is reset via
 * {@link resetRuntimeState}.
 */
export function _resetState(): void {
  autoRecallDisplayOverride = null;
  lastRecallMessage = null;
  lastRecallDetails = null;
  lastCompatibilityMessage = null;
  resetRuntimeState();
  clearProjectNameCache();
}

/**
 * Register a context handler that filters legacy hindsight-recall
 * `custom_message` entries from LLM context. Used in disabled, invalid-config,
 * and unsupported-Pi modes; the enabled-mode context handler applies the same
 * filter while re-injecting the current recall.
 *
 * New recalls are persisted as `custom` entries, which Pi never projects into
 * LLM context. This filter remains so sessions containing entries created by
 * Epimetheus 0.6.1 or earlier can still be resumed safely.
 */
function registerRecallFilter(pi: ExtensionAPI): void {
  pi.on("context", async (event) => {
    const messages = event.messages as Array<{ customType?: string }>;
    const filtered = messages.filter((msg) => msg.customType !== "hindsight-recall");
    if (filtered.length !== messages.length) {
      return { messages: filtered } as Record<string, unknown>;
    }
  });
}

/**
 * True when the running Pi exposes `registerEntryRenderer()`. Newer Pi
 * versions (>= 0.80.5) support display-only `custom` session entries via
 * `pi.appendEntry()` + `registerEntryRenderer()`, which are never projected
 * into LLM context. Older Pi lacks this API and can only persist
 * `custom_message` entries (which DO enter LLM context and must be filtered).
 */
function supportsEntryRenderer(pi: ExtensionAPI): boolean {
  return typeof (pi as { registerEntryRenderer?: unknown }).registerEntryRenderer === "function";
}

/**
 * Data persisted in a display-only `hindsight-recall` custom entry. Only the
 * details needed to render are stored; the full fenced content and timestamp
 * are cached in memory for ephemeral re-injection each turn.
 */
interface RecallEntryData {
  details: RecallMessageDetails;
}

/**
 * Register the renderers for hindsight-recall display data.
 *
 * - The `custom_message` renderer renders legacy persisted recall messages from
 *   older sessions / older Pi versions.
 * - The `custom` entry renderer (only when Pi supports it) renders new
 *   display-only recall entries persisted via `pi.appendEntry()`.
 *
 * Both reuse the same collapsed/expanded components. The getDisplay callback
 * is consulted on every render() call, enabling dynamic show/hide when the
 * user toggles display at runtime.
 *
 * @param getDisplay - Returns whether recall messages should be visible
 */
function registerRecallRenderer(pi: ExtensionAPI, getDisplay: () => boolean): void {
  pi.registerMessageRenderer<RecallMessageDetails>(
    "hindsight-recall",
    (message, { expanded }, theme) => {
      const details = message.details;
      if (!details) return undefined;

      if (expanded) {
        return new RecallExpandedComponent(details, theme, getDisplay);
      }

      return new RecallCollapsedComponent(details, theme, getDisplay);
    }
  );

  if (supportsEntryRenderer(pi)) {
    pi.registerEntryRenderer<RecallEntryData>("hindsight-recall", (entry, { expanded }, theme) => {
      const details = entry.data?.details;
      if (!details) return undefined;

      if (expanded) {
        return new RecallExpandedComponent(details, theme, getDisplay);
      }

      return new RecallCollapsedComponent(details, theme, getDisplay);
    });
  }
}

export default function (pi: ExtensionAPI) {
  // Pi creates fresh extension registrations for each session replacement and
  // reload. `/new`, `/resume`, and `/fork` tear down the old session runtime and
  // may reuse the cached module factory when the cwd is unchanged; `/reload`
  // reloads extension modules and rebuilds the ExtensionRunner while retaining
  // the AgentSession. This factory can therefore run multiple times in one
  // process. To prevent a replacement instance from inheriting an older
  // runtime's state, all mutable registration/probe state is scoped to THIS
  // factory instance:
  //   - toolsRegistered and startupReadyPromise live here as locals, so a fresh
  //     instance never skips registerTools() (because an older instance
  //     registered) and never shares an in-flight probe (whose ctx would belong
  //     to a torn-down runtime).
  //   - the module-level runtime-state (registered tool names, readiness
  //     latches, degraded reason) is reset on entry so this instance never
  //     claims a registration/readiness recorded by an older runtime.
  autoRecallDisplayOverride = null;
  lastRecallMessage = null;
  lastRecallDetails = null;
  resetRuntimeState();
  let toolsRegistered = false;
  let startupReadyPromise: Promise<boolean> | null = null;

  // One-time data-dir migration (legacy <agentdir>/extensions/pi-hindsight →
  // <agentdir>/epimetheus). Runs before config load / new-dir creation so the
  // config and data the rest of the extension reads already lives in the new
  // location. Non-destructive copy; safe to run on every startup (a marker
  // file makes it a silent no-op once done).
  const migration = migrateDataDir();
  if (migration.action === "copied") {
    debugLog(
      prefixLog(
        `migrated data directory to ${getDataDir()} (copied from ${getLegacyDataDir()}). ` +
          `The legacy directory was left in place; remove it after verifying the migration.`
      )
    );
  } else if (migration.action === "warned" && migration.message) {
    debugWarn(migration.message);
  }

  // Load and validate config
  const { config, configPath, warning, envVars } = loadConfig();
  const validation = validateConfig(config);
  // A /hindsight extract-pause survives reloads; config/env still apply as well.
  if (readExtractionPauseFlag()) config.extractionPause = true;

  // Unsupported-Pi safety (feature-detected before any config handling).
  //
  // Pi versions before 0.80.5 lack `registerEntryRenderer()`, so they can only
  // persist `custom_message` entries — which ARE projected into LLM context. To
  // guarantee new auto-recall is NEVER persisted as a `custom_message` entry
  // (which would leak into context and require manual cleanup after uninstall),
  // we become disabled-mode-like on such Pi: only legacy recall filtering +
  // rendering are registered, with no tools, commands, client, retention, or
  // auto-recall. A session_start notification clearly warns that Pi >= 0.80.5
  // is required.
  if (!supportsEntryRenderer(pi)) {
    const unsupportedMsg =
      "Pi >= 0.80.5 is required for registerEntryRenderer support. " +
      "Running in a restricted mode: legacy hindsight-recall entries are still " +
      "filtered from LLM context and rendered, but tools, commands, retention, " +
      "and auto-recall are disabled.";
    debugWarn(prefixLog(unsupportedMsg));
    // Legacy recall filtering/rendering still register so old persisted
    // `custom_message` recall entries are kept out of context and displayed.
    registerRecallFilter(pi);
    registerRecallRenderer(pi, () => config.autoRecallDisplay);
    pi.on("session_start", async (_event, ctx) => {
      ctx.ui.setStatus(STATUS_ID, config.statusUnhealthy);
      ctx.ui.notify(prefixLog(unsupportedMsg), "warning");
    });
    return;
  }

  // Global disable check
  // Even when disabled, we register handlers to ensure:
  // 1. Legacy hindsight-recall custom messages are filtered from LLM context.
  // 2. Legacy message and modern custom-entry renderers display or hide persisted
  //    recall based on autoRecallDisplay.
  if (!config.enabled) {
    debugLog(prefixLog("disabled via config"));

    // Filter hindsight-recall messages from context
    registerRecallFilter(pi);

    // Register both recall renderers. autoRecallDisplayOverride is not consulted
    // because the toggle-display command is not registered in disabled mode.
    registerRecallRenderer(pi, () => config.autoRecallDisplay);

    // Live-extraction history stays visible even while disabled so saved work
    // can be reviewed; no capture/model work is registered.
    registerLiveExtractionRenderers(pi, {
      loadRecords: liveDisplayRecordsLoader,
      isPaused: () => config.extractionPause,
    });

    return;
  }

  let client: HindsightClientWrapper | null = null;

  if (warning) {
    debugWarn(warning);
  }
  if (validation.warnings && validation.warnings.length > 0) {
    for (const w of validation.warnings) {
      debugWarn(w);
    }
  }

  // Fail fast on invalid config: no client, tools, auto-retain, auto-recall,
  // metadata, session-state, or queue writes. Still register recall display
  // handlers and read-only /hindsight diagnostics so users can inspect why the
  // extension is unavailable.
  //
  // Previously the full handler set was still registered with a null client,
  // and session_start could append hindsight-meta / write session-state before
  // reaching the hasUsableConfig check.
  if (!validation.valid) {
    for (const error of validation.errors) {
      debugError(error);
    }
    // Classify the degraded reason for manual operational-command blocks so
    // the user is told exactly which config fields are invalid (never the old
    // generic catch-all, never detach-project-name advice).
    setDegradedReason({
      kind: DegradedReasonKind.GlobalConfig,
      message: "global config is invalid",
      errors: validation.errors,
    });
    pi.on("session_start", async (_event, ctx) => {
      ctx.ui.setStatus(STATUS_ID, config.statusUnhealthy);
    });
    registerRecallFilter(pi);
    registerRecallRenderer(pi, () => autoRecallDisplayOverride ?? config.autoRecallDisplay);
    registerCommands(
      pi,
      config,
      null,
      () => lastRecallDetails,
      () => autoRecallDisplayOverride,
      (value) => {
        autoRecallDisplayOverride = value;
      },
      () => false,
      {
        configPath,
        envVars,
        warning,
        validationWarnings: [...validation.errors, ...validation.warnings],
      }
    );
    return;
  }

  client = new HindsightClientWrapper(config);

  /**
   * Probe server reachability + version compatibility and update the status bar.
   *
   * This deliberately does not latch readiness, register tools, create
   * metadata, or update retain visibility. Callers decide what to do with the
   * boolean result. Compatibility warnings are deduped across probes.
   */
  async function probeStartupHealth(
    targetClient: HindsightClientWrapper | null,
    ctx: ExtensionContext
  ): Promise<boolean> {
    if (!targetClient) {
      setDegradedReason({
        kind: DegradedReasonKind.GlobalConfig,
        message: "no Hindsight client is configured (invalid global config)",
      });
      ctx.ui.setStatus(STATUS_ID, config.statusUnhealthy);
      return false;
    }
    // Verify server is reachable before querying version.
    const healthResult = await targetClient.healthCheck(ctx.signal);
    if (!healthResult.success) {
      setDegradedReason({
        kind: DegradedReasonKind.Server,
        message: `Hindsight server is unreachable: ${healthResult.error ?? "unknown error"}`,
      });
      ctx.ui.setStatus(STATUS_ID, config.statusUnhealthy);
      return false;
    }

    // Verify server version compatibility.
    const versionResult = await targetClient.getServerVersion(ctx.signal);
    const compatibilityError = versionResult.success
      ? getHindsightCompatibilityError(versionResult.version)
      : `Unable to query Hindsight server version: ${versionResult.error ?? "unknown error"}`;
    if (compatibilityError) {
      setDegradedReason({
        kind: DegradedReasonKind.Server,
        message: `Hindsight server version is incompatible: ${compatibilityError}`,
      });
      if (compatibilityError !== lastCompatibilityMessage) {
        ctx.ui.notify(compatibilityError, "warning");
        lastCompatibilityMessage = compatibilityError;
      }
      ctx.ui.setStatus(STATUS_ID, config.statusUnhealthy);
      return false;
    }

    // Server is healthy and compatible. Clear ONLY a server/version or
    // no-client global-config degraded reason here; the session_start handler
    // that called us owns project-name reasons (it re-evaluates and sets/clears
    // them immediately after this).
    const current = getDegradedReason();
    if (
      current?.kind === DegradedReasonKind.Server ||
      current?.kind === DegradedReasonKind.GlobalConfig
    ) {
      setDegradedReason(null);
    }
    ctx.ui.setStatus(STATUS_ID, config.statusHealthy);
    return true;
  }

  /**
   * Probe server health + version and update the readiness latch. Single-flight
   * so overlapping `session_start` callers share one probe pass.
   *
   * Readiness is re-enterable: there is no fast-path skip when already latched.
   * Every call probes and updates the latch (`true` on success, `false` on
   * failure via {@link clearStartupReady}) so that a later `session_start`
   * observing an unreachable/incompatible server re-enters the unified degraded
   * mode (all tools hidden, auto-recall/retain/flush skipped, operational
   * commands blocked). A subsequent healthy probe restores readiness.
   *
   * This helper must not perform session setup (metadata, tools, visibility,
   * startup flush) — that stays in `session_start`.
   */
  function ensureStartupReady(ctx: ExtensionContext): Promise<boolean> {
    // Single-flight: a concurrent session_start joins the in-flight probe.
    if (startupReadyPromise) return startupReadyPromise;

    startupReadyPromise = (async () => {
      try {
        const healthy = await probeStartupHealth(client, ctx);
        if (healthy) markStartupReady();
        else clearStartupReady();
        return healthy;
      } finally {
        // Clear so a failed attempt can be retried, and so a post-latch caller
        // never observes a stale resolved promise.
        startupReadyPromise = null;
      }
    })();
    return startupReadyPromise;
  }

  pi.on("session_start", async (event, ctx) => {
    // Pi catches and reports extension event errors, but the phase is otherwise
    // lost. Track it here so debug logs identify failures that can leave the
    // extension operational while preventing its lazy tool registration.
    let phase = "probing Hindsight server readiness";
    try {
      // session_start owns per-session setup. Health/version readiness is probed
      // every time (re-enterable): a failed probe re-enters the unified degraded
      // mode (startupReady=false → isOperationalReady=false → all tools hidden,
      // auto-recall/retain/flush skipped, operational commands blocked); a healthy
      // probe restores readiness. setup then runs on every session_start so
      // new/resumed sessions get their own metadata and tool visibility.
      const probeHealthy = await ensureStartupReady(ctx);
      if (!probeHealthy) {
        // Server unreachable/incompatible → unified degraded mode. Status was
        // already set unhealthy by probeStartupHealth. If tools were already
        // registered (e.g. from a prior healthy session_start), hide ALL of them
        // now that we've re-entered degraded mode (isOperationalReady() is false).
        // On a first-ever failed start, no tools are registered yet — tools
        // register lazily only on a healthy session_start, so there is nothing to
        // hide and no setActiveTools call. activeSessionProjectReady is left as-is;
        // the server failure is the degraded cause for this session.
        if (toolsRegistered) {
          refreshToolVisibility(pi, false);
        }
        return;
      }

      // Validate the active session's project-local config state BEFORE
      // enabling operational behavior (retain tool visibility, auto-mark metadata,
      // startup flush). An invalid/required-but-missing cwd-local project config
      // hard-fails the ACTIVE session through this degraded pathway: unhealthy
      // status, retain tool hidden, auto-retain skipped (see message_end), and no
      // startup flush. Diagnostic commands (/hindsight status, /hindsight
      // config) and the recovery command (/hindsight detach-project-name, which
      // is NOT in OPERATIONAL_SUBCOMMANDS) remain available. The flush path
      // (parseAndUpsertSession) re-validates freshly so flush-pending still
      // handles other sessions and catches files that disappeared later.
      phase = "evaluating the active session's project configuration";
      const entries = ctx.sessionManager.getEntries();
      const existingMeta = getHindsightMeta(entries);
      const sessionHeader = ctx.sessionManager.getHeader();
      const sessionCwd = sessionHeader?.cwd ?? ctx.cwd;
      const projectState = evaluateActiveSessionProjectState(sessionCwd, existingMeta);

      if (!projectState.ready) {
        // Active session is in failed project-local config state → single
        // degraded mode: unhealthy status, ALL Hindsight tools hidden (not just
        // retain), no auto-retain (message_end), no startup flush. Diagnostic
        // commands (/hindsight status, /hindsight config, /hindsight toggle-display,
        // /hindsight popup) and the recovery command (/hindsight detach-project-name,
        // which is NOT in OPERATIONAL_SUBCOMMANDS) remain available. The flush path
        // (parseAndUpsertSession) re-validates freshly per target session so
        // flush-pending still handles other sessions and catches files that
        // disappeared later.
        setActiveSessionProjectReady(false);
        setDegradedReason({
          kind: DegradedReasonKind.ProjectName,
          message: `active session's project name is unavailable: ${projectState.reason}`,
          projectNameRecovery: projectState.recovery,
          cwd: sessionCwd,
          configPath: projectState.configPath,
        });
        ctx.ui.setStatus(STATUS_ID, config.statusUnhealthy);
        const configPathStr =
          projectState.configPath ?? `${sessionCwd ?? "<cwd>"}/.pi/epimetheus/config.jsonc`;
        const projectRecoveryAdvice =
          projectState.recovery === "fix-config"
            ? `Fix ${configPathStr} (see \`/hindsight config\` for details).`
            : `Run \`/hindsight detach-project-name\` to stop requiring it, or fix ${configPathStr}.`;
        ctx.ui.notify(
          prefixLog(
            `Project config unavailable: ${projectState.reason}. ` +
              `Tools hidden and retention disabled for this session. ` +
              projectRecoveryAdvice
          ),
          "warning"
        );
        // Register hindsight tools once (per extension instance) so they can be
        // re-shown when the session recovers; then hide ALL of them via the
        // unified visibility refresh (isOperationalReady() is false here, so
        // refreshToolVisibility hides every owned hindsight_* tool).
        phase = "registering Hindsight tools";
        if (!toolsRegistered) {
          registerTools(pi, config, client);
          toolsRegistered = true;
        }
        phase = "refreshing Hindsight tool visibility";
        refreshToolVisibility(pi, false);
        return;
      }

      // Active session project name OK. Mirror this in the per-session latch so
      // message_end auto-retain and the retain tool visibility reflect the now-
      // healthy session (a prior failed session may have left it false).
      setActiveSessionProjectReady(true);
      // The session is operational (server probe succeeded + project name OK):
      // clear any prior degraded reason.
      setDegradedReason(null);

      // Auto-create session metadata if none exists, using retainSessionsByDefault
      // as the default retained state. This ensures every session has explicit
      // metadata, so toggle-retain and other commands work predictably.
      //
      // If a valid cwd-local project config exists for an unmarked session,
      // auto-mark usesProjectConfig:true so future flushes require it
      // (latest value wins, so an explicit false from /hindsight
      // detach-project-name survives — auto-mark only fires when the flag is
      // still undefined).
      phase = "writing session metadata";
      if (!existingMeta) {
        const sessionId = ctx.sessionManager.getSessionId();
        const updates: Partial<{ retained: boolean; usesProjectConfig: boolean }> = {
          retained: config.retainSessionsByDefault,
        };
        if (projectState.autoMark) updates.usesProjectConfig = true;
        await updateSessionMetadata(pi, sessionId, entries, updates, config);
      } else if (existingMeta.usesProjectConfig === undefined && projectState.autoMark) {
        // Existing session without an explicit usesProjectConfig flag. Auto-mark
        // true without touching pending (the flag affects future flushes and
        // auto-recall; the user can re-flush manually if they want retroactive tag correction).
        // Explicit user detach (usesProjectConfig:false) is preserved because
        // latest-wins only re-marks when the flag is still undefined.
        const sessionId = ctx.sessionManager.getSessionId();
        await updateSessionMetadata(pi, sessionId, entries, { usesProjectConfig: true }, config);
      }

      // Register hindsight tools once (per extension instance). Late
      // registration auto-activates the tools via refreshTools, so they are
      // visible from the first agent turn on. Idempotent — only the first
      // session_start reaching here with toolsRegistered false registers;
      // later session_starts skip this for tools but still run the per-session
      // metadata/visibility work.
      phase = "registering Hindsight tools";
      if (!toolsRegistered) {
        registerTools(pi, config, client);
        toolsRegistered = true;
      }
      // Refresh tool visibility for the unified operational state + this
      // session's retention flag. Operational here (startupReady latched and the
      // active-session project config just validated OK), so all registered tools
      // are shown except hindsight_retain when the session is not retained.
      phase = "refreshing Hindsight tool visibility";
      refreshToolVisibility(pi, shouldSessionBeRetained(entries, config));

      // On startup, optionally flush pending work across all sessions. This is
      // reason-gated to `session_start` only — it is a best-effort cleanup of old
      // pending sessions, not a readiness prerequisite.
      if (event.reason === "startup" && config.autoFlushPendingOn.includes("startup") && client) {
        phase = "flushing pending sessions";
        await flushAllPending(config, client, ctx, {
          notifyNoWork: false,
          autoFlush: true,
          metadataWriter: pi,
        });
      }
    } catch (error) {
      if (config.debug) {
        const details =
          error instanceof Error
            ? `${error.message}${error.stack ? `\n${error.stack}` : ""}`
            : String(error);
        debugError(
          prefixLog(`session_start failed during ${phase}:
${details}`)
        );
      }
      throw error;
    }
  });

  // Tools are registered lazily in the session_start success path (after
  // health + version checks pass), not at extension init. This means no
  // hindsight_* tool exists until the first healthy session_start (whenever
  // it occurs), and there is no init-time global setActiveTools hide call. Recall
  // filter/renderer and the /hindsight command are still registered now.

  // Register slash commands (pass getter/setter for runtime state)
  registerCommands(
    pi,
    config,
    client,
    () => lastRecallDetails,
    () => autoRecallDisplayOverride,
    (value) => {
      autoRecallDisplayOverride = value;
    },
    isOperationalReady,
    {
      configPath,
      envVars,
      warning,
      validationWarnings: validation.warnings,
    }
  );

  // Getter for current recall display state — used by dynamic renderers
  // to re-check toggle state on every render pass, enabling immediate
  // show/hide when the user toggles display.
  const getRecallDisplay = () => autoRecallDisplayOverride ?? config.autoRecallDisplay;

  // Register legacy-message and custom-entry recall renderers. Their dynamic
  // components check the runtime toggle on every render pass.
  registerRecallRenderer(pi, getRecallDisplay);

  // Register the main-agent-live runtime. Capture/model work is only scheduled
  // while the extension is healthy and the session selects this method.
  if (client) {
    registerLiveExtraction({ pi, config, client, isReady: isOperationalReady });
  }
  registerLiveExtractionRenderers(pi, {
    loadRecords: liveDisplayRecordsLoader,
    isPaused: () => config.extractionPause,
  });

  // Auto-recall on before_agent_start.
  // Always performs recall and caches the result (recallMessage + details) for the
  // context handler to re-inject. Persistence happens there, not here: on Pi with
  // entry-renderer support the context handler appends a display-only custom entry,
  // so before_agent_start never returns a custom_message to persist.
  pi.on("before_agent_start", async (event, ctx: ExtensionContext) => {
    // Only user-started runs carry a prompt to recall from; custom-message
    // runs have none. Matching `"custom"` (rather than requiring `"user"`)
    // also keeps events without the discriminant on the user path.
    if (event.messageType === "custom") return;
    if (!client || !config.autoRecallEnabled) return;

    // session_start is awaited before the first prompt in current Pi (interactive,
    // print, and RPC), so by the time before_agent_start fires, startup readiness
    // and the active session's project-name state have already been evaluated.
    // Only check the unified operational state here and return if degraded —
    // never probe or mutate readiness from before_agent_start (that risks
    // surprising first-prompt side effects and is session_start's job). If the
    // session is degraded (server unreachable/incompatible, or required-but-
    // missing/invalid cwd-local project config), auto-recall is skipped for this
    // turn; the first turn after recovery will recall.
    if (!isOperationalReady()) return;

    // Use event.prompt directly — available before the user message is
    // persisted to the session (fixes first-message recall).
    const query = event.prompt;
    if (!query) return;

    // Call shared recall helper
    const header = ctx.sessionManager.getHeader();
    const sessionId = ctx.sessionManager.getSessionId();
    // sessionId is always available by before_agent_start (set during session_start),
    // so this guard is purely defensive and not practically reachable
    if (!sessionId) {
      ctx.ui.notify(prefixLog("auto-recall skipped: no active session"), "warning");
      return;
    }
    const sessionCwd = header?.cwd ?? ctx.cwd;
    const parentSessionId = extractParentSessionId(header?.parentSession);
    const existingMeta = getHindsightMeta(ctx.sessionManager.getEntries());
    // Defensive-only: session_start already validated the active session's
    // project config before operational auto-recall can run. This catches an
    // unexpected mid-session file/state change without probing or mutating
    // readiness from before_agent_start.
    const projectNameResolution = resolveProjectName(sessionCwd, existingMeta?.usesProjectConfig);
    if (!projectNameResolution.ok) {
      // Clear stale recall cache so /hindsight popup and status don't show a
      // previous turn's recall for a prompt where auto-recall was skipped.
      lastRecallMessage = null;
      lastRecallDetails = null;
      ctx.ui.notify(prefixLog(`auto-recall skipped: ${projectNameResolution.error}`), "warning");
      return;
    }
    const result = await doAutoRecall(
      query,
      ctx.signal,
      sessionId,
      sessionCwd,
      projectNameResolution.projectName,
      parentSessionId
    );
    if (result?.error) {
      ctx.ui.notify(prefixLog(`auto-recall failed: ${result.error}`), "warning");
    } else if (result?.recallMessage) {
      lastRecallMessage = result.recallMessage;
      lastRecallDetails = result.recallMessage.details;
      // The context handler consumes this cache, optionally persists its display
      // details, and injects its fenced content for the current turn.
    }
  });

  // Filter legacy persisted recalls, optionally persist current display data,
  // and inject the current recall as the configured role for this turn.
  pi.on("context", async (event, ctx: ExtensionContext) => {
    const messages = event.messages as Array<{
      role: string;
      content?: unknown;
      customType?: string;
    }>;

    // Keep legacy persisted recall messages out of LLM context.
    const filteredMessages = messages.filter((msg) => msg.customType !== "hindsight-recall");
    const hadRecallMessages = filteredMessages.length !== messages.length;

    // Consume once so repeated context events cannot duplicate persistence or injection.
    const cachedRecall = lastRecallMessage;
    lastRecallMessage = null; // Clear after reading (consume once per turn)
    if (cachedRecall) {
      lastRecallDetails = cachedRecall.details;
      if (config.autoRecallPersist) {
        const entryData: RecallEntryData = { details: cachedRecall.details };
        try {
          pi.appendEntry("hindsight-recall", entryData);
        } catch (error) {
          const details = error instanceof Error ? error.message : String(error);
          debugError(prefixLog(`failed to persist auto-recall display entry: ${details}`));
          ctx.ui.notify(
            prefixLog("could not persist auto-recall display; recall is still active this turn"),
            "warning"
          );
        }
      }
      // Content must be in the format expected by the provider:
      // - user role: string or content array (pi's convertToLlm handles both)
      // - assistant role: content array [{ type: "text", text: "..." }] (plain string
      //   would fail because provider SDKs expect .flatMap on assistant content)
      const recallContent =
        config.autoRecallRole === "assistant"
          ? [{ type: "text", text: cachedRecall.content }]
          : cachedRecall.content;
      const recallMessage: Record<string, unknown> = {
        role: config.autoRecallRole,
        content: recallContent,
        timestamp: cachedRecall.timestamp,
      };
      return { messages: [...filteredMessages, recallMessage] } as Record<string, unknown>;
    }

    // If we filtered out recall messages but didn't re-inject, return filtered array
    if (hadRecallMessages) {
      return { messages: filteredMessages } as Record<string, unknown>;
    }
  });

  // Mark sessions as dirty on message_end event
  pi.on("message_end", async (event, ctx: ExtensionContext) => {
    if (!config.autoRetainEnabled || !isOperationalReady()) return;

    const sessionId = ctx.sessionManager.getSessionId();
    if (!sessionId) {
      ctx.ui.notify(prefixLog("auto-retain skipped: no active session"), "warning");
      return;
    }

    // Check if session is retained
    const entries = ctx.sessionManager.getEntries();
    if (!shouldSessionBeRetained(entries, config)) return;

    // event.message is AgentMessage union (many types). Cast to Record for processing.
    const message = event.message as unknown as Record<string, unknown> | undefined;
    if (!message) return;

    // Check if this message type should be retained
    if (!shouldRetainMessage(message, config.retainContent, config.toolFilter)) return;

    // Touch the pending marker — session needs re-upsert on next flush
    const result = touchPendingFlag(sessionId);
    if (!result.success) {
      ctx.ui.notify(`Failed to queue session for retention: ${result.error}`, "warning");
    }
  });

  /** Auto-flush: suppresses transient block notifications unless debug mode is on. */
  const autoFlush = async (ctx: ExtensionContext): Promise<void> => {
    if (!client || !isOperationalReady()) return;
    const sessionId = ctx.sessionManager.getSessionId();
    const sessionPath = ctx.sessionManager.getSessionFile();
    if (!sessionId || !sessionPath) return;
    await flushCurrentSession(sessionId, sessionPath, config, client, ctx, ctx.signal, {
      autoFlush: true,
      metadataWriter: pi,
    });
  };

  /**
   * Return an {@link ExtensionContext} whose `ui.notify` calls for `warning`
   * and `error` levels are also echoed to the console (via `console.warn` /
   * `console.error`). Used for `session_shutdown` with `reason: "quit"`, where
   * pi stops the TUI before running shutdown handlers — so `ctx.ui.notify`
   * warnings (extra-context guard, retention disabled, parse warnings, upsert/
   * queue failures) are no longer visible. `info`-level notifications are not
   * echoed, so quit stays quiet for success/no-work unless `debug: true` already
   * surfaces them through the normal notify path.
   *
   * All other `ctx`/`ui` members pass through unchanged. Uses a Proxy, not a
   * clone, so prototype-backed members on the real ExtensionContext are kept.
   */
  const withWarningErrorConsoleEcho = (ctx: ExtensionContext): ExtensionContext => {
    const echoUi = new Proxy(ctx.ui as object, {
      get(target, prop, receiver) {
        if (prop === "notify") {
          const notify = Reflect.get(target, "notify", target) as (
            message: string,
            level?: "info" | "warning" | "error"
          ) => void;
          return (message: string, level?: "info" | "warning" | "error") => {
            notify(message, level);
            if (level === "warning") {
              debugWarn(prefixLog(message));
            } else if (level === "error") {
              debugError(prefixLog(message));
            }
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    return new Proxy(ctx as object, {
      get(target, prop, receiver) {
        if (prop === "ui") {
          return echoUi;
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as ExtensionContext;
  };

  /**
   * Return a wrapped {@link ExtensionContext} plus a `replay()` function. The
   * wrapped ctx buffers `ui.notify` calls instead of emitting them immediately.
   * Used for `session_compact`, where synchronous `ctx.ui.notify` feedback can
   * be swallowed by the compact transition — calling `replay()` on the next
   * tick (once the TUI has settled) re-emits the buffered notifications through
   * the real `ctx.ui.notify`.
   *
   * Only `notify` is intercepted; every other `ui`/`ctx` member passes through
   * unchanged (Proxy-based, so prototype-backed members are preserved). The
   * flush itself still runs synchronously and performs its real work (upsert /
   * queue drain) — only the notifications are deferred.
   */
  const withNotifyCapture = (
    ctx: ExtensionContext
  ): { ctx: ExtensionContext; replay: () => void } => {
    const captured: Array<{ message: string; level?: "info" | "warning" | "error" }> = [];
    const captureUi = new Proxy(ctx.ui as object, {
      get(target, prop, receiver) {
        if (prop === "notify") {
          return (message: string, level?: "info" | "warning" | "error") => {
            captured.push({ message, level });
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const captureCtx = new Proxy(ctx as object, {
      get(target, prop, receiver) {
        if (prop === "ui") {
          return captureUi;
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as ExtensionContext;
    return {
      ctx: captureCtx,
      replay: () => {
        for (const { message, level } of captured) {
          ctx.ui.notify(message, level);
        }
      },
    };
  };

  // Flush queues and reset recall cache on session switch (/new, /resume)
  pi.on("session_before_switch", async (_event, ctx: ExtensionContext) => {
    lastRecallMessage = null;
    lastRecallDetails = null;
    if (config.autoFlushSessionOn.includes("switch")) {
      await autoFlush(ctx);
    }
  });

  // Flush queues and reset recall cache before forking (/fork, /clone)
  pi.on("session_before_fork", async (_event, ctx: ExtensionContext) => {
    lastRecallMessage = null;
    lastRecallDetails = null;
    if (config.autoFlushSessionOn.includes("fork")) {
      await autoFlush(ctx);
    }
  });

  // Flush queues and reset recall cache before navigating in the session tree
  // (/navigate-tree). Like switch/fork, the active session is about to change,
  // so pending work is flushed first. Off by default; enabled via
  // autoFlushSessionOn including "tree". Uses auto-flush semantics: routine
  // block/not-retained warnings and success/no-work are suppressed unless
  // debug; true errors still surface.
  pi.on("session_before_tree", async (_event, ctx: ExtensionContext) => {
    lastRecallMessage = null;
    lastRecallDetails = null;
    if (config.autoFlushSessionOn.includes("tree")) {
      await autoFlush(ctx);
    }
  });

  // Flush queues after compaction. The compact transition can swallow
  // synchronous `ctx.ui.notify` feedback, so notifications emitted during the
  // flush are captured and replayed via the real `ctx.ui.notify` on the next
  // tick, once the TUI has settled. Compact uses auto-flush notification
  // semantics: success, no-work, and block/not-retained warnings are suppressed
  // unless `debug: true` (compaction is not a final-chance event like `/quit`).
  pi.on("session_compact", async (_event, ctx: ExtensionContext) => {
    if (!config.autoFlushSessionOn.includes("compact") || !client || !isOperationalReady()) return;
    const sessionId = ctx.sessionManager.getSessionId();
    const sessionPath = ctx.sessionManager.getSessionFile();
    if (!sessionId || !sessionPath) return;
    const { ctx: captureCtx, replay } = withNotifyCapture(ctx);
    await flushCurrentSession(sessionId, sessionPath, config, client, captureCtx, ctx.signal, {
      autoFlush: true,
      metadataWriter: pi,
    });
    // Replay captured notifications after the handler unwinds so they reach a
    // settled TUI instead of being swallowed mid-compact.
    setTimeout(replay, 0);
  });

  // Flush queues on session shutdown (reload/quit only).
  // For new/resume/fork, session_before_switch or session_before_fork already flushed.
  //
  // reload: auto-flush the current active session (notifications suppressed unless debug).
  // quit: two configurable modes —
  //   - `autoFlushPendingOn` includes "quit" (default): run the flush-pending flow
  //     across all sessions. pi stops the TUI before shutdown handlers, so warning/error
  //     notifications are mirrored to the console so blocking/failure feedback is visible.
  //   - else if `autoFlushSessionOn` includes "quit": flush only the current active
  //     session with console-mirrored warnings/errors.
  //   If "quit" is in both, pending takes precedence and the active-session flush is
  //     skipped to avoid duplicate work (see config validation warning).
  pi.on("session_shutdown", async (event, ctx: ExtensionContext) => {
    if (event.reason === "new" || event.reason === "resume" || event.reason === "fork") return;
    // `/reload` rebuilds the ExtensionRunner and its tool registry from scratch
    // (agent-session reload() → _buildRuntime). In real Pi the fresh runner
    // re-runs this factory (`default(pi)`) with fresh local state and a
    // runtime-state reset, so no explicit latch clearing is needed here. The
    // defensive reset below is kept for the same-instance (reused `pi`) reload
    // case and for consistency with the factory-entry reset: it clears the
    // idempotency latch locally and the runtime-state registered record so the
    // next session_start re-registers against the (possibly rebuilt) registry
    // rather than leaving the fresh registry without any hindsight_* tools.
    if (event.reason === "reload") {
      toolsRegistered = false;
      resetRegisteredHindsightTools();
    }
    if (!client || !isOperationalReady()) return;
    if (event.reason === "reload") {
      if (!config.autoFlushSessionOn.includes("reload")) return;
      const sessionId = ctx.sessionManager.getSessionId();
      const sessionPath = ctx.sessionManager.getSessionFile();
      if (!sessionId || !sessionPath) return;
      await flushCurrentSession(sessionId, sessionPath, config, client, ctx, ctx.signal, {
        autoFlush: true,
        metadataWriter: pi,
      });
      return;
    }
    if (event.reason === "quit") {
      if (config.autoFlushPendingOn.includes("quit")) {
        await flushAllPending(config, client, ctx, {
          notifyNoWork: false,
          ctxWrapper: withWarningErrorConsoleEcho,
          metadataWriter: pi,
        });
        return;
      }
      if (config.autoFlushSessionOn.includes("quit")) {
        const sessionId = ctx.sessionManager.getSessionId();
        const sessionPath = ctx.sessionManager.getSessionFile();
        if (!sessionId || !sessionPath) return;
        const flushCtx = withWarningErrorConsoleEcho(ctx);
        await flushCurrentSession(sessionId, sessionPath, config, client, flushCtx, ctx.signal, {
          autoFlush: false,
          surfaceBlocks: true,
          metadataWriter: pi,
        });
      }
    }
  });

  /**
   * Perform auto-recall with the given query for before_agent_start.
   *
   * @param query - The user's query text (will be truncated)
   * @param signal - AbortSignal for cancellation
   * @returns Recall message, failure details, or null when no results are found
   */
  async function doAutoRecall(
    query: string,
    signal: AbortSignal | undefined,
    sessionId: string,
    sessionCwd: string,
    projectName: string,
    parentSessionId?: string
  ): Promise<AutoRecallResult> {
    // Expand recall tag placeholders with the same project name used for flushing.
    const placeholderParams = {
      sessionId,
      sessionCwd,
      parentSessionId,
      projectName,
    };
    const expandedTags = expandAutoRecallTags(config.autoRecallTags, placeholderParams);
    const expandedTagGroups = expandAutoRecallTagGroups(
      config.autoRecallTagGroups,
      placeholderParams
    );
    const recallConfig: AutoRecallConfig = {
      recallMaxQueryChars: config.recallMaxQueryChars,
      autoRecallTypes: config.autoRecallTypes,
      recallPromptPreamble: config.recallPromptPreamble,
      autoRecallShowDateTime: config.autoRecallShowDateTime,
      autoRecallTags: expandedTags,
      autoRecallTagsMatch: config.autoRecallTagsMatch,
      autoRecallTagGroups: expandedTagGroups,
    };
    // Clear stale recall on error/no-results (doAutoRecallImpl calls cacheDetails(null))
    return doAutoRecallImpl(client, query, signal, recallConfig, (details) => {
      lastRecallMessage = null;
      lastRecallDetails = details;
    });
  }
}

/**
 * Custom component for rendering collapsed recall messages.
 * Dynamically checks the runtime display toggle on every render() call,
 * so toggling display immediately shows/hides the message content.
 */
class RecallCollapsedComponent implements Component {
  constructor(
    private details: RecallMessageDetails,
    private theme: Theme,
    private getDisplay: () => boolean
  ) {}

  invalidate(): void {}

  render(width: number): string[] {
    if (!this.getDisplay()) {
      return [];
    }

    const th = this.theme;
    const text =
      th.fg("accent", "\ud83e\udde0 Hindsight recalled ") +
      th.fg("muted", `${this.details.count} ${this.details.count === 1 ? "memory" : "memories"}`) +
      " " +
      th.fg("dim", `[${this.details.snippet}]`);
    const box = new Box(1, 1, (t) => th.bg("customMessageBg", t));
    box.addChild(new Text(text, 0, 0));
    return [...box.render(width)];
  }
}

/**
 * Custom component for rendering expanded recall messages with full-width separators.
 * Separators stretch to fill the terminal width, like tool block borders.
 * Dynamically checks the runtime display toggle on every render() call,
 * so toggling display immediately shows/hides the message content.
 */
class RecallExpandedComponent implements Component {
  constructor(
    private details: RecallMessageDetails,
    private theme: Theme,
    private getDisplay: () => boolean
  ) {}

  invalidate(): void {}

  render(width: number): string[] {
    if (!this.getDisplay()) {
      return [];
    }

    const th = this.theme;
    // Build content with full-width separators inside a Box with customMessageBg
    const box = new Box(1, 1, (t) => th.bg("customMessageBg", t));

    const contentWidth = Math.max(1, width - 2); // 2 = Box paddingX * 2
    const title =
      th.fg("accent", "\ud83e\udde0 Hindsight recalled ") +
      th.fg("muted", `${this.details.count} ${this.details.count === 1 ? "memory" : "memories"}`);
    const separator = th.fg("dim", "\u2500".repeat(contentWidth));

    box.addChild(new Text(title, 0, 0));
    box.addChild(new Text(separator, 0, 0));
    box.addChild(new Text(this.details.memories, 0, 0));
    box.addChild(new Text(separator, 0, 0));

    return [...box.render(width)];
  }
}

/**
 * Recall details stored in display entries and used by the popup.
 * Exported for testing.
 */
export interface RecallMessageDetails {
  count: number;
  snippet: string;
  memories: string;
}

/**
 * Format recall results for ephemeral injection and persisted display details.
 * Precondition: results must be non-empty (caller checks results.length > 0).
 *
 * Memory context fencing format inspired by Hermes + Hindsight:
 * <hindsight_memories>
 * {preamble}
 *
 * {date/time if enabled}
 * {memories}
 * </hindsight_memories>
 *
 * The preamble IS the configurable system note that appears at the top.
 * By default, it contains the combined Hermes/Hindsight wording.
 *
 * Exported for testing.
 */
export function formatRecallMessage(
  results: RecallResponse["results"],
  preamble: string,
  showDateTime: boolean
): {
  content: string;
  timestamp: number;
  details: RecallMessageDetails;
} {
  const memories = results.map((r) => r.text).join("\n\n---\n\n");

  // Build content with preamble first, then optional date/time, then memories
  const innerParts: string[] = [];

  // Preamble is the configurable system note (appears at top)
  innerParts.push(preamble);

  if (showDateTime) {
    const now = new Date();
    const weekday = new Intl.DateTimeFormat("en-US", { weekday: "long" }).format(now);
    const dateStr =
      weekday +
      ", " +
      now.getFullYear() +
      "-" +
      String(now.getMonth() + 1).padStart(2, "0") +
      "-" +
      String(now.getDate()).padStart(2, "0");
    const timeStr = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
    // Get timezone abbreviation (e.g., "EST", "PST", "UTC")
    const timeZone =
      new Intl.DateTimeFormat("en-US", { timeZoneName: "short" })
        .formatToParts(now)
        .find((p) => p.type === "timeZoneName")?.value ?? "";
    innerParts.push(`Current date and time: ${dateStr} ${timeStr} ${timeZone}`.trim());
  }

  innerParts.push(memories);

  // Wrap in hindsight_memories tags
  const content = `<hindsight_memories>
${innerParts.join("\n\n")}
</hindsight_memories>`;

  // Build details for custom renderer
  const count = results.length;
  const snippet = truncate(
    results
      .slice(0, 3)
      .map((r) => r.text)
      .join(" \u00b7 "),
    200
  );

  return {
    content,
    timestamp: Date.now(),
    details: { count, snippet, memories },
  };
}

/**
 * Options for the recall client wrapper.
 * Minimal interface for dependency injection in testing.
 */
export interface RecallClient {
  recall: (
    options: {
      query: string;
      types?: ("world" | "experience" | "observation")[];
      tags?: string[];
      tagsMatch?: TagsMatch;
      tagGroups?: TagGroupInput[];
    },
    signal: AbortSignal | undefined
  ) => Promise<{
    success: boolean;
    response?: RecallResponse;
    error?: string;
  }>;
}

/**
 * Options for auto-recall configuration.
 */
export interface AutoRecallConfig {
  recallMaxQueryChars: number;
  autoRecallTypes: ("world" | "experience" | "observation")[] | null;
  recallPromptPreamble: string;
  autoRecallShowDateTime: boolean;
  autoRecallTags: string[] | null;
  autoRecallTagsMatch: TagsMatch;
  autoRecallTagGroups: TagGroupInput[] | null;
}

type AutoRecallResult =
  | { recallMessage: ReturnType<typeof formatRecallMessage>; error?: undefined }
  | { recallMessage?: undefined; error: string }
  | null;

/**
 * Perform auto-recall with the given query.
 *
 * @param client - The Hindsight client wrapper (or mock for testing)
 * @param query - The user's query text (will be truncated)
 * @param signal - AbortSignal for cancellation
 * @param config - Recall configuration
 * @param cacheDetails - Callback to cache recall details (receives null on no results)
 * @returns Recall message, failure details, or null when no results are found
 *
 * Exported for testing.
 */
export async function doAutoRecallImpl(
  client: RecallClient | null,
  query: string,
  signal: AbortSignal | undefined,
  config: AutoRecallConfig,
  cacheDetails: (details: RecallMessageDetails | null) => void
): Promise<AutoRecallResult> {
  if (!client) return null;

  // Truncate query safely (handles multi-byte Unicode)
  const truncatedQuery = truncate(query, config.recallMaxQueryChars);

  try {
    // Create a fallback signal if none provided
    const abortSignal = signal ?? new AbortController().signal;
    const result = await client.recall(
      {
        query: truncatedQuery,
        types: config.autoRecallTypes ?? undefined,
        tags: config.autoRecallTags ?? undefined,
        tagsMatch:
          config.autoRecallTags || config.autoRecallTagsMatch === "exact"
            ? config.autoRecallTagsMatch
            : undefined,
        tagGroups: config.autoRecallTagGroups ?? undefined,
      },
      abortSignal
    );

    if (!result.success) {
      debugWarn("Auto-recall failed:", result.error);
      cacheDetails(null);
      return { error: result.error ?? "unknown error" };
    }

    const response = result.response;
    const results = response?.results ?? [];

    if (results.length > 0) {
      const recallMessage = formatRecallMessage(
        results,
        config.recallPromptPreamble,
        config.autoRecallShowDateTime
      );
      // Cache recall details for show-recall command
      cacheDetails(recallMessage.details);
      return { recallMessage };
    }

    cacheDetails(null);
    return null;
  } catch (e) {
    debugWarn("Auto-recall error:", e);
    cacheDetails(null);
    return { error: e instanceof Error ? e.message : String(e) };
  }
}
